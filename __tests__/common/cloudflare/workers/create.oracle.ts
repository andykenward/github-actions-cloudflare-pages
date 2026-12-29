/**
 * This oracle owns what a Workers deploy reports: the URL, alias, id and
 * Worker name in what `createWorkersDeployment` returns, in the step's outputs
 * and in the job summary, and the Preview name it hands to wrangler. It owns
 * `src/common/cloudflare/workers/create.ts`, except how a run cut short finds
 * its deployment, and the entries read in `workers/wrangler.ts`.
 *
 * ```ts
 * createWorkersDeployment({environment: 'production', …})
 * // → url 'https://example.com', when wrangler lists 'example.com (custom domain) [previews: enabled]'
 * // → url is the next target's, when it lists 'example.com (custom domain) [production: disabled, …]' first
 * // → url is the Worker's dashboard page, when it lists only '*.example.com/*'
 * createWorkersDeployment({environment: 'preview', …})
 * // → fails, naming preview_urls and previews_enabled, when the deployment has no URL
 * // → fails before wrangler runs, on the branch '@types/node'
 * ```
 *
 * Is `example.com (custom domain) [production: disabled, previews: enabled]`
 * a URL of the production deploy? It names a real host, and dropping the
 * labels gives `https://example.com`. But this is the setup Cloudflare
 * documents for a domain that serves Previews only: its subdomains reach the
 * Previews, and the host itself is not routed to the Worker. The label that
 * says so has to be read, not dropped.
 *
 * Three parts decide the answer. The targets are the display strings wrangler
 * lists for a production deploy, in its order: the `workers.dev` host, routes,
 * custom domains, then schedules, queues and workflows. The entry is the line
 * wrangler writes to its output file, with the ids, the Worker's name and a
 * Preview's URL lists. The inputs are `branch` and `cloudflare-worker-name`,
 * which stand in for the context's branch and for a name the entry leaves out.
 *
 * The laws, each in full in its `oracleProperty`:
 *
 * - Production URL: `url` and `alias` are the first target that is a URL
 *   serving production, or the Worker's dashboard page when none is. A wildcard
 *   anywhere but a final `/*` names no one page.
 * - Preview URLs: `url` is the first item in the deployment's list, and `alias`
 *   the first in its Preview's, or `url` when that has none. An empty first item
 *   is no URL, whatever follows it. A deployment with no URL fails, saying how
 *   to turn Preview URLs on.
 * - Identity: the id is wrangler's version or deployment id, and the Worker's
 *   name is wrangler's, or else the input's. Without either the step fails,
 *   saying what to set.
 * - Preview name: a valid branch, or `branch` input in its place, reaches
 *   `wrangler preview` unchanged; any other fails before wrangler runs. A
 *   production deploy runs `wrangler deploy`, whatever the branch.
 * - One answer: a deploy wrangler reports in full succeeds, and the outputs and
 *   the job summary say what the returned deployment says.
 * - Step log: a deploy that succeeds logs all of wrangler's output, unchanged,
 *   and the runner acts on none of it.
 * - Interrupted deploy: what a run cut short would record is the deployment
 *   wrangler reported. That holds for a preview without a URL too: the step
 *   fails, but the deployment exists, and links to the Worker's dashboard page.
 * - Wrong kind: a run whose entry is the other command's fails, and sets no
 *   outputs.
 *
 * How the oracle knows. A history is a Wrangler config's routes and domains,
 * not the strings made of them: the model reads the URL off the config, and
 * only the driver writes targets, in the format of wrangler's `renderRoute`
 * (the same from 4.135.0 to 4.176.2). The model spells the name rule out by
 * character. The driver runs the real `createWorkersDeployment` with a stand-in
 * for `npx` that writes the entry, and records wrangler's arguments, the
 * result, the outputs, the summary's rows, the log and the deployment it
 * tracked last.
 *
 * Limits. No history cuts a run short: the tracked deployment is read after the
 * step ends, and `deploy.oracle.ts` owns when it is recorded. Real wrangler
 * never runs: its order and format of targets are read from its source. Of
 * wrangler's arguments only the command and `--name` of a preview are checked.
 * A route's path has no spaces or parentheses.
 */

import type {Observation} from '@tanstack/oracles'

import {info, setOutput, summary} from '@actions/core'
import {differs, oracleProperty, pass, violation} from '@tanstack/oracles'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import fc from 'fast-check'
import {vi} from 'vitest'

import type {RecordedDeployment} from '@/common/deployment.js'

import {TrackDeployment} from '@/common/deployment.js'
import {errorMessage} from '@/common/errors.js'
import {GitHubContext} from '@/common/github/context.js'
import {CommonLayer} from '@/common/layer.js'
import {execFileAsync} from '@/common/utils.js'
import {
  DEPLOY_ENTRY,
  PREVIEW_ENTRY,
  wranglerOutput
} from '@/fixtures/wrangler-workers.js'
import {MOCK_ACCOUNT_ID} from '@/tests/helpers/api.js'
import {wranglerWriting} from '@/tests/helpers/wrangler.js'

vi.mock(import('@actions/core'))
// Only `execFileAsync` is replaced: no history runs wrangler.
vi.mock(import('@/common/utils.js'))

const LAW_PRODUCTION = 'production url'
const LAW_PREVIEW = 'preview urls'
const LAW_IDENTITY = 'identity'
const LAW_NAME = 'preview name'
const LAW_ONE_ANSWER = 'one answer'
const LAW_LOG = 'step log'
const LAW_INTERRUPTED = 'interrupted deploy'
const LAW_WRONG_KIND = 'wrong kind'

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------

/** What wrangler adds to a target about the zone it was configured with. */
type Zone = 'none' | 'id' | 'name'

/** A route of the Wrangler config, in the parts that decide its URL. */
type Route = {
  scheme: '' | 'http://' | 'https://'
  wildcard: '' | '*' | '*.'
  host: string
  path: string
  zone: Zone
}

/** A custom domain; `undefined` is a flag the config leaves out. */
type Domain = {
  host: string
  zone: Zone
  enabled: boolean | undefined
  previewsEnabled: boolean | undefined
}

/** How the entry gives an id: the empty string is no id. */
type Id = 'given' | 'empty' | 'absent'

type Run = {
  /** The context's branch, and the `branch` input. */
  branch: Name
  branchInput: Name | undefined
  /** The Worker's name in the entry, and in the input. */
  workerName: string | undefined
  workerNameInput: string | undefined
  /** Wrangler's stdout. */
  stdout: string
  /** The other command's entry, when that is what wrangler wrote. */
  other: Other | undefined
}

/** An entry of the other command: a Preview's, or a production deploy's. */
type Other = {
  id: Id
  workerName: string | undefined
  /** Its targets, or its URL lists. */
  lists: 'given' | 'empty' | 'absent'
}

/** `text` after `padding` letters, which take a name to its length limit. */
type Name = {padding: number; text: string}

type Production = Run & {
  kind: 'production'
  versionId: Id
  /** Whether the entry's name is `null`, which only a deploy's can be. */
  nullWorkerName: boolean
  /** Whether the entry has a `targets` list at all. */
  listsTargets: boolean
  workersDev: boolean
  /** Nine stand for the first of a longer list, which wrangler cuts there. */
  routes: ReadonlyArray<Route>
  domains: ReadonlyArray<Domain>
  /** Targets that are no address: schedules, queues, workflows. */
  others: ReadonlyArray<string>
}

type Preview = Run & {
  kind: 'preview'
  previewId: Id
  deploymentId: Id
  deploymentUrls: ReadonlyArray<string> | undefined
  previewUrls: ReadonlyArray<string> | undefined
}

type History = Production | Preview

const {version_id: VERSION_ID} = DEPLOY_ENTRY
const {deployment_id: DEPLOYMENT_ID, preview_id: PREVIEW_ID} = PREVIEW_ENTRY
const WORKERS_DEV = 'https://site.example.workers.dev'
const DEPLOYMENT_URL = 'https://3bf3e78f-site.example.workers.dev'
const PREVIEW_URL = 'https://main-site.example.workers.dev'
const SECOND_URL = 'https://second.example.com'
const DOMAIN_COUNT_MAX = 3
/** Of more than 10 routes wrangler lists 9, and a line for the rest. */
const ROUTE_COUNT_MAX = 9

const joinLines = (lines: ReadonlyArray<string>) => lines.join('\n')
const splitLines = (value: unknown) => String(value).split('\n')

/**
 * Lines and outer whitespace, so that cutting or trimming shows; markup, so a
 * summary that shows it raw differs from one that escapes it; and a line the
 * runner would act on.
 */
const outputLines = fc.array(
  fc.constantFrom<string>(
    '',
    ' Uploaded <site> & "assets" ',
    '::error::x',
    'success'
  ),
  {maxLength: 4}
)
// `splitLines` takes a value apart again, for shrinking.
// oxlint-disable-next-line unicorn/no-array-method-this-argument
const stdout = outputLines.map(lines => joinLines(lines), splitLines)

const zone = fc.constantFrom<Zone>('none', 'id', 'name')
const host = fc.constantFrom('example.com', 'shop.example.com', 'a.b.test')
const flag = fc.option(fc.boolean(), {nil: undefined})
const id = fc.oneof(
  {weight: 8, arbitrary: fc.constant<Id>('given')},
  {weight: 1, arbitrary: fc.constantFrom<Id>('empty', 'absent')}
)

const route: fc.Arbitrary<Route> = fc.record({
  scheme: fc.constantFrom('', 'http://', 'https://'),
  wildcard: fc.constantFrom('', '*', '*.'),
  host,
  // Cloudflare allows a wildcard only at the end of a path.
  path: fc.constantFrom('', '/', '/*', '/docs', '/docs/*', '/api*'),
  zone
})

const domain: fc.Arbitrary<Domain> = fc.record({
  host,
  zone,
  enabled: flag,
  previewsEnabled: flag
})

/** Characters a Preview name allows inside, at its ends, and nowhere. */
const nameUnit = fc.constantFrom(...'aZ09-_/.+=@ é\n~<')

const name: fc.Arbitrary<Name> = fc.record({
  padding: fc.oneof(
    {weight: 6, arbitrary: fc.constant(0)},
    {weight: 1, arbitrary: fc.integer({min: 250, max: 258})}
  ),
  text: fc.string({unit: nameUnit, maxLength: 4})
})

const run = {
  // Mostly valid, so most histories get as far as wrangler.
  branch: fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record({
        padding: fc.constant(0),
        text: fc.constantFrom('main', 'feature/x')
      })
    },
    {weight: 1, arbitrary: name}
  ),
  branchInput: fc.option(name, {nil: undefined, freq: 2}),
  workerName: fc.option(fc.constantFrom('site', 'other-site', ''), {
    nil: undefined
  }),
  workerNameInput: fc.option(fc.constant('input-site'), {nil: undefined}),
  stdout,
  other: fc.oneof(
    // oxlint-disable-next-line unicorn/no-useless-undefined
    {weight: 9, arbitrary: fc.constant(undefined)},
    {
      weight: 1,
      arbitrary: fc.record<Other>({
        id,
        workerName: fc.option(fc.constantFrom('site', ''), {nil: undefined}),
        lists: fc.constantFrom('given', 'empty', 'absent')
      })
    }
  )
}

const production: fc.Arbitrary<Production> = fc.record({
  kind: fc.constant('production'),
  ...run,
  versionId: id,
  nullWorkerName: fc.boolean(),
  listsTargets: fc.oneof(
    {weight: 8, arbitrary: fc.constant(true)},
    {weight: 1, arbitrary: fc.constant(false)}
  ),
  workersDev: fc.oneof(
    {weight: 3, arbitrary: fc.constant(false)},
    {weight: 1, arbitrary: fc.constant(true)}
  ),
  routes: fc.oneof(
    {weight: 3, arbitrary: fc.array(route, {maxLength: 2})},
    {weight: 1, arbitrary: fc.array(route, {maxLength: ROUTE_COUNT_MAX})}
  ),
  domains: fc.array(domain, {maxLength: DOMAIN_COUNT_MAX}),
  others: fc.array(
    fc.constantFrom(
      'schedule: 0 0 * * *',
      'schedule: */5 * * * *',
      'schedule: @daily',
      'Producer for jobs@site',
      'Producer for jobs',
      'Consumer for jobs',
      'workflow: import',
      'event triggers: 2'
    ),
    {maxLength: 2}
  )
})

/** Only the first item counts, even when it is empty and a second is not. */
const urls = (first: string) =>
  fc.option(
    fc.array(fc.constantFrom(first, '', SECOND_URL), {
      maxLength: 2
    }),
    {nil: undefined, freq: 5}
  )

const preview: fc.Arbitrary<Preview> = fc.record({
  kind: fc.constant('preview'),
  ...run,
  previewId: id,
  deploymentId: id,
  deploymentUrls: urls(DEPLOYMENT_URL),
  previewUrls: urls(PREVIEW_URL)
})

const arbitrary: fc.Arbitrary<History> = fc.oneof(production, preview)

// ---------------------------------------------------------------------------
// Model: what the config, the entry's facts and the inputs decide
// ---------------------------------------------------------------------------

const nameOf = ({padding, text}: Name): string => 'x'.repeat(padding) + text

/**
 * The page a route names. A final `/*` is everything under the path, so the
 * path itself is a page of it; any other `*` stands for text nobody knows.
 */
const routePage = ({scheme, wildcard, host: hostname, path}: Route) => {
  const page = path.endsWith('/*') ? path.slice(0, -2) : path
  return wildcard === '' && !page.includes('*')
    ? `${scheme || 'https://'}${hostname}${page}`
    : undefined
}

/**
 * A custom domain's page: it serves production unless `enabled` is false,
 * "Preview only" (Cloudflare Docs, Workers Previews, Custom domains).
 */
const domainPage = ({host: hostname, enabled}: Domain) =>
  enabled === false ? undefined : `https://${hostname}`

const productionPage = (history: Production): string | undefined => {
  if (!history.listsTargets) {
    return undefined
  }
  return [
    history.workersDev ? WORKERS_DEV : undefined,
    ...history.routes.map(entry => routePage(entry)),
    ...history.domains.map(entry => domainPage(entry))
  ].find(page => page !== undefined)
}

/** The Preview the run deploys to: the `branch` input's, or the branch's. */
const previewNameOf = (history: History): string =>
  nameOf(history.branchInput ?? history.branch)

const isAsciiLetterOrDigit = (character: string | undefined): boolean =>
  character !== undefined &&
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.includes(
    character
  )

/** Cloudflare's rule (API, Create Preview, `name`), character by character. */
const isValidName = (value: string): boolean =>
  value.length <= 256 &&
  isAsciiLetterOrDigit(value.at(0)) &&
  isAsciiLetterOrDigit(value.at(-1)) &&
  [...value].every(
    character => isAsciiLetterOrDigit(character) || '-_/.+='.includes(character)
  )

/**
 * The first item of a list of URLs. An absent list and an empty first item are
 * no URL, whatever follows: which later one to trust, nobody has said.
 */
const firstUrl = (list: ReadonlyArray<string> | undefined) =>
  list?.[0] === '' ? undefined : list?.[0]

type Reported = {
  product: string
  id: string
  url: string
  alias: string
  environment: string
  name: string
  logUrl: string
  cloudflare: Record<string, string>
}

/** Each way a deploy fails, and what its message has to say. */
type Failure =
  | 'invalid name'
  | 'no deployment reported'
  | 'no Worker name'
  | 'no Preview URL'
  | 'wrong kind'

type Expected =
  | {ok: true; record: Reported}
  | {ok: false; failure: Failure; says: ReadonlyArray<string>}

const failed = (
  failure: Failure,
  ...says: ReadonlyArray<string>
): Expected => ({ok: false, failure, says})

const hasIds = (history: History): boolean =>
  history.kind === 'production'
    ? history.versionId === 'given'
    : history.previewId === 'given' && history.deploymentId === 'given'

/** The entry's name, or the input's; an empty one is none. */
const workerNameOf = (history: History) => {
  const reported =
    history.kind === 'production' && history.nullWorkerName
      ? undefined
      : history.workerName
  return reported === '' || reported === undefined
    ? history.workerNameInput
    : reported
}

const recordOf = (
  history: History,
  worker: string,
  page?: string
): Reported => {
  // The Worker's page in the dashboard, where Cloudflare shows its deploys.
  const logUrl = `https://dash.cloudflare.com/${MOCK_ACCOUNT_ID}/workers/services/view/${worker}/production`
  const url = page ?? logUrl
  const shared = {
    product: 'Cloudflare Workers',
    url,
    environment: history.kind,
    name: worker,
    logUrl
  }
  const cloudflare = {
    accountId: MOCK_ACCOUNT_ID,
    workerName: worker,
    environment: history.kind
  }
  return history.kind === 'production'
    ? {
        ...shared,
        id: VERSION_ID,
        alias: url,
        cloudflare: {...cloudflare, id: VERSION_ID}
      }
    : {
        ...shared,
        id: DEPLOYMENT_ID,
        alias: firstUrl(history.previewUrls) ?? url,
        cloudflare: {...cloudflare, id: DEPLOYMENT_ID, previewId: PREVIEW_ID}
      }
}

/**
 * The deploy's result, from the first thing that stops it: the name is known
 * before wrangler runs, and a URL is only missing from a deployment that could
 * be recorded.
 */
const model = (history: History): Expected => {
  const previewName = previewNameOf(history)
  if (history.kind === 'preview' && !isValidName(previewName)) {
    return failed(
      'invalid name',
      `'${previewName}' is not a valid Preview name`,
      'Set the branch input to a valid name'
    )
  }
  if (history.other !== undefined) {
    return failed('wrong kind')
  }
  if (!hasIds(history)) {
    return failed(
      'no deployment reported',
      `wrangler ${history.kind === 'production' ? 'deploy' : 'preview'} reported no deployment`,
      'Use wrangler-version 4.135.0 or newer'
    )
  }
  const worker = workerNameOf(history)
  if (worker === undefined) {
    return failed(
      'no Worker name',
      "wrangler didn't report the Worker's name",
      'Set cloudflare-worker-name'
    )
  }
  if (history.kind === 'production') {
    return {
      ok: true,
      record: recordOf(history, worker, productionPage(history))
    }
  }
  const page = firstUrl(history.deploymentUrls)
  return page === undefined
    ? failed(
        'no Preview URL',
        'the Preview has no URL',
        'preview_urls to true',
        'previews_enabled to true'
      )
    : {ok: true, record: recordOf(history, worker, page)}
}

// ---------------------------------------------------------------------------
// Reach: the states the laws need, each entered by a constructed history
// ---------------------------------------------------------------------------

const MAIN: Name = {padding: 0, text: 'main'}

const PRODUCTION: Production = {
  kind: 'production',
  branch: MAIN,
  branchInput: undefined,
  workerName: 'site',
  workerNameInput: undefined,
  stdout: 'success',
  other: undefined,
  versionId: 'given',
  nullWorkerName: false,
  listsTargets: true,
  workersDev: false,
  routes: [],
  domains: [],
  others: []
}

const PREVIEW: Preview = {
  kind: 'preview',
  branch: MAIN,
  branchInput: undefined,
  workerName: 'site',
  workerNameInput: undefined,
  stdout: 'success',
  other: undefined,
  previewId: 'given',
  deploymentId: 'given',
  deploymentUrls: [DEPLOYMENT_URL],
  previewUrls: [PREVIEW_URL]
}

const DOMAIN: Domain = {
  host: 'shop.example.com',
  zone: 'none',
  enabled: undefined,
  previewsEnabled: undefined
}

const ROUTE: Route = {
  scheme: '',
  wildcard: '',
  host: 'example.com',
  path: '/*',
  zone: 'none'
}

const OTHER: Other = {id: 'given', workerName: 'site', lists: 'given'}

type Enters = (history: History, expected: Expected) => boolean

const failedAs =
  (failure: Failure): Enters =>
  (_history, expected) =>
    !expected.ok && expected.failure === failure

const inPreview =
  (matches: (history: Preview) => boolean): Enters =>
  (history, expected) =>
    history.kind === 'preview' && expected.ok && matches(history)

const inProduction =
  (matches: (history: Production) => boolean): Enters =>
  (history, expected) =>
    history.kind === 'production' &&
    history.listsTargets &&
    expected.ok &&
    matches(history)

/** Production whose first target is a route. */
const routeFirst = (matches: (first: Route, history: Production) => boolean) =>
  inProduction(history => {
    const [first] = history.routes
    return !history.workersDev && first !== undefined && matches(first, history)
  })

/** Production with a custom domain, and no page listed before the first. */
const domainFirst = (
  matches: (first: Domain, history: Production) => boolean
) =>
  inProduction(history => {
    const [first] = history.domains
    return (
      !history.workersDev &&
      history.routes.every(entry => routePage(entry) === undefined) &&
      first !== undefined &&
      matches(first, history)
    )
  })

/**
 * What a constructed history starts from: its generated base, where that is of
 * the same kind, with only the parts forced that let the deploy be reported in
 * full. A state forces what it needs on top, so its bases differ in the rest.
 */
const productionFrom = (
  base: History,
  forced: (varied: Production) => Partial<Production>
): Production => {
  const varied = base.kind === 'production' ? base : PRODUCTION
  const reported: Production = {
    ...varied,
    stdout: base.stdout,
    workerNameInput: base.workerNameInput,
    other: undefined,
    workerName: varied.workerName || 'site',
    versionId: 'given',
    nullWorkerName: false,
    listsTargets: true,
    workersDev: false
  }
  return {...reported, ...forced(reported)}
}

const previewFrom = (
  base: History,
  forced: (varied: Preview) => Partial<Preview>
): Preview => {
  const varied = base.kind === 'preview' ? base : PREVIEW
  const reported: Preview = {
    ...varied,
    stdout: base.stdout,
    workerNameInput: base.workerNameInput,
    other: undefined,
    workerName: varied.workerName || 'site',
    previewId: 'given',
    deploymentId: 'given',
    deploymentUrls: [DEPLOYMENT_URL],
    ...(!isValidName(previewNameOf(varied)) && {
      branch: MAIN,
      branchInput: undefined
    })
  }
  return {...reported, ...forced(reported)}
}

/** `first` before the base's domains, and no route that is a page. */
const domainsFrom =
  (...first: ReadonlyArray<Partial<Domain>>) =>
  (varied: Production): Partial<Production> => ({
    routes: varied.routes.filter(entry => routePage(entry) === undefined),
    domains: [
      ...first.map(entry => ({...DOMAIN, ...entry})),
      ...varied.domains
    ].slice(0, DOMAIN_COUNT_MAX)
  })

/** `first` before the base's routes. */
const routesFrom =
  (...first: ReadonlyArray<Partial<Route>>) =>
  (varied: Production): Partial<Production> => ({
    routes: [
      ...first.map(entry => ({...ROUTE, ...entry})),
      ...varied.routes
    ].slice(0, ROUTE_COUNT_MAX)
  })

const WILDCARDS = Array.from({length: ROUTE_COUNT_MAX}, () => ({
  ...ROUTE,
  wildcard: '*.' as const
}))

/** Each state: the history built to enter it, and which histories do. */
const STATES: Record<
  string,
  {build: (base: History) => History; enters: Enters}
> = {
  'a custom domain labelled for Previews': {
    build: base => productionFrom(base, domainsFrom({previewsEnabled: true})),
    enters: domainFirst(
      ({enabled, previewsEnabled}) =>
        enabled !== false && previewsEnabled === true
    )
  },
  'a custom domain labelled without Previews': {
    build: base => productionFrom(base, domainsFrom({previewsEnabled: false})),
    enters: domainFirst(
      ({enabled, previewsEnabled}) =>
        enabled !== false && previewsEnabled === false
    )
  },
  'a custom domain labelled for production': {
    build: base =>
      productionFrom(base, domainsFrom({zone: 'name', enabled: true})),
    enters: domainFirst(({enabled}) => enabled === true)
  },
  'a Preview-only domain before one that serves production': {
    build: base =>
      productionFrom(
        base,
        domainsFrom(
          {enabled: false, previewsEnabled: true},
          {host: 'example.com'}
        )
      ),
    enters: domainFirst(
      ({enabled}, history) =>
        enabled === false && productionPage(history) !== undefined
    )
  },
  'only a Preview-only domain': {
    build: base =>
      productionFrom(base, varied => ({
        ...domainsFrom()(varied),
        domains: [{...DOMAIN, enabled: false, previewsEnabled: true}]
      })),
    enters: domainFirst(
      ({enabled}, history) =>
        enabled === false && productionPage(history) === undefined
    )
  },
  'a wildcard route before a page': {
    build: base =>
      productionFrom(
        base,
        routesFrom({wildcard: '*.'}, {path: '/api*'}, {path: '/docs'})
      ),
    enters: routeFirst(
      (first, history) =>
        routePage(first) === undefined && productionPage(history) !== undefined
    )
  },
  'the last route of a long list is the first page': {
    build: base =>
      productionFrom(base, () => ({
        routes: [...WILDCARDS.slice(1), {...ROUTE, path: '/docs'}]
      })),
    enters: inProduction(
      history =>
        !history.workersDev &&
        history.routes.length === ROUTE_COUNT_MAX &&
        history.routes.findIndex(entry => routePage(entry) !== undefined) ===
          ROUTE_COUNT_MAX - 1
    )
  },
  'a route with a path and a zone': {
    build: base =>
      productionFrom(base, routesFrom({path: '/docs/*', zone: 'id'})),
    enters: routeFirst(
      ({path, wildcard, zone: of}) =>
        path === '/docs/*' && wildcard === '' && of !== 'none'
    )
  },
  'a route with a scheme': {
    build: base => productionFrom(base, routesFrom({scheme: 'http://'})),
    enters: routeFirst(
      ({scheme, wildcard}) => scheme === 'http://' && wildcard === ''
    )
  },
  'the workers.dev host': {
    build: base => productionFrom(base, () => ({workersDev: true})),
    enters: inProduction(({workersDev}) => workersDev)
  },
  'targets that are no address': {
    build: base =>
      productionFrom(base, () => ({
        routes: WILDCARDS,
        domains: [],
        others: ['schedule: 0 0 * * *', 'Producer for jobs']
      })),
    enters: inProduction(
      history =>
        history.others.length > 0 &&
        history.routes.length === ROUTE_COUNT_MAX &&
        productionPage(history) === undefined
    )
  },
  'no list of targets': {
    build: base => productionFrom(base, () => ({listsTargets: false})),
    enters: (history, expected) =>
      history.kind === 'production' && !history.listsTargets && expected.ok
  },
  'a Preview with its own URL': {
    build: base => previewFrom(base, () => ({previewUrls: [PREVIEW_URL]})),
    enters: inPreview(({previewUrls}) => firstUrl(previewUrls) !== undefined)
  },
  'a Preview whose first URL is empty': {
    build: base => previewFrom(base, () => ({previewUrls: ['', SECOND_URL]})),
    enters: inPreview(
      ({previewUrls}) => previewUrls?.[0] === '' && previewUrls.length > 1
    )
  },
  'a Preview without a list of URLs': {
    build: base => previewFrom(base, () => ({previewUrls: undefined})),
    enters: inPreview(({previewUrls}) => previewUrls === undefined)
  },
  'a deployment without a URL': {
    build: base => previewFrom(base, () => ({deploymentUrls: []})),
    enters: failedAs('no Preview URL')
  },
  'a deployment whose first URL is empty': {
    build: base =>
      previewFrom(base, () => ({deploymentUrls: ['', SECOND_URL]})),
    enters: (history, expected) =>
      history.kind === 'preview' &&
      failedAs('no Preview URL')(history, expected) &&
      history.deploymentUrls?.[1] === SECOND_URL
  },
  'a name only the input gives': {
    build: base =>
      previewFrom(base, () => ({
        workerName: undefined,
        workerNameInput: 'input-site'
      })),
    enters: (history, expected) =>
      expected.ok &&
      expected.record.name === history.workerNameInput &&
      history.workerName === undefined
  },
  'a name both give': {
    build: base =>
      productionFrom(base, () => ({workerNameInput: 'input-site'})),
    enters: (history, expected) =>
      expected.ok &&
      history.workerNameInput !== undefined &&
      expected.record.name !== history.workerNameInput
  },
  'no name for the Worker': {
    build: base =>
      productionFrom(base, () => ({
        nullWorkerName: true,
        workerNameInput: undefined
      })),
    enters: failedAs('no Worker name')
  },
  'no deployment id': {
    build: base => previewFrom(base, () => ({deploymentId: 'empty'})),
    enters: failedAs('no deployment reported')
  },
  'a name of 256 characters': {
    build: base =>
      previewFrom(base, () => ({
        branch: {padding: 253, text: '/a9'},
        branchInput: undefined
      })),
    enters: inPreview(history => previewNameOf(history).length === 256)
  },
  'a name of 257 characters': {
    build: base =>
      previewFrom(base, () => ({
        branch: {padding: 254, text: 'a_Z'},
        branchInput: undefined
      })),
    enters: (history, expected) =>
      failedAs('invalid name')(history, expected) &&
      isValidName(previewNameOf(history).slice(1))
  },
  'a name with a character Cloudflare refuses': {
    build: base =>
      previewFrom(base, () => ({
        branch: {padding: 0, text: 'a@a'},
        branchInput: undefined
      })),
    enters: (history, expected) =>
      failedAs('invalid name')(history, expected) &&
      previewNameOf(history).includes('@')
  },
  'a branch input in place of the branch': {
    build: base =>
      previewFrom(base, () => ({
        branch: {padding: 0, text: '@'},
        branchInput: {padding: 0, text: 'a/Z'}
      })),
    enters: inPreview(({branchInput}) => branchInput !== undefined)
  },
  'an empty branch input': {
    build: base =>
      previewFrom(base, () => ({
        branch: MAIN,
        branchInput: {padding: 0, text: ''}
      })),
    enters: (history, expected) =>
      failedAs('invalid name')(history, expected) &&
      previewNameOf(history) === ''
  },
  'a production deploy that reports a Preview': {
    build: base => productionFrom(base, () => ({other: OTHER})),
    enters: (history, expected) =>
      history.kind === 'production' &&
      failedAs('wrong kind')(history, expected) &&
      history.other?.lists === 'given'
  },
  'a preview that reports a production deploy': {
    build: base => previewFrom(base, () => ({other: OTHER})),
    enters: (history, expected) =>
      history.kind === 'preview' &&
      failedAs('wrong kind')(history, expected) &&
      history.other?.lists === 'given'
  },
  'output of several lines': {
    build: base =>
      productionFrom(base, () => ({stdout: '\nsuccess\n::error::x\n'})),
    enters: (history, expected) =>
      expected.ok && history.stdout.trim().includes('\n')
  },
  // A URL parser reads the text before an @ as a username.
  'a target with an @ that is no address': {
    build: base =>
      productionFrom(base, () => ({
        routes: WILDCARDS,
        domains: [],
        others: ['schedule: @daily', 'Producer for jobs@site']
      })),
    enters: inProduction(
      history =>
        history.others.some(other => other.includes('@')) &&
        productionPage(history) === undefined
    )
  }
}

const reached = (
  history: History,
  _trace: unknown,
  expected: Expected
): ReadonlyArray<string> =>
  Object.entries(STATES)
    .filter(([, {enters}]) => enters(history, expected))
    .map(([state]) => state)

// ---------------------------------------------------------------------------
// Driver: the real step, with a stand-in for npx
// ---------------------------------------------------------------------------

/** Wrangler's label for the zone, as its `renderRoute` writes it. */
const zoneText: Record<Zone, string> = {
  none: '',
  id: 'zone id: 023e105f4ecef8ad9ca31a8372d0c353',
  name: 'zone name: example.com'
}

const routeTarget = ({
  scheme,
  wildcard,
  host: hostname,
  path,
  zone: of
}: Route) =>
  `${scheme}${wildcard}${hostname}${path}${of === 'none' ? '' : ` (${zoneText[of]})`}`

const flagText = (label: string, value: boolean | undefined) =>
  value === undefined ? [] : [`${label}: ${value ? 'enabled' : 'disabled'}`]

const domainTarget = (entry: Domain): string => {
  const flags = [
    ...flagText('production', entry.enabled),
    ...flagText('previews', entry.previewsEnabled)
  ]
  const of = entry.zone === 'none' ? '' : ` - ${zoneText[entry.zone]}`
  return `${entry.host} (custom domain${of})${flags.length > 0 ? ` [${flags.join(', ')}]` : ''}`
}

const idText = (value: Id, given: string) =>
  ({given, empty: '', absent: undefined})[value]

/** The entry wrangler writes; JSON drops the `undefined` fields. */
const entryOf = (history: History): object =>
  history.kind === 'production'
    ? {
        type: 'deploy',
        version: 1,
        // oxlint-disable-next-line unicorn/no-null
        worker_name: history.nullWorkerName ? null : history.workerName,
        version_id: idText(history.versionId, VERSION_ID),
        targets: history.listsTargets
          ? [
              ...(history.workersDev ? [WORKERS_DEV] : []),
              ...history.routes.map(entry => routeTarget(entry)),
              ...(history.routes.length === ROUTE_COUNT_MAX
                ? ['...and 3 more routes']
                : []),
              ...history.domains.map(entry => domainTarget(entry)),
              ...history.others
            ]
          : undefined
      }
    : {
        type: 'preview',
        version: 1,
        worker_name: history.workerName,
        preview_id: idText(history.previewId, PREVIEW_ID),
        preview_urls: history.previewUrls,
        deployment_id: idText(history.deploymentId, DEPLOYMENT_ID),
        deployment_urls: history.deploymentUrls
      }

/** The text a browser shows for a summary cell, and where it links. */
const cellShown = (html: string) => ({
  text: html
    .replaceAll(/<[^>]*>/g, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&'),
  href: /<a href='([^']*)'/.exec(html)?.[1]
})

// oxlint-disable-next-line typescript/unbound-method
const addTable = vi.mocked(summary.addTable)
// oxlint-disable-next-line typescript/unbound-method
const write = vi.mocked(summary.write)

/** How often the summary was written with all its tables in it. */
const summaryWrites = (): number => {
  const tables = addTable.mock.invocationCallOrder
  return write.mock.invocationCallOrder.filter(order =>
    tables.every(table => table < order)
  ).length
}

/**
 * The summary's rows by their label, header row left out. Anything that is no
 * row is kept under a label no summary has, so a check rejects it.
 */
const summaryRows = () =>
  Object.fromEntries(
    addTable.mock.calls
      .flatMap(([rows]) => rows)
      .flatMap((row: unknown): ReadonlyArray<[string, unknown]> => {
        if (!Array.isArray(row)) {
          return [['no row', String(row)]]
        }
        const [label, value] = row as ReadonlyArray<unknown>
        return typeof label === 'string' && typeof value === 'string'
          ? [[label, cellShown(value)]]
          : []
      })
  )

/** The entry in the output file: the run's own, or the other command's. */
const reportedEntry = (history: History): object => {
  const {other} = history
  if (other === undefined) {
    return entryOf(history)
  }
  const {id: given, workerName, lists} = other
  if (history.kind === 'preview') {
    return entryOf({
      ...PRODUCTION,
      workerName,
      versionId: given,
      listsTargets: lists !== 'absent',
      workersDev: lists === 'given'
    })
  }
  const listed = (url: string) =>
    ({given: [url], empty: [], absent: undefined})[lists]
  return entryOf({
    ...PREVIEW,
    workerName,
    deploymentId: given,
    deploymentUrls: listed(DEPLOYMENT_URL),
    previewUrls: listed(PREVIEW_URL)
  })
}

/**
 * What a run cut short would record. Before wrangler reports, the step tracks
 * a lookup on Cloudflare; only what it tracks after that is run here.
 */
const recordedBy = async (
  tracked: ReadonlyArray<Effect.Effect<RecordedDeployment | undefined, Error>>
): Promise<unknown> => {
  const last = tracked.at(-1)
  if (last === undefined || tracked.length < 2) {
    return 'nothing reported'
  }
  const exit = await Effect.runPromiseExit(last)
  return Exit.isSuccess(exit)
    ? exit.value
    : errorMessage(Cause.squash(exit.cause))
}

type Observe = (checkpoint: string, value: unknown) => void

/** Loaded per history, so a module that fails to load is observed. */
const loadOwned = async () => {
  try {
    return await import('@/common/cloudflare/workers/create.js')
  } catch (error) {
    return {error: String(error)}
  }
}

const driver = async (history: History, observe: Observe): Promise<void> => {
  vi.mocked(execFileAsync).mockReset()
  vi.mocked(setOutput).mockClear()
  vi.mocked(info).mockClear()
  addTable.mockClear()
  write.mockClear()
  vi.mocked(execFileAsync).mockImplementationOnce(
    wranglerWriting(wranglerOutput(reportedEntry(history)), history.stdout)
  )
  const owned = await loadOwned()
  if ('error' in owned) {
    observe('load', owned.error)
    return
  }
  const {branchInput} = history
  const tracked: Array<Effect.Effect<RecordedDeployment | undefined, Error>> =
    []
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const context = yield* GitHubContext
      return yield* owned
        .createWorkersDeployment({
          environment: history.kind,
          branch: branchInput && nameOf(branchInput),
          accountId: MOCK_ACCOUNT_ID,
          workerName: history.workerNameInput,
          workingDirectory: '.',
          wranglerVersion: '4.176.2'
        })
        .pipe(
          Effect.provideService(GitHubContext, {
            ...context,
            branch: nameOf(history.branch)
          }),
          Effect.provideService(TrackDeployment, find => {
            tracked.push(find)
          })
        )
    }).pipe(Effect.provide(CommonLayer))
  )

  // After `wrangler@<version>`: nothing at all when it never ran.
  observe(
    'wrangler',
    vi.mocked(execFileAsync).mock.calls.map(([, args]) => args.slice(1))
  )
  observe('tracked', await recordedBy(tracked))
  observe('outputs', Object.fromEntries(vi.mocked(setOutput).mock.calls))
  if (Exit.isFailure(exit)) {
    observe('result', {
      ok: false,
      crashed: Cause.hasDies(exit.cause),
      message: errorMessage(Cause.squash(exit.cause))
    })
    return
  }
  observe('result', {ok: true, ...exit.value})
  observe(
    'log',
    // `logVerbatim` marks the output's ends with a random token.
    vi
      .mocked(info)
      .mock.calls.map(([line]) => line.replaceAll(/[\da-f-]{36}/g, 'token'))
  )
  observe('summary', summaryRows())
  observe('summary writes', summaryWrites())
}

// ---------------------------------------------------------------------------
// Checks: each compares what one law speaks about
// ---------------------------------------------------------------------------

type Trace = ReadonlyArray<Observation>

type Result =
  | {ok: true; deployment: Reported | undefined; wranglerOutput: string}
  | {ok: false; crashed: boolean; message: string}

const at = (trace: Trace, checkpoint: string): unknown =>
  trace.find(observation => observation.checkpoint === checkpoint)?.value

/** What the step returned; a module that didn't load is a crash. */
const resultOf = (trace: Trace): Result =>
  (at(trace, 'result') as Result | undefined) ?? {
    ok: false,
    crashed: true,
    message: String(at(trace, 'load'))
  }

/** `fields` of the returned deployment, or why there is none. */
const returned = (
  result: Result,
  ...fields: ReadonlyArray<keyof Reported>
): unknown =>
  result.ok ? picked(result.deployment, ...fields) : result.message

const picked = (
  record: Reported | undefined,
  ...fields: ReadonlyArray<keyof Reported>
) => Object.fromEntries(fields.map(field => [field, record?.[field]]))

/** The failure the model names, and a message that says each of its parts. */
const failsSaying = (
  law: string,
  result: Result,
  says: ReadonlyArray<string>
) => {
  if (result.ok || result.crashed) {
    return violation('result', `should fail saying ${says.join('; ')}`, law, {
      actual: result,
      expected: says
    })
  }
  return differs(
    'result',
    law,
    says.filter(part => result.message.includes(part)),
    says,
    `the message is: ${result.message}`
  )
}

/** Compares `fields` of the record, and the failures that `law` speaks of. */
const checkRecord =
  (
    law: string,
    {
      fields,
      failures,
      kind
    }: {
      fields: ReadonlyArray<keyof Reported>
      failures: ReadonlyArray<Failure>
      kind?: History['kind']
    }
  ) =>
  (history: History, trace: Trace, expected: Expected) => {
    if (kind !== undefined && history.kind !== kind) {
      return pass
    }
    const result = resultOf(trace)
    if (expected.ok) {
      return (
        differs(
          'result',
          law,
          returned(result, ...fields),
          picked(expected.record, ...fields)
        ) ?? pass
      )
    }
    return failures.includes(expected.failure)
      ? (failsSaying(law, result, expected.says) ?? pass)
      : pass
  }

/**
 * What wrangler was run with: the command, and a preview's name. In a
 * production deploy `--name` is the Worker's, which no law speaks of.
 */
const checkName = (history: History, trace: Trace, expected: Expected) => {
  const runs = (at(trace, 'wrangler') ?? []) as ReadonlyArray<
    ReadonlyArray<string>
  >
  if (!expected.ok && expected.failure === 'invalid name') {
    return (
      differs('wrangler', LAW_NAME, runs, [], 'wrangler ran') ??
      failsSaying(LAW_NAME, resultOf(trace), expected.says) ??
      pass
    )
  }
  if (history.kind === 'production') {
    return (
      differs(
        'wrangler',
        LAW_NAME,
        runs.map(([command]) => command),
        ['deploy']
      ) ?? pass
    )
  }
  return (
    differs(
      'wrangler',
      LAW_NAME,
      runs.map(args => [
        args[0],
        ...args.filter(argument => argument.startsWith('--name='))
      ]),
      [['preview', `--name=${previewNameOf(history)}`]]
    ) ?? pass
  )
}

/** The summary's rows for `record`; a preview names its Preview too. */
const rowsOf = (history: History, record: Reported, output: string) => ({
  'Environment:': {text: record.environment, href: undefined},
  'Worker:': {text: record.name, href: undefined},
  ...(history.kind === 'preview' && {
    'Preview:': {text: previewNameOf(history), href: undefined}
  }),
  'URL:': {text: record.url, href: record.url},
  'Alias URL:': {text: record.alias, href: record.alias},
  'Wrangler Output:': {text: output, href: undefined}
})

/** The git rows are `deploymentSummaryGitRows`', shared with Pages. */
const withoutGitRows = (rows: unknown) => {
  const {
    'Branch:': _branch,
    'Commit Hash:': _commit,
    ...rest
  } = (rows ?? {}) as Record<string, unknown>
  return rest
}

const checkOneAnswer = (history: History, trace: Trace, expected: Expected) => {
  if (!expected.ok) {
    return pass
  }
  const result = resultOf(trace)
  if (!result.ok) {
    return violation(
      'result',
      `a deploy wrangler reported in full failed: ${result.message}`,
      LAW_ONE_ANSWER
    )
  }
  const {deployment, wranglerOutput: output} = result
  if (deployment === undefined) {
    return violation(
      'result',
      'the step returned no deployment',
      LAW_ONE_ANSWER
    )
  }
  return (
    differs('result', LAW_ONE_ANSWER, output, history.stdout) ??
    differs('outputs', LAW_ONE_ANSWER, at(trace, 'outputs'), {
      ...picked(deployment, 'id', 'url', 'environment', 'alias'),
      wrangler: output
    }) ??
    differs(
      'summary',
      LAW_ONE_ANSWER,
      withoutGitRows(at(trace, 'summary')),
      rowsOf(history, deployment, output)
    ) ??
    differs('summary writes', LAW_ONE_ANSWER, at(trace, 'summary writes'), 1) ??
    pass
  )
}

/** The runner acts on nothing between the two markers. */
const loggedVerbatim = (output: string) => [
  '::stop-commands::token',
  output,
  '::token::'
]

const checkLog = (history: History, trace: Trace, expected: Expected) =>
  expected.ok
    ? (differs(
        'log',
        LAW_LOG,
        at(trace, 'log'),
        loggedVerbatim(history.stdout)
      ) ?? pass)
    : pass

/** The deployment wrangler reported, even where the step then fails. */
const reportedRecord = (
  history: History,
  expected: Expected
): Reported | undefined => {
  if (expected.ok) {
    return expected.record
  }
  const worker = workerNameOf(history)
  return expected.failure === 'no Preview URL' && worker !== undefined
    ? recordOf(history, worker)
    : undefined
}

const checkInterrupted = (
  history: History,
  trace: Trace,
  expected: Expected
) => {
  const reported = reportedRecord(history, expected)
  if (reported === undefined) {
    return pass
  }
  const {alias: _alias, ...record} = reported
  const {alias: _tracked, ...tracked} = {
    ...(at(trace, 'tracked') as object | undefined)
  } as Record<string, unknown>
  return differs('tracked', LAW_INTERRUPTED, tracked, record) ?? pass
}

const checkWrongKind = (
  _history: History,
  trace: Trace,
  expected: Expected
) => {
  if (expected.ok || expected.failure !== 'wrong kind') {
    return pass
  }
  return (
    differs('result', LAW_WRONG_KIND, resultOf(trace).ok, false) ??
    differs('outputs', LAW_WRONG_KIND, at(trace, 'outputs'), {}) ??
    pass
  )
}

// ---------------------------------------------------------------------------
// The laws
// ---------------------------------------------------------------------------

const DECISION =
  'Decision by Andy Kenward (GitHub andykenward), 2026-12-29: the five laws as stated; a custom domain with enabled: false is not the production URL; an empty alias is no alias; a Preview without a URL fails naming both ways to get one, preview_urls and a custom domain with previews_enabled; and, the same day, the step log, interrupted preview and wrong kind laws; after review, that the interrupted law, now interrupted deploy, covers every deployment wrangler reports, that only the first item of a list of URLs counts, and that the command is checked in production too.'

const LIMITS =
  "Real wrangler never runs: the order and format of its targets are read from its source (4.135.0 to 4.176.2, renderRoute and triggersDeploy), and a target in another format is not generated. No history cuts a run short: the tracked deployment is read after the step ends, and deploy.oracle.ts owns when it is recorded. A route's path has no spaces or parentheses. Of wrangler's arguments, only the command and a preview's --name are checked. A list of more than 10 routes is always cut to nine and \"...and 3 more routes\"."

const common = {
  histories: {
    arbitrary,
    states: Object.keys(STATES),
    runs: 100,
    fixedSeeds: [1, 20_261_229],
    // Two of the five by default: each history writes and reads wrangler's
    // output file, and the gap check gives a mutant 10 seconds.
    bases: 2,
    constructed: Object.entries(STATES).map(([state, {build}]) => ({
      name: state,
      enters: [state],
      build
    }))
  },
  model,
  reached,
  driver
}

/** A calibration that changes what was observed at `checkpoint`. */
const observationAs =
  (checkpoint: string, change: (value: unknown) => unknown) =>
  (trace: Trace): Trace =>
    trace.map(observation =>
      observation.checkpoint === checkpoint
        ? {...observation, value: change(observation.value)}
        : observation
    )

const observing = (checkpoint: string, value: unknown) =>
  observationAs(checkpoint, () => value)

/** A calibration that changes the deployment the step returned. */
const returning = (change: (record: Reported) => Partial<Reported>) =>
  observationAs('result', value => {
    const result = value as Result
    return result.ok && result.deployment !== undefined
      ? {
          ...result,
          deployment: {...result.deployment, ...change(result.deployment)}
        }
      : result
  })

oracleProperty({
  ...common,
  owns: [
    'src/common/cloudflare/workers/create.ts#targetUrl',
    'src/common/cloudflare/workers/create.ts#createWorkersDeploymentProduction',
    'src/common/cloudflare/workers/create.ts#workersDeployment',
    'src/common/cloudflare/workers/wrangler.ts#DeployEntry'
  ],
  id: LAW_PRODUCTION,
  law: {
    statement:
      "For every production deploy, url and alias are the first target wrangler lists that is a URL serving production, or the Worker's dashboard page when none is. A route is a URL when its only wildcard is a final /*; a custom domain is one unless its config has enabled: false; a schedule, queue or workflow is none.",
    authority: `src/common/cloudflare/workers/create.ts, createWorkersDeploymentProduction: "Its URL is the first target that is one, or the Worker's dashboard page when none is"; Cloudflare Docs, Workers Previews, Custom domains: previews_enabled true with enabled false is "Preview only"; Cloudflare API, Worker Domain, enabled: "If disabled, then requests to the configured hostname will not be routed to the configured Worker". ${DECISION}`,
    limits: LIMITS
  },
  check: checkRecord(LAW_PRODUCTION, {
    kind: 'production',
    fields: ['url', 'alias'],
    failures: []
  }),
  calibrations: [
    {
      name: 'links a labelled custom domain to the dashboard',
      law: LAW_PRODUCTION,
      history: {constructed: 'a custom domain labelled for Previews'},
      corrupt: returning(({logUrl}) => ({url: logUrl, alias: logUrl}))
    },
    {
      name: 'reports a Preview-only domain as production',
      law: LAW_PRODUCTION,
      history: {constructed: 'only a Preview-only domain'},
      corrupt: returning(() => ({
        url: 'https://shop.example.com',
        alias: 'https://shop.example.com'
      }))
    }
  ]
})

// These two next: only they reject some mutants, and the gap check stops at 10
// seconds. The production law stays first, because the check judges a mutant of
// the entry schemas by the file's first test alone.
oracleProperty({
  ...common,
  owns: ['src/common/cloudflare/workers/create.ts#createWorkersDeployment'],
  id: LAW_WRONG_KIND,
  law: {
    statement:
      "For every run whose entry is the other command's, a Preview for a production deploy or a version for a preview, the step fails and sets no outputs.",
    authority: DECISION,
    limits: `${LIMITS} What the failure says is not checked.`
  },
  check: checkWrongKind,
  calibrations: [
    {
      name: 'outputs a Preview as the production deploy',
      law: LAW_WRONG_KIND,
      history: {constructed: 'a production deploy that reports a Preview'},
      corrupt: observing('outputs', {environment: 'preview'})
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/cloudflare/workers/create.ts#createWorkersDeploymentPreview',
    'src/common/cloudflare/workers/create.ts#createWorkersDeploymentProduction',
    'src/common/cloudflare/workers/create.ts#createWorkersDeploymentRun',
    'src/common/cloudflare/workers/create.ts#onEntry',
    'src/common/cloudflare/workers/create.ts#workersDeployment'
  ],
  id: LAW_INTERRUPTED,
  law: {
    statement:
      "For every deploy wrangler reports with its ids and a Worker name, the deployment tracked for a run cut short is that one: its product, id, name, environment, dashboard page and payload, and the URL the step reports. For a preview without a URL, where the step fails, that URL is the Worker's dashboard page.",
    authority: `src/common/cloudflare/workers/create.ts, createWorkersDeploymentPreview: "With preview URLs off it has neither, and both are the Worker's dashboard page"; src/common/deployment.ts, TrackDeployment: "once wrangler has reported the deployment, with that". ${DECISION}`,
    limits: `${LIMITS} The tracked alias is not checked: a GitHub Deployment doesn't record it.`
  },
  check: checkInterrupted,
  calibrations: [
    {
      name: 'tracks no production deploy',
      law: LAW_INTERRUPTED,
      history: {constructed: 'the workers.dev host'},
      corrupt: observing('tracked', 'nothing reported')
    },
    {
      name: 'tracks no deployment',
      law: LAW_INTERRUPTED,
      history: {constructed: 'a deployment without a URL'},
      corrupt: observing('tracked', 'nothing reported')
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/cloudflare/workers/create.ts#createWorkersDeploymentPreview',
    'src/common/cloudflare/workers/create.ts#createWorkersDeploymentRun',
    'src/common/cloudflare/workers/wrangler.ts#PreviewEntry'
  ],
  id: LAW_PREVIEW,
  law: {
    statement:
      'For every preview, url is the first item in the list of URLs of the deployment, and alias the first in that of its Preview, or url when that has none. An absent list, an empty one and one whose first item is empty give no URL, whatever follows the first item. A deployment with no URL fails, saying that the Preview has none and to set preview_urls, or previews_enabled on a custom domain, to true.',
    authority: `workers/README.md, Outputs: url is "URL of this deployment", alias "URL of the Preview, which later deployments to it keep"; src/common/deployment.ts, alias: "The URL that follows the branch, or url when there is none"; workers/README.md, Troubleshooting: "the Preview has no URL"; Cloudflare Docs, Workers Previews, Custom domains: "Enable at least one host to get a Preview URL". ${DECISION}`,
    limits: LIMITS
  },
  check: checkRecord(LAW_PREVIEW, {
    kind: 'preview',
    fields: ['url', 'alias'],
    failures: ['no Preview URL']
  }),
  calibrations: [
    {
      name: 'swaps the deployment URL and the Preview URL',
      law: LAW_PREVIEW,
      history: {constructed: 'a Preview with its own URL'},
      corrupt: returning(({url, alias}) => ({url: alias, alias: url}))
    },
    {
      name: 'reports an empty alias',
      law: LAW_PREVIEW,
      history: {constructed: 'a Preview whose first URL is empty'},
      corrupt: returning(() => ({alias: ''}))
    },
    {
      name: 'names only one way to get a URL',
      law: LAW_PREVIEW,
      history: {constructed: 'a deployment without a URL'},
      corrupt: observing('result', {
        ok: false,
        crashed: false,
        message: 'the Preview has no URL. Set preview_urls to true'
      })
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/cloudflare/workers/create.ts#createWorkersDeploymentFromEntry',
    'src/common/cloudflare/workers/create.ts#createWorkersDeploymentPreview',
    'src/common/cloudflare/workers/create.ts#createWorkersDeploymentProduction',
    'src/common/cloudflare/workers/create.ts#workersDeployment',
    'src/common/cloudflare/workers/create.ts#createWorkersDeploymentRun',
    'src/common/cloudflare/workers/wrangler.ts#PreviewEntry',
    'src/common/cloudflare/workers/wrangler.ts#DeployEntry',
    'src/common/cloudflare/workers/wrangler.ts#decodeEntry'
  ],
  id: LAW_IDENTITY,
  law: {
    statement:
      "For every deploy, the id is wrangler's version id in production and its deployment id for a preview, and the Worker's name is the one wrangler reports, or the cloudflare-worker-name input when it reports none or an empty one; the record names that Worker, its account, environment, dashboard page and Preview. Without an id the deploy fails, saying to use wrangler-version 4.135.0 or newer; without a name, saying to set cloudflare-worker-name.",
    authority: `workers/README.md, Outputs: id is "Deployment ID of a preview, or version ID of a production deployment"; Troubleshooting: "wrangler <command> reported no deployment. Use wrangler-version 4.135.0 or newer" and "wrangler didn't report the Worker's name. Set cloudflare-worker-name"; src/common/cloudflare/workers/wrangler.ts: "an empty one is no entry". ${DECISION}`,
    limits: LIMITS
  },
  check: checkRecord(LAW_IDENTITY, {
    fields: ['product', 'id', 'name', 'environment', 'logUrl', 'cloudflare'],
    failures: ['no Worker name', 'no deployment reported']
  }),
  calibrations: [
    {
      name: "records the input's name over the one wrangler reports",
      law: LAW_IDENTITY,
      history: {constructed: 'a name both give'},
      corrupt: returning(() => ({name: 'input-site'}))
    },
    {
      name: 'fails without saying what to set',
      law: LAW_IDENTITY,
      history: {constructed: 'no name for the Worker'},
      corrupt: observing('result', {ok: false, crashed: false, message: ''})
    }
  ]
})

const nameProperty = {
  model,
  driver,
  check: checkName,
  owns: [
    'src/common/cloudflare/workers/create.ts#isPreviewName',
    'src/common/cloudflare/workers/create.ts#createWorkersDeployment'
  ],
  law: {
    statement:
      'For every branch, or branch input in its place, a preview hands wrangler that name unchanged when it is valid: at most 256 ASCII letters, digits and - _ / . + =, starting and ending with a letter or digit. Any other name fails before wrangler runs, naming it and saying to set the branch input. A production deploy runs wrangler deploy, once, whatever the branch.',
    authority: `docs/architecture.md, Workers deploy step: "Preview name valid? at most 256 of A-Z a-z 0-9 - _ / . + =", before wrangler runs; workers/README.md, Inputs, branch: "Name of the Preview to deploy to. Defaults to the branch from the GitHub context", and cloudflare-environment: "production runs wrangler deploy; preview runs wrangler preview"; Cloudflare API, Create Preview, name: at most 256, ^[a-zA-Z0-9]([a-zA-Z0-9\\-_/.+=]*[a-zA-Z0-9])?$. ${DECISION}`,
    limits: LIMITS
  }
}

const ASCII = Array.from({length: 128}, (_unused, code) =>
  String.fromCodePoint(code)
)

/**
 * Names where one ASCII character decides: each one refused inside a name or at
 * an end of it, each one allowed at both ends, and all those allowed inside.
 */
const ASCII_NAMES: ReadonlyArray<string> = [
  ...ASCII.flatMap(character =>
    [`a${character}a`, `${character}a`, `a${character}`].filter(
      text => !isValidName(text)
    )
  ),
  ...ASCII.filter(character => isValidName(character)).map(
    character => `${character}-${character}`
  ),
  `a${ASCII.filter(character => isValidName(`a${character}a`)).join('')}a`
]

// A generated name rarely has one fault, and one that is only this character.
oracleProperty({
  ...nameProperty,
  id: `${LAW_NAME}, each ASCII character`,
  histories: ASCII_NAMES.map((text): History => ({
    ...PREVIEW,
    branch: {padding: 0, text}
  }))
})

oracleProperty({
  ...common,
  ...nameProperty,
  id: LAW_NAME,
  calibrations: [
    {
      name: 'runs wrangler with a name Cloudflare refuses',
      law: LAW_NAME,
      history: {constructed: 'a name with a character Cloudflare refuses'},
      corrupt: observing('wrangler', [['preview', '--name=a@a']])
    },
    {
      name: 'runs wrangler preview in production',
      law: LAW_NAME,
      history: {constructed: 'the workers.dev host'},
      corrupt: observing('wrangler', [['preview', '--name=production']])
    },
    {
      name: 'cleans the name up',
      law: LAW_NAME,
      history: {constructed: 'a branch input in place of the branch'},
      corrupt: observing('wrangler', [['preview', '--name=a-z']])
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/cloudflare/workers/create.ts#createWorkersDeployment',
    'src/common/cloudflare/workers/create.ts#createWorkersDeploymentRun',
    'src/common/cloudflare/workers/create.ts#createWorkersDeploymentSummary'
  ],
  id: LAW_ONE_ANSWER,
  law: {
    statement:
      'For every deploy wrangler reports with its ids, a Worker name and, for a preview, a URL, the step succeeds, and the outputs id, url, environment, alias and wrangler and the job summary, written once, say what the returned deployment and wrangler output say.',
    authority: `workers/README.md, Outputs, and Features: "write a job summary"; Inputs, wrangler-comment-output: "The wrangler output and the job summary always have it". ${DECISION}`,
    limits: `${LIMITS} The summary's heading and its branch and commit rows, which Pages shares, are not checked.`
  },
  check: checkOneAnswer,
  calibrations: [
    {
      name: 'fails a deploy that wrangler reported',
      law: LAW_ONE_ANSWER,
      history: {constructed: 'no list of targets'},
      corrupt: observing('result', {ok: false, crashed: true, message: 'boom'})
    },
    {
      name: 'outputs another URL than the one it returns',
      law: LAW_ONE_ANSWER,
      history: {constructed: 'a Preview with its own URL'},
      corrupt: returning(({alias}) => ({url: alias}))
    },
    {
      name: 'builds the job summary but never writes it',
      law: LAW_ONE_ANSWER,
      history: {constructed: 'the workers.dev host'},
      corrupt: observing('summary writes', 0)
    },
    {
      name: 'leaves the job summary empty',
      law: LAW_ONE_ANSWER,
      history: {constructed: 'the workers.dev host'},
      corrupt: observing('summary', {})
    }
  ]
})

oracleProperty({
  ...common,
  owns: ['src/common/cloudflare/workers/create.ts#createWorkersDeployment'],
  id: LAW_LOG,
  law: {
    statement:
      "For every deploy that succeeds, the step log has all of wrangler's output, once and unchanged, and the runner is told to act on none of it.",
    authority: `README.md, Pull request comment: "the step log has all of it"; src/common/utils.ts, logVerbatim: "Logs another tool's output without the runner acting on it". ${DECISION}`,
    limits: `${LIMITS} That the marker's token is random is utils.test.ts's.`
  },
  check: checkLog,
  calibrations: [
    {
      name: "logs the first line of wrangler's output only",
      law: LAW_LOG,
      history: {constructed: 'output of several lines'},
      corrupt: observing('log', loggedVerbatim(''))
    },
    {
      name: 'logs the output for the runner to act on',
      law: LAW_LOG,
      history: {constructed: 'output of several lines'},
      corrupt: observationAs('log', value =>
        (value as ReadonlyArray<string>).slice(1, 2)
      )
    }
  ]
})
