/**
 * This oracle owns what a GitHub Deployment's payload records: the JSON
 * `createGitHubDeployment` writes for a Pages or Workers deployment, and how
 * the delete action reads any stored payload back with `getPayload`,
 * `payloadProduct`, `workersDeploymentId` and `isMalformedPayload`. It owns
 * `src/common/github/deployment/payload.ts`, `types.ts` and the encoder in
 * `create.ts`, and the input provider and V1 inputs a legacy payload reads.
 *
 * ```ts
 * getPayload(written(deployment)) // → its url, commentId and cloudflare, with its product and legacy: false
 * written(workersDeployment) // → {url, commentId?, cloudflare: {id, accountId, workerName, environment, previewId?}}, no projectName
 * payloadProduct(payload) // → getPayload(payload)'s product, or undefined when it fails with PayloadError
 * getPayload({url, cloudflareId: 'd1'}) // → account and project from the inputs, legacy: true
 * getPayload({url, cloudflare: {id, accountId, projectName, workerName, environment: 'production'}}) // → PayloadError: malformed
 * ```
 *
 * Which deployment does `{cloudflare: {id: 'x', accountId, projectName: 'p',
 * workerName: 'w', environment: 'production'}}` record? It fits the Pages
 * shape and the Workers shape. When `payloadProduct` reads it as Workers and
 * `getPayload` as Pages, a run with `cloudflare-product: workers` selects it,
 * counts it in Workers' `keep-latest`, and then sends a Pages DELETE for
 * project `p`. A payload that fits both a Pages shape (V2's `cloudflare`, or
 * V1's `cloudflareId`) and a Workers shape records no product: it is
 * malformed, and the delete action skips it with its warning.
 *
 * Three parts decide every answer. The shapes: V1 (`cloudflareId`), V2
 * (`cloudflare` with `projectName`), and Workers (`cloudflare` with
 * `workerName` and `environment`, plus `previewId` for a preview), each with
 * a string `url`, an optional string `commentId`, and non-empty names. The
 * storage: GitHub hands a payload back as the object it stored or as its
 * JSON string. The fallback: a V1 payload's account and project are the
 * `cloudflare-account-id` and `cloudflare-project-name` inputs.
 *
 * The laws. Round trip: for every deployment either deploy action records,
 * read back as an object or as its JSON string, `getPayload` returns its
 * url, commentId and cloudflare unchanged, with its product and `legacy:
 * false` ("Write a value through the schema that reads it back",
 * effect.md). Written shape: the payload is a JSON string of exactly `{url,
 * commentId?, cloudflare}`, `cloudflare` holding the documented keys of its
 * product and no others, so a Workers payload never carries a `projectName`
 * an older delete action would send to Pages (types.ts). Readers agree: for
 * every stored value, the four readers say what the shapes say it records;
 * `payloadProduct` is `getPayload`'s product, `workersDeploymentId` is its id
 * exactly when it is Workers, `payloadProduct` is undefined exactly when
 * `getPayload` fails with `PayloadError` (`Payload is not valid`), and
 * `isMalformedPayload` is true exactly for a value with a `cloudflare` or
 * `cloudflareId` key that records nothing. Legacy: a V1 payload takes the
 * trimmed inputs, `legacy: true`, and with one unset, empty or only spaces
 * fails naming it, `Input required and not supplied: <input>` (README.md,
 * Troubleshooting); no other payload reads them. No throw: every
 * reader returns for every JSON value or string, and `getPayload` fails
 * only with `PayloadError` or `ConfigError`.
 *
 * How the oracle knows: a history is a deployment to write, a stored value
 * built from the shapes' keys with valid and broken values, or any JSON
 * value, each with the V1 inputs. The driver writes through the real
 * `createGitHubDeployment` against a GitHub API stub that keeps the
 * mutation's payload, then calls each reader. The model reads the shapes'
 * rules, never a schema. The check compares every reader's answer.
 *
 * Limits: a payload that fits both V1 and V2 may record either Pages
 * deployment; the readers must agree, but which one is not decided. The key
 * order of the written JSON is not checked. Names are any non-empty strings, not Cloudflare's id formats, and no
 * stored object has a `__proto__` key.
 */

import {differs, oracleProperty, pass, violation} from '@tanstack/oracles'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import fc from 'fast-check'
import {vi} from 'vitest'

import type {Deployment} from '@/common/deployment.js'
import type * as GitHubApiModule from '@/common/github/api/client.js'
import type * as CreateModule from '@/common/github/deployment/create.js'
import type * as PayloadModule from '@/common/github/deployment/payload.js'
import type {PayloadCloudflare} from '@/common/github/deployment/types.js'
import type * as InputsModule from '@/common/inputs.js'

import {errorMessage} from '@/common/errors.js'
import {GitHubContext} from '@/common/github/context.js'
import {CreateGitHubDeploymentDocument} from '@/gql/graphql.js'
import {
  INPUT_KEY_CLOUDFLARE_ACCOUNT_ID,
  INPUT_KEY_CLOUDFLARE_PROJECT_NAME
} from '@/input-keys'

const LAW_ROUND_TRIP = 'round trip'
const LAW_WRITTEN = 'written shape'
const LAW_AGREE = 'readers agree'
const LAW_LEGACY = 'legacy'
const LAW_NO_THROW = 'no throw'

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------

/** An input as the runner sets it: unset, empty, blank (spaces, a tab, a no-break space), or padded. */
type InputValue = string | undefined

/** The V1 fallback inputs, `cloudflare-account-id` and `cloudflare-project-name`. */
type Inputs = {accountId: InputValue; projectName: InputValue}

/** A deployment either deploy action records, and how GitHub hands it back. */
type Written = {
  kind: 'written'
  cloudflare: PayloadCloudflare
  url: string
  commentId?: string
  form: 'object' | 'string'
  inputs: Inputs
}

/** A stored object built from the shapes' keys, valid or broken. */
type StoredShape = {
  url?: unknown
  commentId?: unknown
  cloudflare?: unknown
  cloudflareId?: unknown
  note?: unknown
}

/** A stored payload: as an object, its JSON string, or text that is not JSON. */
type Stored = {
  kind: 'stored'
  payload: StoredShape
  form: 'object' | 'string' | 'not JSON'
  inputs: Inputs
}

/** Any JSON value or string, such as another tool's payload. */
type Raw = {kind: 'raw'; value: unknown; inputs: Inputs}

type History = Written | Stored | Raw

const URLS = [
  'https://206e215c.project.pages.dev',
  'https://w-preview.account.workers.dev/',
  'https://ü.example/π?q=1#x'
] as const

/** A Cloudflare id or name the deploy actions write: never empty. */
const name = fc.oneof(
  fc.constantFrom('d1', 'acc', 'proj', 'w', 'pv'),
  fc.string({unit: 'binary', minLength: 1, maxLength: 6})
)

const writtenCloudflare: fc.Arbitrary<PayloadCloudflare> = fc.oneof(
  fc.record({id: name, accountId: name, projectName: name}),
  fc.record({
    id: name,
    accountId: name,
    workerName: name,
    environment: fc.constant('production' as const)
  }),
  fc.record({
    id: name,
    accountId: name,
    workerName: name,
    environment: fc.constant('preview' as const),
    previewId: name
  })
)

const inputValue: fc.Arbitrary<InputValue> = fc.constantFrom(
  undefined,
  '',
  '  ',
  '\t',
  '\u00A0',
  'input-acc',
  ' input-proj ',
  '\tinput-proj\u00A0'
)

const inputs: fc.Arbitrary<Inputs> = fc.record({
  accountId: inputValue,
  projectName: inputValue
})

const written: fc.Arbitrary<Written> = fc.record(
  {
    kind: fc.constant('written' as const),
    cloudflare: writtenCloudflare,
    url: fc.constantFrom(...URLS),
    commentId: fc.constantFrom('IC_kwDO1', '', 'IC_ü'),
    form: fc.constantFrom('object' as const, 'string' as const),
    inputs
  },
  {requiredKeys: ['kind', 'cloudflare', 'url', 'form', 'inputs']}
)

/** A JSON null, as GitHub hands back a field stored as `null`. */
const JSON_NULL: unknown = JSON.parse('null')

/** A stored name: mostly valid, sometimes empty or not a string. */
const storedName = fc.oneof(
  {weight: 4, arbitrary: name},
  {weight: 1, arbitrary: fc.constantFrom('', 0, JSON_NULL)}
)

const storedCloudflare = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record(
      {
        id: storedName,
        accountId: storedName,
        projectName: storedName,
        workerName: storedName,
        environment: fc.constantFrom('production', 'preview', 'staging', 1),
        previewId: storedName
      },
      {requiredKeys: []}
    )
  },
  {weight: 1, arbitrary: fc.constantFrom(JSON_NULL, 'cloudflare', 7)}
)

const stored: fc.Arbitrary<Stored> = fc.record({
  kind: fc.constant('stored' as const),
  payload: fc.record(
    {
      url: fc.oneof(
        {weight: 6, arbitrary: fc.constantFrom(...URLS)},
        {weight: 1, arbitrary: fc.constantFrom('', 7, JSON_NULL)}
      ),
      commentId: fc.constantFrom('IC_kwDO1', '', 7, JSON_NULL),
      cloudflare: storedCloudflare,
      cloudflareId: storedName,
      note: fc.constant('another key')
    },
    {requiredKeys: []}
  ),
  form: fc.constantFrom(
    'object' as const,
    'string' as const,
    'not JSON' as const
  ),
  inputs
})

const raw: fc.Arbitrary<Raw> = fc.record({
  kind: fc.constant('raw' as const),
  value: fc.oneof(fc.jsonValue({maxDepth: 2}), fc.string({maxLength: 8})),
  inputs
})

const arbitrary: fc.Arbitrary<History> = fc.oneof(
  {weight: 3, arbitrary: written},
  {weight: 6, arbitrary: stored},
  {weight: 1, arbitrary: raw}
)

/**
 * The value GitHub hands the delete action for a stored or raw history: an
 * object comes back as JSON parses it, so it never holds `undefined`. Text
 * that is not JSON is the JSON string with a stray brace.
 */
const storedValue = (history: Stored | Raw): unknown => {
  if (history.kind === 'raw') {
    return history.value
  }
  const text = JSON.stringify(history.payload)
  switch (history.form) {
    case 'object': {
      return JSON.parse(text)
    }
    case 'string': {
      return text
    }
    case 'not JSON': {
      return `${text}}`
    }
  }
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

type Product = 'pages' | 'workers'

/** What `getPayload` gives: a record, or a failure by tag (and message). */
type Outcome =
  | {ok: true; value: Loose}
  | {ok: false; tag: string; message: string}

type Expected = {
  /** The JSON object the writer owes, for a written history. */
  written: Record<string, unknown> | undefined
  /** The outcomes `getPayload` may give: one, or the two Pages readings. */
  outcomes: ReadonlyArray<Outcome>
  /** Whether a V1 reading is among them: the legacy law judges those. */
  legacy: boolean
  product: Product | undefined
  workersId: string | undefined
  malformed: boolean
  reach: ReadonlyArray<string>
}

/** An object whose keys are read by name: the shapes' keys and an outcome's. */
type Loose = Record<string, unknown> &
  Partial<
    Record<
      | 'url'
      | 'commentId'
      | 'cloudflare'
      | 'cloudflareId'
      | 'id'
      | 'accountId'
      | 'projectName'
      | 'workerName'
      | 'environment'
      | 'previewId'
      | 'legacy'
      | 'ok'
      | 'tag'
      | 'value',
      unknown
    >
  >

const isRecord = (value: unknown): value is Loose =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A name the shapes accept: a non-empty string. */
const isName = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0

/** A stored value as the readers see it: a string is parsed once. */
const parsedValue = (value: unknown): unknown => {
  if (typeof value !== 'string') {
    return value
  }
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

/** The V2 shape's `cloudflare`, with only its keys. */
const pagesShape = (cloudflare: unknown) =>
  isRecord(cloudflare) &&
  isName(cloudflare.id) &&
  isName(cloudflare.accountId) &&
  isName(cloudflare.projectName)
    ? {
        id: cloudflare.id,
        accountId: cloudflare.accountId,
        projectName: cloudflare.projectName
      }
    : undefined

/** The Workers shape's `cloudflare`: a production version, or a preview's deployment. */
const workersShape = (cloudflare: unknown) => {
  if (
    !isRecord(cloudflare) ||
    !isName(cloudflare.id) ||
    !isName(cloudflare.accountId) ||
    !isName(cloudflare.workerName)
  ) {
    return
  }
  const common = {
    id: cloudflare.id,
    accountId: cloudflare.accountId,
    workerName: cloudflare.workerName
  }
  if (cloudflare.environment === 'production') {
    return {...common, environment: 'production'}
  }
  if (cloudflare.environment === 'preview' && isName(cloudflare.previewId)) {
    return {...common, environment: 'preview', previewId: cloudflare.previewId}
  }
  return
}

const INPUT_MISSING = 'Input required and not supplied: '

/** A V1 payload's reading: the trimmed inputs, or a failure naming one missing. */
const legacyOutcomes = (
  base: Record<string, unknown>,
  id: string,
  {accountId, projectName}: Inputs
): ReadonlyArray<Outcome> => {
  const account = accountId?.trim() ?? ''
  const project = projectName?.trim() ?? ''
  if (account !== '' && project !== '') {
    return [
      {
        ok: true,
        value: {
          ...base,
          cloudflare: {id, accountId: account, projectName: project},
          product: 'pages',
          legacy: true
        }
      }
    ]
  }
  return [
    ...(account === ''
      ? [
          {
            ok: false as const,
            tag: 'ConfigError',
            message: `${INPUT_MISSING}${INPUT_KEY_CLOUDFLARE_ACCOUNT_ID}`
          }
        ]
      : []),
    ...(project === ''
      ? [
          {
            ok: false as const,
            tag: 'ConfigError',
            message: `${INPUT_MISSING}${INPUT_KEY_CLOUDFLARE_PROJECT_NAME}`
          }
        ]
      : [])
  ]
}

const NOTHING: Omit<Expected, 'written' | 'reach' | 'malformed'> = {
  outcomes: [{ok: false, tag: 'PayloadError', message: 'Payload is not valid'}],
  legacy: false,
  product: undefined,
  workersId: undefined
}

/**
 * What a stored value records, by the shapes alone. A Workers shape beside a
 * Pages one (V2 or V1) records nothing: the decision that makes it
 * malformed.
 */
const reading = (
  value: unknown,
  history: History
): Omit<Expected, 'written' | 'reach'> => {
  const payload = parsedValue(value)
  const keyed =
    isRecord(payload) &&
    (Object.hasOwn(payload, 'cloudflare') ||
      Object.hasOwn(payload, 'cloudflareId'))
  if (
    !isRecord(payload) ||
    typeof payload.url !== 'string' ||
    (Object.hasOwn(payload, 'commentId') &&
      typeof payload.commentId !== 'string')
  ) {
    return {...NOTHING, malformed: keyed}
  }
  const base = {
    url: payload.url,
    ...(typeof payload.commentId === 'string'
      ? {commentId: payload.commentId}
      : {})
  }
  const pages = pagesShape(payload.cloudflare)
  const workers = workersShape(payload.cloudflare)
  const legacyId = isName(payload.cloudflareId)
    ? payload.cloudflareId
    : undefined
  if (workers && (pages || legacyId !== undefined)) {
    return {...NOTHING, malformed: true}
  }
  if (workers) {
    return {
      outcomes: [
        {ok: true, value: {...base, cloudflare: workers, product: 'workers'}}
      ],
      legacy: false,
      product: 'workers',
      workersId: workers.id,
      malformed: false
    }
  }
  const outcomes: Array<Outcome> = [
    ...(pages
      ? [
          {
            ok: true as const,
            value: {...base, cloudflare: pages, product: 'pages', legacy: false}
          }
        ]
      : []),
    ...(legacyId === undefined
      ? []
      : legacyOutcomes(base, legacyId, history.inputs))
  ]
  if (outcomes.length === 0) {
    return {...NOTHING, malformed: keyed}
  }
  return {
    outcomes,
    legacy: legacyId !== undefined,
    product: 'pages',
    workersId: undefined,
    malformed: false
  }
}

/** The payload the writer owes: the deployment's url, comment and cloudflare keys. */
const writtenPayload = (history: Written): Record<string, unknown> => ({
  url: history.url,
  ...(history.commentId === undefined ? {} : {commentId: history.commentId}),
  cloudflare: history.cloudflare
})

const STATE_PAGES_WRITTEN = 'a Pages payload written'
const STATE_PRODUCTION_WRITTEN = 'a Workers production payload written'
const STATE_PREVIEW_WRITTEN = 'a Workers preview payload written'
const STATE_NO_COMMENT = 'a payload written without a comment'
const STATE_EMPTY_COMMENT = 'an empty comment id written'
const STATE_WRITTEN_STRING = 'a written payload read as its JSON string'
const STATE_BOTH = 'a payload of both Pages and Workers shapes'
const STATE_LEGACY_WORKERS = 'a legacy payload with a Workers shape'
const STATE_BOTH_PAGES = 'a payload of both Pages shapes'
const STATE_LEGACY_READ = 'a legacy payload read with its inputs'
const STATE_LEGACY_MISSING = 'a legacy payload without its inputs'
const STATE_MALFORMED = 'a malformed payload'
const STATE_FOREIGN = "another tool's payload"
const STATE_NOT_JSON = 'a payload that is not JSON'
const STATE_PRODUCTION_PREVIEW_ID =
  'a stored production payload with a previewId'
const STATE_STORED_PREVIEW = 'a stored Workers preview payload'

const WRITTEN_WORKERS_STATES = {
  production: STATE_PRODUCTION_WRITTEN,
  preview: STATE_PREVIEW_WRITTEN
} as const

/** The states a history enters, read off the plan and the shapes. */
const reachOf = (history: History): Array<string> => {
  if (history.kind === 'written') {
    const {cloudflare} = history
    const product =
      'projectName' in cloudflare
        ? STATE_PAGES_WRITTEN
        : WRITTEN_WORKERS_STATES[cloudflare.environment]
    return [
      product,
      ...(history.commentId === undefined ? [STATE_NO_COMMENT] : []),
      ...(history.commentId === '' ? [STATE_EMPTY_COMMENT] : []),
      ...(history.form === 'string' ? [STATE_WRITTEN_STRING] : [])
    ]
  }
  const payload = parsedValue(storedValue(history))
  const states: Array<string> = []
  if (history.kind === 'stored' && history.form === 'not JSON') {
    states.push(STATE_NOT_JSON)
  }
  if (!isRecord(payload) || typeof payload.url !== 'string') {
    return states
  }
  const pages = pagesShape(payload.cloudflare)
  const workers = workersShape(payload.cloudflare)
  const legacy = isName(payload.cloudflareId)
  if (workers && pages) {
    states.push(STATE_BOTH)
  }
  if (workers && legacy) {
    states.push(STATE_LEGACY_WORKERS)
  }
  if (pages && legacy) {
    states.push(STATE_BOTH_PAGES)
  }
  if (workers?.environment === 'preview') {
    states.push(STATE_STORED_PREVIEW)
  }
  if (
    workers?.environment === 'production' &&
    isRecord(payload.cloudflare) &&
    Object.hasOwn(payload.cloudflare, 'previewId')
  ) {
    states.push(STATE_PRODUCTION_PREVIEW_ID)
  }
  return states
}

const model = (history: History): Expected => {
  if (history.kind === 'written') {
    const payload = writtenPayload(history)
    const value = history.form === 'string' ? JSON.stringify(payload) : payload
    return {
      written: payload,
      ...reading(value, history),
      reach: reachOf(history)
    }
  }
  const expected = reading(storedValue(history), history)
  const reach = reachOf(history)
  if (expected.legacy) {
    const ok = expected.outcomes.some(
      outcome => outcome.ok && outcome.value.legacy === true
    )
    reach.push(ok ? STATE_LEGACY_READ : STATE_LEGACY_MISSING)
  }
  if (expected.malformed) {
    reach.push(STATE_MALFORMED)
  }
  if (expected.product === undefined && !expected.malformed) {
    reach.push(STATE_FOREIGN)
  }
  return {written: undefined, ...expected, reach}
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

const ENVIRONMENT = {id: 'EN_1', name: 'preview', refId: 'REF_1'}

/** The deployment `createGitHubDeployment` records, as the deploy actions build it. */
const deploymentOf = (history: Written): Deployment => {
  const {cloudflare, url} = history
  const pages = 'projectName' in cloudflare
  return {
    product: pages ? 'Cloudflare Pages' : 'Cloudflare Workers',
    id: cloudflare.id,
    url,
    alias: url,
    environment: pages ? 'preview' : cloudflare.environment,
    name: pages ? cloudflare.projectName : cloudflare.workerName,
    logUrl: 'https://dash.cloudflare.com/acc',
    cloudflare
  }
}

/**
 * A GitHub API that keeps the `createDeployment` mutation's payload and
 * answers each request with a deployment id. The cast stands in for the
 * generic `request`: every caller here reads only `data`.
 */
const gitHubApiKeeping = (
  {GitHubApi}: typeof GitHubApiModule,
  payloads: Array<unknown>
) =>
  Layer.succeed(
    GitHubApi,
    GitHubApi.of({
      request: ((params: {query: unknown; variables: unknown}) =>
        Effect.sync(() => {
          if (params.query === CreateGitHubDeploymentDocument) {
            const {input} = params.variables as {input: {payload?: unknown}}
            payloads.push(input.payload)
          }
          return {data: {createDeployment: {deployment: {id: 'DE_1'}}}}
        })) as unknown as GitHubApiModule.GitHubApi['Service']['request']
    })
  )

/**
 * The owned modules, and the GitHub client that imports the input provider,
 * loaded per history so a module that fails to load is observed.
 */
const loadOwned = async () => {
  try {
    return {
      client: await import('@/common/github/api/client.js'),
      create: await import('@/common/github/deployment/create.js'),
      inputs: await import('@/common/inputs.js'),
      payload: await import('@/common/github/deployment/payload.js')
    }
  } catch (error) {
    return {error: String(error)}
  }
}

type Owned = {
  client: typeof GitHubApiModule
  create: typeof CreateModule
  inputs: typeof InputsModule
  payload: typeof PayloadModule
}

/** The payload the real writer sends, or why it sent none. */
const writePayload = async (
  {client, create}: Owned,
  history: Written
): Promise<unknown> => {
  const payloads: Array<unknown> = []
  const exit = await Effect.runPromiseExit(
    Effect.suspend(() =>
      create.createGitHubDeployment({
        deployment: deploymentOf(history),
        commentId: history.commentId,
        environment: ENVIRONMENT
      })
    ).pipe(
      Effect.provide(
        Layer.merge(gitHubApiKeeping(client, payloads), GitHubContext.layer)
      )
    )
  )
  return Exit.isSuccess(exit) ? payloads[0] : {failed: Cause.pretty(exit.cause)}
}

/** An object's entries without the `undefined` ones, as JSON would drop them. */
const defined = (value: object) =>
  Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined)
  )

/**
 * A decoded payload as data: `undefined` keys dropped at both of its levels,
 * the top and `cloudflare`, so an absent `commentId` reads as absent.
 */
const asData = (value: unknown): unknown =>
  isRecord(value)
    ? {
        ...defined(value),
        ...(isRecord(value.cloudflare)
          ? {cloudflare: defined(value.cloudflare)}
          : {})
      }
    : value

/** A synchronous reader's answer, or what it threw. */
const answer = (read: () => unknown) => {
  try {
    return {value: read()}
  } catch (error) {
    return {threw: String(error)}
  }
}

/** What `getPayload` gave: its record as data, its failure by tag, or the defect. */
const readPayload = async (
  {inputs, payload}: Owned,
  value: unknown
): Promise<unknown> => {
  const exit = await Effect.runPromiseExit(
    Effect.suspend(() => payload.getPayload(value)).pipe(
      Effect.provide(inputs.PayloadV1Inputs.layer)
    )
  )
  if (Exit.isSuccess(exit)) {
    return {ok: true, value: asData(exit.value)}
  }
  const failure = exit.cause.reasons.find(Cause.isFailReason)
  return failure
    ? {
        ok: false,
        tag: failure.error._tag,
        message: errorMessage(failure.error)
      }
    : {ok: false, tag: 'defect', message: Cause.pretty(exit.cause)}
}

const stubInput = (key: string, value: InputValue) => {
  vi.stubEnv(`INPUT_${key.toUpperCase()}`, value)
}

/** A written history's payload as GitHub hands it back, after observing what was written. */
const writtenValue = async (
  owned: Owned,
  history: Written,
  observe: (checkpoint: string, value: unknown) => void
) => {
  const payload = await writePayload(owned, history)
  const parsed =
    typeof payload === 'string' ? answer(() => JSON.parse(payload)) : undefined
  const object = parsed && 'value' in parsed ? parsed.value : undefined
  observe('written', {type: typeof payload, value: object ?? asData(payload)})
  return history.form === 'string' || object === undefined ? payload : object
}

const driver = async (
  history: History,
  observe: (checkpoint: string, value: unknown) => void
) => {
  stubInput(INPUT_KEY_CLOUDFLARE_ACCOUNT_ID, history.inputs.accountId)
  stubInput(INPUT_KEY_CLOUDFLARE_PROJECT_NAME, history.inputs.projectName)

  const owned = await loadOwned()
  if ('error' in owned) {
    observe('load', owned.error)
    return
  }
  const value =
    history.kind === 'written'
      ? await writtenValue(owned, history, observe)
      : storedValue(history)

  observe('getPayload', await readPayload(owned, value))
  const {payload} = owned
  observe(
    'payloadProduct',
    answer(() => payload.payloadProduct(value))
  )
  observe(
    'workersDeploymentId',
    answer(() => payload.workersDeploymentId(value))
  )
  observe(
    'isMalformedPayload',
    answer(() => payload.isMalformedPayload(value))
  )
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

type Trace = ReadonlyArray<{checkpoint: string; value: unknown}>

const observed = (trace: Trace, checkpoint: string): unknown =>
  trace.find(observation => observation.checkpoint === checkpoint)?.value

/** Whether `actual` is one of the allowed outcomes. */
const allowedOutcome = (actual: unknown, outcomes: ReadonlyArray<Outcome>) =>
  outcomes.some(
    outcome => differs('getPayload', '', actual, outcome) === undefined
  )

const checkOutcome = (law: string, trace: Trace, expected: Expected) => {
  const actual = observed(trace, 'getPayload')
  return allowedOutcome(actual, expected.outcomes)
    ? pass
    : violation(
        'getPayload',
        'getPayload gave an outcome the payload does not record',
        law,
        {actual, expected: expected.outcomes}
      )
}

const checkRoundTrip = (history: History, trace: Trace, expected: Expected) =>
  history.kind === 'written'
    ? checkOutcome(LAW_ROUND_TRIP, trace, expected)
    : pass

const checkWritten = (history: History, trace: Trace, expected: Expected) =>
  history.kind === 'written'
    ? (differs('written', LAW_WRITTEN, observed(trace, 'written'), {
        type: 'string',
        value: expected.written
      }) ?? pass)
    : pass

const checkAgree = (_history: History, trace: Trace, expected: Expected) =>
  differs('payloadProduct', LAW_AGREE, observed(trace, 'payloadProduct'), {
    value: expected.product
  }) ??
  differs(
    'workersDeploymentId',
    LAW_AGREE,
    observed(trace, 'workersDeploymentId'),
    {value: expected.workersId}
  ) ??
  differs(
    'isMalformedPayload',
    LAW_AGREE,
    observed(trace, 'isMalformedPayload'),
    {
      value: expected.malformed
    }
  ) ??
  (expected.legacy ? pass : checkOutcome(LAW_AGREE, trace, expected))

const checkLegacy = (_history: History, trace: Trace, expected: Expected) => {
  if (expected.legacy) {
    return checkOutcome(LAW_LEGACY, trace, expected)
  }
  const actual = observed(trace, 'getPayload')
  return isRecord(actual) && actual.tag === 'ConfigError'
    ? violation(
        'getPayload',
        'a payload with no V1 shape read the V1 inputs',
        LAW_LEGACY,
        {
          actual,
          expected: expected.outcomes
        }
      )
    : pass
}

const SYNC_READERS = [
  'payloadProduct',
  'workersDeploymentId',
  'isMalformedPayload'
]

const checkNoThrow = (_history: History, trace: Trace) => {
  const load = observed(trace, 'load')
  if (load !== undefined) {
    return violation('load', 'an owned module failed to load', LAW_NO_THROW, {
      actual: load,
      expected: 'the module loads'
    })
  }
  for (const checkpoint of SYNC_READERS) {
    const actual = observed(trace, checkpoint)
    if (!isRecord(actual) || 'threw' in actual) {
      return violation(checkpoint, `${checkpoint} threw`, LAW_NO_THROW, {
        actual,
        expected: 'a value'
      })
    }
  }
  const actual = observed(trace, 'getPayload')
  return isRecord(actual) &&
    (actual.ok === true ||
      actual.tag === 'PayloadError' ||
      actual.tag === 'ConfigError')
    ? pass
    : violation(
        'getPayload',
        'getPayload died or failed with another error',
        LAW_NO_THROW,
        {
          actual,
          expected: 'a record, PayloadError or ConfigError'
        }
      )
}

// ---------------------------------------------------------------------------
// Constructed histories
// ---------------------------------------------------------------------------

const PAGES = {id: 'd1', accountId: 'acc', projectName: 'proj'} as const
const PRODUCTION = {
  id: 'v1',
  accountId: 'acc',
  workerName: 'w',
  environment: 'production'
} as const
const PREVIEW = {
  id: 'd1',
  accountId: 'acc',
  workerName: 'w',
  environment: 'preview',
  previewId: 'pv'
} as const
const INPUTS_SET: Inputs = {accountId: 'input-acc', projectName: ' input-proj '}

const writtenHistory = (fields: Partial<Written>): Written => ({
  kind: 'written',
  cloudflare: PAGES,
  url: URLS[0],
  commentId: 'IC_kwDO1',
  form: 'object',
  inputs: INPUTS_SET,
  ...fields
})

const storedHistory = (
  payload: StoredShape,
  fields: Partial<Stored> = {}
): Stored => ({
  kind: 'stored',
  payload: {url: URLS[0], ...payload},
  form: 'object',
  inputs: INPUTS_SET,
  ...fields
})

const constructed = [
  {
    name: 'a Pages payload written',
    enters: [STATE_PAGES_WRITTEN],
    build: (): History => writtenHistory({})
  },
  {
    name: 'a Workers production payload written as a string',
    enters: [STATE_PRODUCTION_WRITTEN, STATE_WRITTEN_STRING],
    build: (): History =>
      writtenHistory({cloudflare: PRODUCTION, form: 'string'})
  },
  {
    name: 'a Workers preview payload written without a comment',
    enters: [STATE_PREVIEW_WRITTEN, STATE_NO_COMMENT],
    build: (): History => {
      const {commentId: _dropped, ...history} = writtenHistory({
        cloudflare: PREVIEW
      })
      return history
    }
  },
  {
    name: 'an empty comment id written',
    enters: [STATE_PAGES_WRITTEN, STATE_EMPTY_COMMENT],
    build: (): History => writtenHistory({commentId: ''})
  },
  {
    name: 'a payload of both Pages and Workers shapes',
    enters: [STATE_BOTH, STATE_MALFORMED],
    build: (): History => storedHistory({cloudflare: {...PAGES, ...PRODUCTION}})
  },
  {
    name: 'a legacy payload with a Workers preview shape',
    enters: [STATE_LEGACY_WORKERS, STATE_STORED_PREVIEW, STATE_MALFORMED],
    build: (): History =>
      storedHistory({cloudflare: PREVIEW, cloudflareId: 'd0'})
  },
  {
    name: 'a payload of both Pages shapes',
    enters: [STATE_BOTH_PAGES, STATE_LEGACY_READ],
    build: (): History => storedHistory({cloudflare: PAGES, cloudflareId: 'd0'})
  },
  {
    name: 'a legacy payload read with its inputs',
    enters: [STATE_LEGACY_READ],
    build: (): History =>
      storedHistory(
        {cloudflareId: 'd0', commentId: 'IC_kwDO1'},
        {form: 'string'}
      )
  },
  {
    name: 'a legacy payload without its project input',
    enters: [STATE_LEGACY_MISSING],
    build: (): History =>
      storedHistory(
        {cloudflareId: 'd0'},
        {inputs: {accountId: 'input-acc', projectName: '  '}}
      )
  },
  {
    name: 'a Workers preview payload with no previewId',
    enters: [STATE_MALFORMED],
    build: (): History =>
      storedHistory({
        cloudflare: {
          id: 'd1',
          accountId: 'acc',
          workerName: 'w',
          environment: 'preview'
        }
      })
  },
  {
    name: "another tool's payload",
    enters: [STATE_FOREIGN],
    build: (): History => storedHistory({note: 'another key'})
  },
  {
    name: 'a payload that is not JSON',
    enters: [STATE_NOT_JSON, STATE_FOREIGN],
    build: (): History => storedHistory({cloudflare: PAGES}, {form: 'not JSON'})
  },
  {
    name: 'a stored production payload with a previewId',
    enters: [STATE_PRODUCTION_PREVIEW_ID],
    build: (): History =>
      storedHistory(
        {cloudflare: {...PRODUCTION, previewId: 'pv'}},
        {form: 'string'}
      )
  },
  {
    name: 'a stored Workers preview payload',
    enters: [STATE_STORED_PREVIEW],
    build: (): History => storedHistory({cloudflare: PREVIEW, commentId: ''})
  }
]

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

const DECISION =
  'Decision by Andy Kenward (GitHub andykenward), 2026-12-21: the five laws as stated; a payload that fits a Workers shape and a Pages shape (V2 or V1) records no product: getPayload fails with PayloadError and isMalformedPayload is true, so the delete action skips it with its malformed-payload warning; a payload that records nothing fails with PayloadError, "Payload is not valid"; a V1 fallback input that is only whitespace counts as missing, like an empty one (stricter than getInput, which returns an empty string for it).'

const LIMITS =
  'A payload that fits both V1 and V2 may record either Pages deployment: the readers must agree, but which one is not decided. The key order of the written JSON is not checked. Names are any non-empty strings, not Cloudflare id formats; no stored object has a __proto__ key.'

const common = {
  histories: {
    arbitrary,
    states: [...new Set(constructed.flatMap(history => history.enters))],
    runs: 200,
    fixedSeeds: [1, 20_261_221],
    constructed
  },
  model: (history: History) => model(history),
  reached: (_history: History, _trace: unknown, expected: Expected) =>
    expected.reach,
  driver
}

/** A calibration that rewrites one checkpoint's value. */
const observationAs =
  (checkpoint: string, change: (value: unknown) => unknown) =>
  (trace: Trace): Trace =>
    trace.map(observation =>
      observation.checkpoint === checkpoint
        ? {...observation, value: change(observation.value)}
        : observation
    )

const recordAs = (change: (value: Loose) => unknown) =>
  observationAs('getPayload', outcome =>
    isRecord(outcome) && isRecord(outcome.value)
      ? {...outcome, value: change(outcome.value)}
      : outcome
  )

oracleProperty({
  ...common,
  owns: [
    'src/common/github/deployment/payload.ts',
    'src/common/github/deployment/types.ts#PayloadV1',
    'src/common/github/deployment/types.ts#PayloadV2',
    'src/common/github/deployment/types.ts#PayloadWorkers',
    'src/common/github/deployment/types.ts#Payload',
    'src/common/github/deployment/create.ts#encodePayload',
    'src/common/config/provider.ts#actionInputProvider',
    'src/common/inputs.ts#payloadV1Config'
  ],
  id: LAW_ROUND_TRIP,
  law: {
    statement:
      'For every deployment either deploy action records (Pages, Workers production or Workers preview, with or without a comment id), read back as the object GitHub stored or as its JSON string, getPayload returns its url, commentId and cloudflare unchanged, with its product and legacy: false.',
    authority: `.claude/rules/effect.md, Decoding: "Write a value through the schema that reads it back … so writer and reader share one definition"; src/common/github/deployment/create.ts, encodePayload: "so the two cannot drift". ${DECISION}`,
    limits: LIMITS
  },
  check: checkRoundTrip,
  calibrations: [
    {
      name: 'loses the comment id',
      law: LAW_ROUND_TRIP,
      history: {constructed: 'a Pages payload written'},
      corrupt: recordAs(({commentId: _dropped, ...value}) => value)
    },
    {
      name: 'reads a Workers preview without its previewId',
      law: LAW_ROUND_TRIP,
      history: {
        constructed: 'a Workers preview payload written without a comment'
      },
      corrupt: recordAs(value => ({
        ...value,
        cloudflare: {...(value.cloudflare as object), previewId: undefined}
      }))
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/github/deployment/payload.ts',
    'src/common/github/deployment/types.ts#PayloadV1',
    'src/common/github/deployment/types.ts#PayloadV2',
    'src/common/github/deployment/types.ts#PayloadWorkers',
    'src/common/github/deployment/types.ts#Payload',
    'src/common/github/deployment/create.ts#encodePayload',
    'src/common/config/provider.ts#actionInputProvider',
    'src/common/inputs.ts#payloadV1Config'
  ],
  id: LAW_WRITTEN,
  law: {
    statement:
      'For every deployment either deploy action records, the payload is a JSON string of exactly {url, commentId?, cloudflare}: cloudflare is {id, accountId, projectName} for Pages and {id, accountId, workerName, environment, previewId?} for Workers, with no other keys, so a Workers payload never carries a projectName.',
    authority: `.claude/rules/action-runtime.md, Deploy step 6 (the payload shapes); src/common/github/deployment/types.ts, WorkersCloudflare: "It has no projectName, so a delete action released before Workers support rejects it as invalid instead of sending its id to the Pages API". ${DECISION}`,
    limits: LIMITS
  },
  check: checkWritten,
  calibrations: [
    {
      name: 'writes a Workers payload with a projectName',
      law: LAW_WRITTEN,
      history: {
        constructed: 'a Workers production payload written as a string'
      },
      corrupt: observationAs('written', written =>
        isRecord(written) && isRecord(written.value)
          ? {
              ...written,
              value: {
                ...written.value,
                cloudflare: {
                  ...(written.value.cloudflare as object),
                  projectName: 'w'
                }
              }
            }
          : written
      )
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/github/deployment/payload.ts',
    'src/common/github/deployment/types.ts#PayloadV1',
    'src/common/github/deployment/types.ts#PayloadV2',
    'src/common/github/deployment/types.ts#PayloadWorkers',
    'src/common/github/deployment/types.ts#Payload',
    'src/common/github/deployment/create.ts#encodePayload',
    'src/common/config/provider.ts#actionInputProvider',
    'src/common/inputs.ts#payloadV1Config'
  ],
  id: LAW_AGREE,
  law: {
    statement:
      'For every stored payload (any JSON value, as an object or a string), the readers say what the shapes say it records: payloadProduct is getPayload\'s product, workersDeploymentId is its id exactly when it is a Workers payload, payloadProduct is undefined exactly when getPayload fails with PayloadError, "Payload is not valid", and isMalformedPayload is true exactly for a payload with a cloudflare or cloudflareId key that records nothing. A payload that fits a Workers shape and a Pages shape records nothing.',
    authority: `src/common/github/deployment/payload.ts: payloadProduct, "The product a payload records"; workersDeploymentId, "The Workers deployment id a payload records"; getPayload, "The Cloudflare deployment, URL and comment a GitHub Deployment's payload records"; isMalformedPayload, "it can't tell which Cloudflare deployment it records". ${DECISION}`,
    limits: LIMITS
  },
  check: checkAgree,
  calibrations: [
    {
      name: 'deletes a Workers preview as Pages',
      law: LAW_AGREE,
      history: {constructed: 'a stored Workers preview payload'},
      corrupt: observationAs('payloadProduct', () => ({value: 'pages'}))
    },
    {
      name: 'reads a payload of both shapes as Pages',
      law: LAW_AGREE,
      history: {constructed: 'a payload of both Pages and Workers shapes'},
      corrupt: observationAs('getPayload', () => ({
        ok: true,
        value: {
          url: URLS[0],
          cloudflare: PAGES,
          product: 'pages',
          legacy: false
        }
      }))
    },
    {
      name: "warns about another tool's payload",
      law: LAW_AGREE,
      history: {constructed: "another tool's payload"},
      corrupt: observationAs('isMalformedPayload', () => ({value: true}))
    },
    {
      name: 'fails a payload that records nothing without saying why',
      law: LAW_AGREE,
      history: {constructed: "another tool's payload"},
      corrupt: observationAs('getPayload', () => ({
        ok: false,
        tag: 'PayloadError',
        message: ''
      }))
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/github/deployment/payload.ts',
    'src/common/github/deployment/types.ts#PayloadV1',
    'src/common/github/deployment/types.ts#PayloadV2',
    'src/common/github/deployment/types.ts#PayloadWorkers',
    'src/common/github/deployment/types.ts#Payload',
    'src/common/github/deployment/create.ts#encodePayload',
    'src/common/config/provider.ts#actionInputProvider',
    'src/common/inputs.ts#payloadV1Config'
  ],
  id: LAW_LEGACY,
  law: {
    statement:
      'For every V1 payload (a non-empty cloudflareId), getPayload takes the account and project from the cloudflare-account-id and cloudflare-project-name inputs, trimmed, with legacy: true, and with either input unset or blank fails with ConfigError, "Input required and not supplied: <input>"; it never reads them for any other payload.',
    authority: `src/common/github/deployment/payload.ts, getPayload: "A legacy V1 payload has no account or project, so those come from the action's inputs — failing with ConfigError when they aren't set"; .claude/rules/action-runtime.md, Payload versions: "Keep V1 decoding"; README.md, Troubleshooting: "Input required and not supplied: <input>". ${DECISION}`,
    limits: LIMITS
  },
  check: checkLegacy,
  calibrations: [
    {
      name: 'reads the project from the payload instead of the input',
      law: LAW_LEGACY,
      history: {constructed: 'a legacy payload read with its inputs'},
      corrupt: recordAs(value => ({
        ...value,
        cloudflare: {...(value.cloudflare as object), projectName: 'proj'}
      }))
    },
    {
      name: 'names the wrong missing input',
      law: LAW_LEGACY,
      history: {constructed: 'a legacy payload without its project input'},
      corrupt: observationAs('getPayload', () => ({
        ok: false,
        tag: 'ConfigError',
        message: `${INPUT_MISSING}${INPUT_KEY_CLOUDFLARE_ACCOUNT_ID}`
      }))
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/github/deployment/payload.ts',
    'src/common/github/deployment/types.ts#PayloadV1',
    'src/common/github/deployment/types.ts#PayloadV2',
    'src/common/github/deployment/types.ts#PayloadWorkers',
    'src/common/github/deployment/types.ts#Payload',
    'src/common/github/deployment/create.ts#encodePayload',
    'src/common/config/provider.ts#actionInputProvider',
    'src/common/inputs.ts#payloadV1Config'
  ],
  id: LAW_NO_THROW,
  law: {
    statement:
      'For every JSON value or string, payloadProduct, workersDeploymentId and isMalformedPayload return, and getPayload succeeds or fails with PayloadError or ConfigError: it never throws or dies.',
    authority: `src/common/github/deployment/payload.ts: "a malformed string decodes as neither and fails below rather than throwing". ${DECISION}`,
    limits: LIMITS
  },
  check: checkNoThrow,
  calibrations: [
    {
      name: 'throws on text that is not JSON',
      law: LAW_NO_THROW,
      history: {constructed: 'a payload that is not JSON'},
      corrupt: observationAs('payloadProduct', () => ({threw: 'SyntaxError'}))
    },
    {
      name: 'dies on a payload of both shapes',
      law: LAW_NO_THROW,
      history: {constructed: 'a payload of both Pages and Workers shapes'},
      corrupt: observationAs('getPayload', () => ({
        ok: false,
        tag: 'defect',
        message: 'boom'
      }))
    }
  ]
})
