/**
 * This oracle owns what the delete action says about each deployment: its row
 * in the job summary, and the log line that calls it deleted. It owns
 * `src/common/batch-delete.ts`, except the requests it sends, checked through the
 * whole delete step.
 *
 * ```ts
 * run // GitHub deletes the deployment and its comment → ✅, no reason
 * run // GitHub refuses the deployment only           → ❌ "Still on GitHub: the deployment: …"
 * run // GitHub refuses the comment only              → ✅ "Still on GitHub: the comment: …"
 * run // GitHub refuses the status only               → ✅, no reason: nothing is left
 * run // GitHub can't find the comment                → ✅ "The comment is already gone, or …"
 * run // GitHub answers 502                           → ❌, with its url and comment id
 * run // an old payload, and no account input         → ❌, with its url and comment id
 * ```
 *
 * One request asks GitHub for three things: set the status, delete the
 * deployment, delete its comment. GitHub does them in order, and one it refuses
 * doesn't stop the next. So which refusals make a ❌? Not the status: it only
 * prepares the deletion. A reader of the summary wants to know whether the
 * deployment is gone, and a re-run can only help when it isn't, because the
 * GitHub Deployment is how a re-run finds anything at all.
 *
 * GitHub's NOT_FOUND can mean gone, or hidden from the token. The step has just
 * listed the deployment with that token, so for a deployment it means gone. It
 * never read the comment, so for a comment the row says both.
 *
 * The laws, each in full in its `oracleProperty`:
 *
 * - Mark: ✅ exactly when GitHub's reply shows that the deployment is gone,
 *   whoever deleted it. No usable reply is a ❌, and so is a deletion never
 *   sent because GitHub answered an earlier one with a rate limit.
 * - Log: "GitHub Deployment Deleted" names the ✅ rows' deployments, once each.
 * - Reason: when GitHub replied, the Error column names what is left on it:
 *   the deployment, the comment or both. A comment GitHub can't find is reported
 *   as gone or not visible to the token. It is empty when there is neither.
 * - Details: every row has its deployment's environment, url and comment id,
 *   whatever fails.
 *
 * How the oracle knows. A history is a few deployments, and for each how
 * Cloudflare and GitHub answer. The model reads what is left off those answers
 * and never sees GitHub's reply; only the driver turns them into the `data` and
 * `errors` GitHub sends. The driver runs the real `run` and `DeleteLayer`
 * against a stand-in `fetch`, and reads the job summary's file and the log
 * after the step ends, whether it passes or fails.
 *
 * Limits. Real GitHub never runs, but the stand-in answers for a deployment as
 * GitHub did on 2026-12-29, to this repository's `GITHUB_TOKEN`: a refused field
 * is `null` in `data`, with an error whose `path` starts with it. The type is
 * `FORBIDDEN` without `deployments: write`, whether or not the token can read
 * deployments, and `NOT_FOUND` once the deployment is gone. Not recorded: the
 * replies to other tokens, in a private repository, and for a comment. Which
 * deployments are deleted, with which requests, and whether the step fails, is
 * the delete-selection oracles' (`__tests__/delete/selection*.oracle.ts`).
 */

import type {Observation} from '@tanstack/oracles'

import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'

import * as core from '@actions/core'
import {differs, oracleProperty, pass} from '@tanstack/oracles'
import * as Effect from 'effect/Effect'
import fc from 'fast-check'
import {vi} from 'vitest'

import {withFakeTimeouts} from '@/tests/helpers/fake-timeouts.js'

// The summary is the real one, written to a file; only the log is replaced.
vi.mock(import('@actions/core'), async importOriginal => {
  const original = await importOriginal()
  return {...original, info: vi.fn(), warning: vi.fn(), error: vi.fn()}
})

const LAW_MARK = 'mark'
const LAW_LOG = 'log'
const LAW_REASON = 'reason'
const LAW_DETAILS = 'details'

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------

/** How GitHub answers one deletion; `gone` is deleted before it was asked. */
type Deletion = 'deleted' | 'refused' | 'gone'

/** A deployment the deploy actions recorded, and what deleting it meets. */
type Deployment = {
  kind: 'pages' | 'pages-v1' | 'workers-preview' | 'workers-production'
  environment: string
  /** Whether its payload records a pull request comment. */
  hasComment: boolean
  /** A Workers production version is never asked of Cloudflare. */
  cloudflare: 'deleted' | 'refused' | 'no reply'
  /**
   * `runs`: GitHub answers each part below. `runs nothing`: it replies with
   * errors only, a rate limit. So do `invalid`, a request it rejects, and
   * `unplaced`, a NOT_FOUND that doesn't say of what. The rest is no usable
   * reply.
   */
  github:
    | 'runs'
    | 'runs nothing'
    | 'invalid'
    | 'unplaced'
    | 'http error'
    | 'no reply'
  statusSet: boolean
  deployment: Deletion
  comment: Deletion
  /** The type of GitHub's refusals; it sends some errors without one. */
  refusal: 'FORBIDDEN' | 'UNPROCESSABLE' | 'untyped'
}

type History = {
  /**
   * Whether `cloudflare-account-id` and `cloudflare-project-name` are set. A
   * `pages-v1` payload records neither, so without them it can't be deleted.
   */
  hasInputs: boolean
  deployments: ReadonlyArray<Deployment>
}

const DEPLOYMENT: Deployment = {
  kind: 'pages',
  environment: 'preview',
  hasComment: true,
  cloudflare: 'deleted',
  github: 'runs',
  statusSet: true,
  deployment: 'deleted',
  comment: 'deleted',
  refusal: 'FORBIDDEN'
}

const deletion = fc.constantFrom<Deletion>('deleted', 'refused', 'gone')

const deployment: fc.Arbitrary<Deployment> = fc.record({
  kind: fc.constantFrom<Deployment['kind']>(
    'pages',
    'pages-v1',
    'workers-preview',
    'workers-production'
  ),
  environment: fc.constantFrom('preview', 'production', 'a <b> & c'),
  hasComment: fc.boolean(),
  cloudflare: fc.oneof(
    {arbitrary: fc.constant('deleted' as const), weight: 6},
    {arbitrary: fc.constantFrom('refused' as const, 'no reply'), weight: 1}
  ),
  github: fc.oneof(
    {arbitrary: fc.constant('runs' as const), weight: 6},
    {
      arbitrary: fc.constantFrom(
        'runs nothing' as const,
        'invalid',
        'unplaced',
        'http error',
        'no reply'
      ),
      weight: 2
    }
  ),
  statusSet: fc.boolean(),
  deployment: deletion,
  comment: deletion,
  refusal: fc.constantFrom('FORBIDDEN' as const, 'UNPROCESSABLE', 'untyped')
})

const arbitrary: fc.Arbitrary<History> = fc.record({
  hasInputs: fc.oneof(
    {arbitrary: fc.constant(true), weight: 3},
    {arbitrary: fc.constant(false), weight: 1}
  ),
  deployments: fc.array(deployment, {minLength: 1, maxLength: 4})
})

// ---------------------------------------------------------------------------
// Model: what is left on GitHub, read off how it was asked
// ---------------------------------------------------------------------------

/** What is left on GitHub, or a comment GitHub can't find. */
type Reported = 'deployment' | 'comment' | 'comment not found'

type Row = {
  id: string
  gone: boolean
  /** `undefined` when GitHub gave no usable reply. */
  reported: ReadonlyArray<Reported> | undefined
  /** Whether GitHub, if asked, answers with a rate limit, which ends the asking. */
  limited: boolean
  environment: string
  url: string
  commentId: string
}

type Expected = ReadonlyArray<Row>

const idOf = (index: number) => `DE_${index}`
const urlOf = (index: number) => `https://d${index}.example.dev/?a=1&b=2`
const commentIdOf = (index: number) => `IC_${index}`

/**
 * What the row reports, by the README's order: Cloudflare first, which an old payload
 * can't be deleted from without the inputs it needs, and GitHub only once
 * the deployment is gone from there. GitHub leaves what it refuses, and
 * everything when it runs nothing.
 */
const reportedOf = (
  entry: Deployment,
  hasInputs: boolean
): ReadonlyArray<Reported> | undefined => {
  const asked =
    entry.kind === 'workers-production' ||
    (entry.cloudflare === 'deleted' && (entry.kind !== 'pages-v1' || hasInputs))
  if (!asked || entry.github === 'http error' || entry.github === 'no reply') {
    return undefined
  }
  if (entry.github !== 'runs') {
    return entry.hasComment ? ['deployment', 'comment'] : ['deployment']
  }
  const comment = {
    deleted: [],
    refused: ['comment' as const],
    gone: ['comment not found' as const]
  }
  return [
    ...(entry.deployment === 'refused' ? ['deployment' as const] : []),
    ...(entry.hasComment ? comment[entry.comment] : [])
  ]
}

const model = ({hasInputs, deployments}: History): Expected =>
  deployments.map((entry, index) => {
    const reported = reportedOf(entry, hasInputs)
    return {
      id: idOf(index),
      gone: reported !== undefined && !reported.includes('deployment'),
      reported,
      limited: entry.github === 'runs nothing',
      environment: entry.environment,
      url: urlOf(index),
      commentId: entry.hasComment ? commentIdOf(index) : ''
    }
  })

// ---------------------------------------------------------------------------
// States the laws depend on
// ---------------------------------------------------------------------------

/** Each state is one deployment, first in the history built to enter it. */
const STATES: Record<string, Partial<Deployment> & {hasInputs?: boolean}> = {
  'everything deleted': {},
  'only the deployment refused': {deployment: 'refused'},
  'only the status refused': {statusSet: false},
  'only the comment refused': {comment: 'refused'},
  'the deployment and its comment refused': {
    deployment: 'refused',
    comment: 'refused'
  },
  'everything refused': {
    statusSet: false,
    deployment: 'refused',
    comment: 'refused'
  },
  'the deployment refused, without a comment': {
    hasComment: false,
    deployment: 'refused'
  },
  'deleted by another run': {
    statusSet: false,
    deployment: 'gone',
    comment: 'gone'
  },
  'deleted by another run, its comment refused': {
    statusSet: false,
    deployment: 'gone',
    comment: 'refused'
  },
  'the comment gone, the deployment refused': {
    deployment: 'refused',
    comment: 'gone'
  },
  'only the comment gone': {comment: 'gone'},
  'the deployment gone, without a comment': {
    hasComment: false,
    statusSet: false,
    deployment: 'gone'
  },
  'a rate limit': {github: 'runs nothing'},
  'an invalid request': {github: 'invalid'},
  'not found, without saying what': {github: 'unplaced'},
  'an HTTP error from GitHub': {github: 'http error'},
  'no reply from GitHub': {github: 'no reply'},
  'refused on Cloudflare': {cloudflare: 'refused'},
  'no reply from Cloudflare': {cloudflare: 'no reply'},
  'a Workers production version': {
    kind: 'workers-production',
    cloudflare: 'refused'
  },
  'an old payload without the inputs it needs': {
    kind: 'pages-v1',
    hasInputs: false
  }
}

const reached = (history: History): ReadonlyArray<string> =>
  Object.entries(STATES)
    .filter(([, parts]) => {
      const {hasInputs, ...state} = {hasInputs: true, ...DEPLOYMENT, ...parts}
      const decides = [
        'hasComment',
        'cloudflare',
        'github',
        'statusSet',
        'deployment',
        'comment'
      ] as const
      return history.deployments.some(
        entry =>
          (entry.kind !== 'pages-v1' || history.hasInputs) === hasInputs &&
          (entry.kind === 'workers-production') ===
            (state.kind === 'workers-production') &&
          decides.every(part => entry[part] === state[part])
      )
    })
    .map(([state]) => state)

// ---------------------------------------------------------------------------
// Driver: the real step, with a stand-in GitHub and Cloudflare
// ---------------------------------------------------------------------------

/** `@actions/core` keeps the first path it sees, so every run writes here. */
const SUMMARY_PATH = path.join(
  mkdtempSync(path.join(tmpdir(), 'batch-delete-oracle-')),
  'summary.md'
)

const ENVIRONMENT = {
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_EVENT_PATH:
    '__generated__/payloads/api.github.com/workflow_dispatch/payload.json',
  GITHUB_HEAD_REF: '',
  GITHUB_REF_NAME: 'main',
  GITHUB_SHA: 'ffac537e6cbbf934b08745a378932722df287a53',
  GITHUB_REPOSITORY: 'owner/repo',
  GITHUB_API_URL: 'https://api.github.com',
  GITHUB_GRAPHQL_URL: 'https://api.github.com/graphql',
  GITHUB_STEP_SUMMARY: SUMMARY_PATH,
  'INPUT_CLOUDFLARE-API-TOKEN': 'cloudflare-token',
  'INPUT_GITHUB-TOKEN': 'github-token',
  'INPUT_CLOUDFLARE-ACCOUNT-ID': 'account',
  'INPUT_CLOUDFLARE-PROJECT-NAME': 'project',
  'INPUT_KEEP-LATEST': '0'
}

/** The JSON `null` GitHub and Cloudflare send, which the code must read. */
const WIRE_NULL = JSON.parse('null') as null

const json = (body: unknown, status = 200) =>
  Response.json(body, {status, headers: {'content-type': 'application/json'}})

const payloadOf = ({kind, hasComment}: Deployment, index: number) => {
  const id = `cf-${index}`
  const cloudflare = {
    pages: {id, accountId: 'account', projectName: 'project'},
    'workers-preview': {
      id,
      accountId: 'account',
      workerName: 'worker',
      environment: 'preview',
      previewId: 'preview'
    },
    'workers-production': {
      id,
      accountId: 'account',
      workerName: 'worker',
      environment: 'production'
    }
  }
  return {
    url: urlOf(index),
    ...(hasComment && {commentId: commentIdOf(index)}),
    ...(kind === 'pages-v1'
      ? {cloudflareId: id}
      : {cloudflare: cloudflare[kind]})
  }
}

const cloudflareAnswer = ({cloudflare}: Deployment): Response => {
  if (cloudflare === 'no reply') {
    throw new Error('Cloudflare did not reply')
  }
  return cloudflare === 'deleted'
    ? json({success: true, result: WIRE_NULL, errors: [], messages: []})
    : json(
        {
          success: false,
          errors: [{code: 10_000, message: 'Authentication error'}],
          messages: []
        },
        403
      )
}

/** GitHub's reply to the one request, for the mutations `query` asks for. */
const githubAnswer = (entry: Deployment, query: string): Response => {
  if (entry.github === 'no reply') {
    throw new Error('GitHub did not reply')
  }
  if (entry.github === 'http error') {
    return new Response('<html>', {status: 502})
  }
  if (entry.github === 'runs nothing') {
    return json({errors: [{type: 'RATE_LIMITED', message: 'rate limit'}]})
  }
  if (entry.github === 'unplaced') {
    return json({errors: [{type: 'NOT_FOUND', message: 'Not found'}]})
  }
  if (entry.github === 'invalid') {
    // A static validation error: its path starts with the operation.
    return json({
      errors: [
        {
          path: ['mutation Delete', 'deleteDeployment', 'noSuchField'],
          message: "Field 'noSuchField' doesn't exist"
        }
      ]
    })
  }
  // There is no setting the status of a deployment that is gone.
  const statusFailure = entry.deployment === 'gone' ? 'gone' : 'refused'
  const answers: ReadonlyArray<readonly [string, Deletion]> = [
    ['createDeploymentStatus', entry.statusSet ? 'deleted' : statusFailure],
    ['deleteDeployment', entry.deployment],
    ['deleteIssueComment', entry.comment]
  ]
  const asked = answers.filter(([field]) => query.includes(field))
  const errors = asked
    .filter(([, answer]) => answer !== 'deleted')
    .map(([field, answer]) => ({
      ...(answer === 'gone'
        ? {type: 'NOT_FOUND'}
        : entry.refusal !== 'untyped' && {type: entry.refusal}),
      path: [field],
      message: `${field}: ${answer}`
    }))
  return json({
    data: Object.fromEntries(
      asked.map(([field, answer]) => [
        field,
        answer === 'deleted' ? {clientMutationId: WIRE_NULL} : WIRE_NULL
      ])
    ),
    ...(errors.length > 0 && {errors})
  })
}

const respond = (
  history: History,
  input: string | URL | Request,
  init: RequestInit | undefined,
  /** The deployments GitHub is asked to delete, in order. */
  asked: Array<string>
): Response => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.pathname === '/repos/owner/repo/deployments') {
    return json(
      history.deployments.map((entry, index) => ({
        node_id: idOf(index),
        environment: entry.environment,
        payload: payloadOf(entry, index)
      }))
    )
  }
  if (url.hostname === 'api.cloudflare.com') {
    const index = Number(/cf-(\d+)/.exec(url.pathname)?.[1])
    return cloudflareAnswer(history.deployments[index]!)
  }
  const {query, variables} = JSON.parse(init?.body as string) as {
    query: string
    variables: {deployment: {id: string}}
  }
  asked.push(variables.deployment.id)
  const index = history.deployments.findIndex(
    (_entry, at) => idOf(at) === variables.deployment.id
  )
  return githubAnswer(history.deployments[index]!, query)
}

/** The text a browser shows for a cell. */
const shown = (html = '') =>
  html
    .replaceAll(/<[^>]*>/g, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&')

type ShownRow = {
  id: string
  mark: string
  environment: string
  url: string
  commentId: string
  error: string
}

const summaryRows = (html: string): ReadonlyArray<ShownRow> =>
  [...html.matchAll(/<tr>(.*?)<\/tr>/gs)]
    .map(([, row]) => row!.split('<td>').slice(1))
    // The header row has no `<td>`.
    .filter(cells => cells.length > 0)
    .map(cells => {
      const [id, mark, environment, url, commentId, error] = cells
      return {
        id: shown(id),
        mark: shown(mark),
        environment: shown(environment),
        url: shown(url),
        commentId: shown(commentId),
        error: shown(error)
      }
    })

const LOGGED = 'delete - GitHub Deployment Deleted: '

const driver = async (
  history: History,
  observe: (checkpoint: string, value: unknown) => void
) => {
  writeFileSync(SUMMARY_PATH, '')
  const saved = Object.fromEntries(
    Object.keys(ENVIRONMENT).map(key => [key, process.env[key]])
  )
  const realFetch = globalThis.fetch
  Object.assign(process.env, ENVIRONMENT, {
    // The runner passes an input that isn't set as an empty one.
    ...(!history.hasInputs && {
      'INPUT_CLOUDFLARE-ACCOUNT-ID': '',
      'INPUT_CLOUDFLARE-PROJECT-NAME': ''
    })
  })
  const asked: Array<string> = []
  globalThis.fetch = (input, init) =>
    // A throw in `respond` rejects, as a failed fetch does.
    Promise.resolve().then(() => respond(history, input, init, asked))
  vi.mocked(core.info).mockClear()
  try {
    const {run, DeleteLayer} = await import('@/delete/main.js')
    // Whether the step fails is another oracle's: only what it wrote counts.
    // GitHub's deletions wait a second each: on faked time, not the wall's.
    await withFakeTimeouts(() =>
      Effect.runPromiseExit(run.pipe(Effect.provide(DeleteLayer)))
    )
  } catch (error) {
    // Production that throws while it loads writes no rows.
    observe('load', String(error))
  } finally {
    globalThis.fetch = realFetch
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
  observe('asked', asked)
  observe('rows', summaryRows(readFileSync(SUMMARY_PATH, 'utf8')))
  observe(
    'logged',
    vi
      .mocked(core.info)
      .mock.calls.map(([line]) => line)
      .filter(line => line.startsWith(LOGGED))
      .map(line => line.slice(LOGGED.length))
      // Deletions run at the same time, so their lines come in any order.
      .toSorted()
  )
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

type Trace = ReadonlyArray<Observation>

const rowsIn = (trace: Trace) =>
  (trace.find(({checkpoint}) => checkpoint === 'rows')?.value ??
    []) as ReadonlyArray<ShownRow>

/** The README's wording for what a row reports. */
const WORDING: ReadonlyArray<readonly [string, ReadonlyArray<Reported>]> = [
  [
    'Still on GitHub: the deployment and its comment: ',
    ['deployment', 'comment']
  ],
  ['Still on GitHub: the deployment: ', ['deployment']],
  ['Still on GitHub: the comment: ', ['comment']],
  [
    "Still on GitHub: the deployment. The comment is already gone, or github-token can't see it: ",
    ['deployment', 'comment not found']
  ],
  [
    "The comment is already gone, or github-token can't see it: ",
    ['comment not found']
  ]
]

/** What an Error cell reports; any other text is reported as it is. */
const named = (error: string): unknown =>
  error === ''
    ? []
    : (WORDING.find(([text]) => error.startsWith(text))?.[1] ?? error)

/**
 * What each row owes once a rate limit has stopped the run. Which deletions
 * GitHub was asked for by then depends on their order, which is not promised,
 * so it is read from the trace. Without a limit every deletion is owed.
 */
const owed = (trace: Trace, expected: Expected): Expected => {
  const asked = trace.find(({checkpoint}) => checkpoint === 'asked')
    ?.value as ReadonlyArray<string>
  const stopped = expected.some(
    ({id, limited}) => limited && asked.includes(id)
  )
  return expected.map(row =>
    stopped && !asked.includes(row.id)
      ? {...row, gone: false, reported: undefined}
      : row
  )
}

const checkMark = (_history: History, trace: Trace, expected: Expected) =>
  differs(
    'rows',
    LAW_MARK,
    rowsIn(trace).map(({id, mark}) => [id, mark]),
    owed(trace, expected).map(({id, gone}) => [id, gone ? '✅' : '❌'])
  ) ?? pass

const checkLog = (_history: History, trace: Trace, expected: Expected) =>
  differs(
    'logged',
    LAW_LOG,
    trace.find(({checkpoint}) => checkpoint === 'logged')?.value,
    owed(trace, expected)
      .filter(({gone}) => gone)
      .map(({id}) => id)
  ) ?? pass

const checkReason = (_history: History, trace: Trace, expected: Expected) => {
  const replied = owed(trace, expected).filter(
    ({reported}) => reported !== undefined
  )
  return (
    differs(
      'rows',
      LAW_REASON,
      replied.map(({id}) => [
        id,
        named(rowsIn(trace).find(row => row.id === id)?.error ?? 'no row')
      ]),
      replied.map(({id, reported}) => [id, reported])
    ) ?? pass
  )
}

const checkDetails = (_history: History, trace: Trace, expected: Expected) =>
  differs(
    'rows',
    LAW_DETAILS,
    rowsIn(trace).map(({id, environment, url, commentId}) => ({
      id,
      environment,
      url,
      commentId
    })),
    expected.map(({id, environment, url, commentId}) => ({
      id,
      environment,
      url,
      commentId
    }))
  ) ?? pass

// ---------------------------------------------------------------------------
// The laws
// ---------------------------------------------------------------------------

const DECISION =
  "Decision by Andy Kenward (GitHub andykenward), 2026-12-29: the four laws as stated; a comment left alone keeps the row ✅, as decided on 2026-12-18. Later that day: a comment GitHub can't find is reported as gone or not visible to the token."

const LIMITS =
  "Real GitHub never runs. Its replies for a deployment were recorded on 2026-12-29 with this repository's GITHUB_TOKEN: FORBIDDEN without deployments: write, NOT_FOUND once it is gone. Not recorded: its replies to other tokens, in a private repository, and for a comment. A payload that can't be read never gets a row here: the step skips it. Which deployments are deleted and whether the step fails are selection.oracle.ts's."

const common = {
  histories: {
    arbitrary,
    states: Object.keys(STATES),
    runs: 100,
    fixedSeeds: [1, 20_261_229],
    bases: 2,
    constructed: Object.entries(STATES).map(([state, parts]) => ({
      name: state,
      enters: [state],
      // What decides the state is fixed; the rest, and the others, vary.
      build: ({deployments: [first, ...others]}: History): History => {
        const {hasInputs = true, ...decides} = parts
        return {
          hasInputs,
          deployments: [
            {
              ...DEPLOYMENT,
              kind:
                first!.kind === 'workers-production' ? 'pages' : first!.kind,
              environment: first!.environment,
              refusal: first!.refusal,
              ...decides
            },
            ...others
          ]
        }
      }
    }))
  },
  model,
  reached,
  driver,
  owns: [
    'src/common/batch-delete.ts#batchDelete',
    'src/common/batch-delete.ts#batchDeleteRow',
    'src/common/batch-delete.ts#batchDeleteOutcome',
    'src/common/github/deployment/payload.ts#payloadDetails'
  ]
}

/** A calibration that changes the first row. */
const firstRow =
  (change: Partial<ShownRow>) =>
  (trace: Trace): Trace =>
    trace.map(observation =>
      observation.checkpoint === 'rows'
        ? {
            ...observation,
            value: rowsIn(trace).map((row, index) =>
              index === 0 ? {...row, ...change} : row
            )
          }
        : observation
    )

oracleProperty({
  ...common,
  id: LAW_MARK,
  law: {
    statement:
      "For every deployment the delete action deletes, its row is ✅ exactly when GitHub's reply shows that the GitHub Deployment is gone, whether this run or something else deleted it. Otherwise it is ❌: when GitHub refuses the deletion or runs nothing, when it gives no usable reply, and when GitHub was never asked, because Cloudflare failed first or couldn't be asked, or because GitHub had answered another deletion with a rate limit.",
    authority: `delete/README.md, What it deletes: "Delete it on Cloudflare (already gone counts as deleted)", "Any row failed?" → "Step fails"; Troubleshooting: "Still on GitHub: the deployment". ${DECISION} Decision by Andy Kenward (GitHub andykenward), 2026-12-31: a rate limit stops the run, and what was not tried is a ❌.`,
    limits: LIMITS
  },
  check: checkMark,
  calibrations: [
    {
      name: 'calls a deployment GitHub refused to delete a success',
      law: LAW_MARK,
      history: {constructed: 'only the deployment refused'},
      corrupt: firstRow({mark: '✅'})
    },
    {
      name: 'fails a deployment another run deleted',
      law: LAW_MARK,
      history: {constructed: 'deleted by another run'},
      corrupt: firstRow({mark: '❌'})
    }
  ]
})

oracleProperty({
  ...common,
  id: LAW_LOG,
  law: {
    statement:
      'For every deployment the delete action deletes, the log says "GitHub Deployment Deleted" with its id, once, when its row is ✅, and never when it is ❌.',
    authority: DECISION,
    limits: LIMITS
  },
  check: checkLog,
  calibrations: [
    {
      name: 'logs a deployment that is still there as deleted',
      law: LAW_LOG,
      history: {constructed: 'only the deployment refused'},
      corrupt: trace =>
        trace.map(observation =>
          observation.checkpoint === 'logged'
            ? {
                ...observation,
                value: [idOf(0), ...(observation.value as Array<string>)]
              }
            : observation
        )
    }
  ]
})

oracleProperty({
  ...common,
  id: LAW_REASON,
  law: {
    statement:
      'For every row whose request GitHub replied to, the Error column names what is still on GitHub, "the deployment", "the comment" or "the deployment and its comment", and says that a comment GitHub can\'t find is already gone or not visible to the token. It is empty when there is neither. A comment the payload never recorded is not named.',
    authority: `delete/README.md, Troubleshooting: "Still on GitHub: …". ${DECISION}`,
    limits: `${LIMITS} GitHub's own errors, after the names, are batch-delete.test.ts's. A row without a usable reply says why in words of its own.`
  },
  check: checkReason,
  calibrations: [
    {
      name: 'names the deployment when only its comment is left',
      law: LAW_REASON,
      history: {constructed: 'only the comment refused'},
      corrupt: firstRow({
        error: 'Still on GitHub: the deployment and its comment: []'
      })
    },
    {
      name: "says nothing of a comment GitHub can't find",
      law: LAW_REASON,
      history: {constructed: 'only the comment gone'},
      corrupt: firstRow({error: ''})
    },
    {
      name: "calls a comment GitHub can't find still there",
      law: LAW_REASON,
      history: {constructed: 'only the comment gone'},
      corrupt: firstRow({error: 'Still on GitHub: the comment: []'})
    }
  ]
})

oracleProperty({
  ...common,
  id: LAW_DETAILS,
  law: {
    statement:
      "For every deployment the delete action deletes, its row has the deployment's environment, the url its payload records and its comment id, empty when it has none, whatever Cloudflare or GitHub answers, and also when an old payload can't be deleted for want of the account and project inputs.",
    authority: `selection-failure.oracle.ts, failed deletion: "writes a job summary row for each deletion: its id, ✅ or ❌, its environment and url". ${DECISION}`,
    limits: LIMITS
  },
  check: checkDetails,
  calibrations: [
    {
      name: 'loses the url when GitHub gives no reply',
      law: LAW_DETAILS,
      history: {constructed: 'an HTTP error from GitHub'},
      corrupt: firstRow({url: '', commentId: ''})
    },
    {
      name: 'loses the url of an old payload without its inputs',
      law: LAW_DETAILS,
      history: {constructed: 'an old payload without the inputs it needs'},
      corrupt: firstRow({url: '', commentId: ''})
    }
  ]
})
