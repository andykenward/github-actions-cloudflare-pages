/**
 * This oracle owns how a Pages deploy waits for Cloudflare: which reply ends
 * the poll, which failures it retries and how long it waits before the next
 * request, and when it gives up. It is checked on the requests
 * `statusCloudflareDeployment` sends and what it returns or fails with, and
 * owns that function, the two lookups in `get.ts`, and the failure
 * classification in `fetch-result.ts`.
 *
 * ```ts
 * statusCloudflareDeployment({accountId, projectName, branch, deploymentId}) // → {deployment, status} on the first stage that ends it
 * statusCloudflareDeployment({accountId, projectName, branch})               // → the newest deployment of the commit on `branch`
 * // a 503, a 429, a network failure, no reply in 30 s                       // → polls again
 * // a 404 with code 8000009, when polling by id                             // → polls again
 * // a 401, another 404, a 200 with success: false                           // → fails at once, with that failure's message
 * // PollCountMax requests, or PollTimeout, used up                          // → "timed out after 10m … Last error: …"
 * ```
 *
 * When Cloudflare finishes a deploy but one status request gets no answer,
 * does the step fail? It must not: a deploy that fails after the upload has
 * no pull request comment and no GitHub Deployment, so the delete action can
 * never find it again. A request has 30 seconds; after that it is a failure
 * like a 503, and the next poll follows.
 *
 * Three parts decide every run. The reply: each request's answer is either
 * pending (a stage still running, or the deployment not listed yet), a
 * passing failure, a stage that ends the poll, or a failure that ends it.
 * The wait: the next request starts the poll interval after the last reply,
 * or later when a 429 says `Retry-After`. The ceilings: at most
 * `PollCountMax` requests and `PollTimeout` of time, whichever runs out first.
 *
 * The laws: for every sequence of replies, the poll ends on the first
 * deployment whose stage failed, was canceled or was skipped, or whose
 * `deploy` stage succeeded, and returns it (README: it "polls the deployment
 * Wrangler just created every second, for up to 10 minutes, until it's
 * live", and a "failed, canceled or skipped build" fails the step). It
 * retries a 429, a 5xx, a network failure or a request with no reply within
 * 30 seconds, and fails at once with the failure's own message on anything
 * else: another 4xx, or a 200 that says `success: false`, isn't JSON, or
 * has no result. Polling by id, it also retries a 404 with code 8000009
 * ("The deployment ID you have specified does not exist"): Cloudflare
 * answers that at times for a deployment created a moment before, and the
 * next request finds it. The same code with another status, and a listing
 * that answers it, still fail at once. It makes at most `PollCountMax`
 * requests in at most `PollTimeout`, and then fails with "timed out after
 * …", naming the last error when the last finished request failed. A
 * request starts the wait after the previous reply: the interval, or what a
 * 429's `Retry-After` asks when that is longer, and no later. So the time
 * ceiling ends the poll between requests only when the next one was due at
 * or after it: a `Retry-After: 7` read as a date (1 July 2001) would sleep
 * past the window and fail a deploy that a request 7 s later finds live.
 * Without a deployment id it takes the newest listed
 * deployment with the run's commit and branch. A `PollCountMax` below 1 or
 * a `PollTimeout` of 0 fails as a defect before any request. Every finished
 * request writes one line to the debug log: its deployment's latest stage as
 * JSON when the reply carries one, or its message when it fails with a
 * Cloudflare error.
 *
 * The model reads each history's replies and classifies them, and gives
 * each request's duration and the wait after it. The check walks
 * what production did: every request before the last must have had a reply
 * that keeps polling, the last one's reply (or a ceiling) must explain how
 * the poll ended, and every gap between requests must be the wait. Time is a `TestClock` the driver moves from one scheduled event to
 * the next, so a 10-minute window costs no real time. The stub stands in for
 * `fetch` under the real generated Cloudflare client.
 *
 * Limits: replies are the shapes Cloudflare documents, not recorded ones,
 * except the 8000009 body, which is Cloudflare's own. `Retry-After` on a
 * Pages 429 is taken from Cloudflare's API rate-limit docs (whole seconds,
 * on a 429 only), not seen live. A wrong deployment id also answers 8000009,
 * so it fails only when a ceiling runs out. Cloudflare's own spelling of the
 * branch in `deployment_trigger.metadata.branch` is taken to be the
 * `--branch` value.
 */
import type {Exit as ExitType} from 'effect/Exit'

import assert from 'node:assert/strict'
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {STATUS_CODES} from 'node:http'
import {tmpdir} from 'node:os'
import path from 'node:path'

import {debug} from '@actions/core'
import {differs, oracleProperty, pass} from '@tanstack/oracles'
import * as Cause from 'effect/Cause'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Layer from 'effect/Layer'
import {TestClock} from 'effect/testing'
import fc from 'fast-check'
import {vi} from 'vitest'

import {
  PollCountMax,
  PollInterval,
  PollTimeout,
  statusCloudflareDeployment
} from '@/common/cloudflare/deployment/status.js'
import {CommonLayer} from '@/common/layer.js'

// `debug` writes `::debug::` lines to stdout, which the test runner reads.
vi.mock(import('@actions/core'), async importOriginal => ({
  ...(await importOriginal()),
  debug: vi.fn(),
  info: vi.fn(),
  warning: vi.fn()
}))

// --- Histories ---------------------------------------------------------------

const STAGE_NAMES = [
  'queued',
  'initialize',
  'clone_repo',
  'build',
  'deploy'
] as const
const STAGE_STATUSES = [
  'idle',
  'active',
  'success',
  'failure',
  'canceled',
  'skipped'
] as const
type StageName = (typeof STAGE_NAMES)[number]
type StageStatus = (typeof STAGE_STATUSES)[number]

/** How long a reply takes. `silent` never comes. */
const DELAYS = {
  none: 0,
  short: 137,
  long: 29_871,
  over: 31_000,
  silent: Number.POSITIVE_INFINITY
} as const
type Delay = keyof typeof DELAYS

/** A request gets 30 seconds. Decision by Andy Kenward (andykenward). */
const REQUEST_TIMEOUT_MS = 30_000

/**
 * What a request is answered with. `stage` is a deployment (by id) or a
 * listing (without one); `envelope` is Cloudflare's JSON with `errors` and
 * the given status (200 with `success: false`); `html` an edge page;
 * `rate-limited` a 429 envelope that may carry `Retry-After`, as an `html`
 * 429 may; `not-envelope` JSON that is no envelope, with the given status;
 * `missing` Cloudflare's "deployment does not exist" envelope (code 8000009)
 * with the given status.
 */
type Kind =
  | 'stage'
  | 'envelope'
  | 'html'
  | 'not-json'
  | 'no-result'
  | 'network'
  | 'rate-limited'
  | 'not-envelope'
  | 'missing'
type RetryAfter = 'none' | 'seconds' | 'date' | 'garbage'

type Listed = {
  thisCommit: boolean
  thisBranch: boolean
  name: StageName
  status: StageStatus
}
type Reply = {
  kind: Kind
  delay: Delay
  status: number
  name: StageName
  stageStatus: StageStatus
  retryAfter: RetryAfter
  retrySeconds: number
  listed: Array<Listed>
}
/**
 * One poll: the target (by id, or by listing) and its bounds, then the reply
 * each request gets; requests past the last reply get the last one again.
 */
type History = {
  mode: 'id' | 'list'
  intervalMs: number
  timeoutMs: number
  countMax: number
  replies: Array<Reply>
}

const ENVELOPE_STATUSES = [
  200, 400, 401, 403, 404, 408, 409, 425, 429, 500, 502, 503, 504, 520, 522
] as const
/** What an `html` reply drawn with status 200 sends instead: no page is a 200. */
const HTML_STATUS_FOR_200 = 400
const INTERVALS = [0, 1000, 2500] as const
// Not a multiple of the intervals and delays, so a ceiling rarely ties
// with a request.
const TIMEOUTS = [4321, 10_007, 61_003, 600_000] as const
const RETRY_SECONDS = [1, 7, 45, 700] as const

const listedArbitrary = fc.record({
  thisCommit: fc.boolean(),
  thisBranch: fc.boolean(),
  name: fc.constantFrom(...STAGE_NAMES),
  status: fc.constantFrom(...STAGE_STATUSES)
})

const replyArbitrary = fc.record({
  kind: fc.oneof(
    {arbitrary: fc.constant<Kind>('stage'), weight: 6},
    {arbitrary: fc.constant<Kind>('envelope'), weight: 2},
    {arbitrary: fc.constant<Kind>('html'), weight: 1},
    {arbitrary: fc.constant<Kind>('not-json'), weight: 1},
    {arbitrary: fc.constant<Kind>('no-result'), weight: 1},
    {arbitrary: fc.constant<Kind>('network'), weight: 1},
    {arbitrary: fc.constant<Kind>('rate-limited'), weight: 2},
    {arbitrary: fc.constant<Kind>('not-envelope'), weight: 1},
    {arbitrary: fc.constant<Kind>('missing'), weight: 2}
  ),
  delay: fc.oneof(
    {arbitrary: fc.constant<Delay>('none'), weight: 5},
    {arbitrary: fc.constant<Delay>('short'), weight: 3},
    {arbitrary: fc.constant<Delay>('long'), weight: 1},
    {arbitrary: fc.constant<Delay>('over'), weight: 1},
    {arbitrary: fc.constant<Delay>('silent'), weight: 1}
  ),
  // 404 weighted up: it is the status where a missing deployment differs
  // from any other envelope.
  status: fc.oneof(
    {arbitrary: fc.constant(404), weight: 1},
    {arbitrary: fc.constantFrom(...ENVELOPE_STATUSES), weight: 3}
  ),
  name: fc.constantFrom(...STAGE_NAMES),
  stageStatus: fc.constantFrom(...STAGE_STATUSES),
  retryAfter: fc.constantFrom<RetryAfter>('none', 'seconds', 'date', 'garbage'),
  retrySeconds: fc.constantFrom(...RETRY_SECONDS),
  listed: fc.array(listedArbitrary, {maxLength: 3})
})

const arbitrary: fc.Arbitrary<History> = fc.record({
  mode: fc.constantFrom<'id' | 'list'>('id', 'list'),
  intervalMs: fc.constantFrom(...INTERVALS),
  timeoutMs: fc.oneof(
    {arbitrary: fc.constantFrom(...TIMEOUTS), weight: 15},
    {arbitrary: fc.constant(0), weight: 1}
  ),
  countMax: fc.oneof(
    {arbitrary: fc.integer({min: 1, max: 12}), weight: 15},
    {arbitrary: fc.constantFrom(0, -1), weight: 1}
  ),
  replies: fc.array(replyArbitrary, {minLength: 1, maxLength: 8})
})

// --- Model -------------------------------------------------------------------

const SHA = 'ffac537e6cbbf934b08745a378932722df287a53'
/** The `--branch` value, which is not the context branch `main`. */
const BRANCH = 'feature/oracle'
const DEPLOYMENT_ID = 'oracle-deployment'
const TIMEOUT_TEXT = (timeoutMs: number) =>
  `Status Of Deployment: timed out after ${Duration.format(Duration.millis(timeoutMs))} waiting for the deploy stage to complete.`

type Verdict =
  | {kind: 'pending'}
  | {kind: 'transient'; text: string}
  | {kind: 'ended'; id: string; status: StageStatus}
  | {kind: 'own'; text: string}

const replyAt = (history: History, index: number) => {
  const at = Math.min(index, history.replies.length - 1)
  return {at, reply: history.replies[at]!}
}

/** README: a failed, canceled or skipped stage ends it, as does `deploy` live. */
const ends = (name: StageName, status: StageStatus) =>
  status === 'failure' ||
  status === 'canceled' ||
  status === 'skipped' ||
  (name === 'deploy' && status === 'success')

/** The `isTransientError` comment: a rate limit, a 5xx, no response. */
const transientStatus = (status: number) => status === 429 || status >= 500

const listedId = (at: number, index: number) => `L${at}-${index}`

/** What the deployment's reply means; law 5 picks the listed one. */
const stageVerdict = (history: History, at: number, reply: Reply): Verdict => {
  if (history.mode === 'id') {
    return ends(reply.name, reply.stageStatus)
      ? {kind: 'ended', id: DEPLOYMENT_ID, status: reply.stageStatus}
      : {kind: 'pending'}
  }
  const index = reply.listed.findIndex(
    listed => listed.thisCommit && listed.thisBranch
  )
  const listed = reply.listed[index]
  return listed !== undefined && ends(listed.name, listed.status)
    ? {kind: 'ended', id: listedId(at, index), status: listed.status}
    : {kind: 'pending'}
}

/** The start of every message about an HTTP reply: the URL it came from. */
const failedText = (history: History) =>
  `A request to the Cloudflare API (https://api.cloudflare.com${history.mode === 'id' ? ID_PATH : LIST_PATH}) failed`

const statusText = (status: number) =>
  `${status} ${STATUS_CODES[status] ?? ''}`.trimEnd()

const failureCode = (status: number, text: string): Verdict =>
  transientStatus(status) ? {kind: 'transient', text} : {kind: 'own', text}

/** Cloudflare's code and message for a deployment id it doesn't know. */
const MISSING_CODE = 8_000_009
const MISSING_MESSAGE =
  'The deployment ID you have specified does not exist. Update the deployment ID and try again. '

/**
 * Decision by Andy Kenward: polling by id, a 404 saying the deployment
 * doesn't exist is retried, since a new deployment may not be readable yet.
 */
const missingVerdict = (history: History, reply: Reply, text: string) =>
  history.mode === 'id' && reply.status === 404
    ? {kind: 'transient' as const, text}
    : failureCode(reply.status, text)

/** Law 2: which failures poll again. Each text appears in the message. */
const failureVerdict = (
  history: History,
  at: number,
  reply: Reply
): Verdict => {
  const failed = failedText(history)
  switch (reply.kind) {
    case 'envelope': {
      return failureCode(
        reply.status,
        `${failed}. oracle error ${at} [code: ${7000 + at}]`
      )
    }
    case 'rate-limited': {
      return {
        kind: 'transient',
        text: `${failed}. oracle error ${at} [code: ${7000 + at}]`
      }
    }
    case 'html': {
      const status = htmlStatus(reply)
      return failureCode(status, `${failed}: ${statusText(status)}`)
    }
    case 'not-envelope': {
      return failureCode(reply.status, `${failed}: ${statusText(reply.status)}`)
    }
    case 'missing': {
      return missingVerdict(
        history,
        reply,
        `${failed}. ${MISSING_MESSAGE} [code: ${MISSING_CODE}]`
      )
    }
    case 'not-json': {
      return {kind: 'own', text: `${failed}: 200 OK`}
    }
    case 'no-result': {
      return {kind: 'own', text: `${failed}: response missing 'result'`}
    }
    default: {
      return {kind: 'transient', text: `oracle network failure ${at}`}
    }
  }
}

const htmlStatus = (reply: Reply) =>
  reply.status === 200 ? HTML_STATUS_FOR_200 : reply.status

/** A 429, which sends `retryAfter` when it has one: an envelope or a page. */
const asksToWait = (reply: Reply) =>
  reply.kind === 'rate-limited' ||
  (reply.kind === 'html' && htmlStatus(reply) === 429)

/** A request with no reply in 30 s is a passing failure (law 2). */
const verdictOf = (history: History, index: number): Verdict => {
  const {at, reply} = replyAt(history, index)
  if (DELAYS[reply.delay] >= REQUEST_TIMEOUT_MS) {
    return {
      kind: 'transient',
      text: 'Status Of Deployment: no reply from Cloudflare within 30s'
    }
  }
  return reply.kind === 'stage'
    ? stageVerdict(history, at, reply)
    : failureVerdict(history, at, reply)
}

const durationOf = (history: History, index: number) =>
  Math.min(DELAYS[replyAt(history, index).reply.delay], REQUEST_TIMEOUT_MS)

/**
 * Law 4: the wait after request `index` replied at `end`. An HTTP
 * date has whole seconds, so it can ask for less than `retrySeconds`.
 */
const waitOf = (history: History, index: number, end: number) => {
  const {reply} = replyAt(history, index)
  if (!asksToWait(reply) || DELAYS[reply.delay] >= REQUEST_TIMEOUT_MS) {
    return history.intervalMs
  }
  const asked = {
    none: 0,
    garbage: 0,
    seconds: reply.retrySeconds * 1000,
    date: Math.floor((end + reply.retrySeconds * 1000) / 1000) * 1000 - end
  }[reply.retryAfter]
  return Math.max(history.intervalMs, asked)
}

/** The poll with the shortest waits: what decides which states a history reaches. */
const nominal = (history: History) => {
  let time = 0
  let lastCompleted: Verdict | undefined
  for (let index = 0; index < history.countMax; index++) {
    if (time >= history.timeoutMs) {
      return {end: 'window' as const, requests: index, lastCompleted}
    }
    const replied = time + durationOf(history, index)
    if (replied > history.timeoutMs) {
      return {end: 'mid-request' as const, requests: index + 1, lastCompleted}
    }
    const verdict = verdictOf(history, index)
    lastCompleted = verdict
    if (verdict.kind === 'ended' || verdict.kind === 'own') {
      return {end: verdict.kind, requests: index + 1, lastCompleted}
    }
    time = replied + waitOf(history, index, replied)
  }
  return {end: 'count' as const, requests: history.countMax, lastCompleted}
}

type Expected = {reach: Array<string>}

/** A reply that comes within the 30 s a request has. */
const answered = (reply: Reply) =>
  reply.delay !== 'silent' && reply.delay !== 'over'
const missingWith = (reply: Reply, status: 'a 404' | 'another') =>
  reply.kind === 'missing' &&
  answered(reply) &&
  (reply.status === 404) === (status === 'a 404')

/** A ceiling no production caller sets: law 3 says it fails before any request. */
const bypassed = (history: History) =>
  history.countMax < 1 || history.timeoutMs <= 0

const model = (history: History): Expected => {
  if (bypassed(history)) {
    return {reach: ['a ceiling out of range']}
  }
  const run = nominal(history)
  const verdicts = Array.from({length: run.requests}, (_item, index) =>
    verdictOf(history, index)
  )
  const replies = verdicts.map((_item, index) => replyAt(history, index).reply)
  const reach = [
    run.end === 'ended' && 'ends on a stage',
    run.end === 'ended' &&
      verdicts.at(-1)?.kind === 'ended' &&
      (verdicts.at(-1) as {status: string}).status === 'success' &&
      'ends on deploy success',
    run.end === 'own' && 'fails at once',
    run.end === 'count' && 'the count runs out',
    run.end === 'window' && 'the time runs out between requests',
    run.end === 'mid-request' && 'the time runs out during a request',
    (run.end === 'count' ||
      run.end === 'window' ||
      run.end === 'mid-request') &&
      (run.lastCompleted?.kind === 'transient'
        ? 'gives up after a failure'
        : 'gives up while pending'),
    verdicts.slice(0, -1).some(verdict => verdict.kind === 'transient') &&
      'a failure retried',
    replies.slice(0, -1).some(reply => reply.delay === 'silent') &&
      'a request with no reply retried',
    replies.slice(0, -1).some(reply => reply.delay === 'over') &&
      'a reply after 30 s retried',
    replies.some(reply => reply.delay === 'long') && 'a reply just under 30 s',
    replies.some(
      reply =>
        asksToWait(reply) &&
        reply.delay !== 'silent' &&
        reply.delay !== 'over' &&
        reply.retryAfter === 'seconds' &&
        reply.retrySeconds * 1000 > history.intervalMs
    ) && 'Retry-After longer than the interval',
    replies.some(
      reply =>
        asksToWait(reply) &&
        reply.retryAfter === 'date' &&
        reply.delay !== 'silent' &&
        reply.delay !== 'over'
    ) && 'Retry-After as a date',
    replies.some(
      reply =>
        reply.kind === 'html' &&
        htmlStatus(reply) === 429 &&
        reply.retryAfter === 'seconds' &&
        reply.delay !== 'silent' &&
        reply.delay !== 'over'
    ) && 'a 429 page with Retry-After',
    replies.some(
      reply =>
        reply.kind === 'not-envelope' &&
        reply.status === 200 &&
        reply.delay !== 'silent' &&
        reply.delay !== 'over'
    ) && 'a 200 whose JSON is no envelope',
    replies.some(
      reply =>
        reply.kind === 'not-envelope' &&
        reply.status >= 400 &&
        reply.status < 500 &&
        reply.delay !== 'silent' &&
        reply.delay !== 'over'
    ) && 'a 4xx whose JSON is no envelope',
    replies.some(
      reply =>
        reply.kind === 'envelope' && reply.status === 200 && answered(reply)
    ) && 'a 200 that says success: false',
    history.mode === 'list' &&
      replies.some(reply =>
        reply.listed.some(listed => listed.thisCommit && !listed.thisBranch)
      ) &&
      'the commit listed on another branch',
    history.mode === 'id' &&
      replies.slice(0, -1).some(reply => missingWith(reply, 'a 404')) &&
      'a missing deployment retried',
    replies.some(reply => missingWith(reply, 'another')) &&
      'code 8000009 without a 404',
    history.mode === 'list' &&
      replies.some(reply => missingWith(reply, 'a 404')) &&
      'a listing answers 8000009',
    history.mode === 'list' &&
      verdicts.slice(0, -1).some(verdict => verdict.kind === 'pending') &&
      replies.some(
        reply =>
          !reply.listed.some(listed => listed.thisCommit && listed.thisBranch)
      ) &&
      'not listed yet'
  ].filter((state): state is string => typeof state === 'string')
  return {reach}
}

// --- Driver ------------------------------------------------------------------

const EVENT_DIRECTORY = mkdtempSync(path.join(tmpdir(), 'status-oracle-'))
const EVENT_PATH = path.join(EVENT_DIRECTORY, 'event.json')
writeFileSync(
  EVENT_PATH,
  readFileSync(
    path.join(
      import.meta.dirname,
      '../../../../__generated__/payloads/api.github.com/push/payload.json'
    ),
    'utf8'
  )
)
// `vitest.setup.ts` stubs its own env before each test, so each run sets
// the context it needs.
const stubEnvironment = () =>
  Object.assign(process.env, {
    GITHUB_EVENT_NAME: 'push',
    GITHUB_EVENT_PATH: EVENT_PATH,
    GITHUB_REF_NAME: 'main',
    GITHUB_HEAD_REF: '',
    GITHUB_SHA: SHA,
    GITHUB_REPOSITORY: 'oracle/status',
    GITHUB_API_URL: 'https://api.github.com',
    GITHUB_GRAPHQL_URL: 'https://api.github.com/graphql',
    'INPUT_CLOUDFLARE-API-TOKEN': 'cloudflare-token',
    'INPUT_GITHUB-TOKEN': 'github-token'
  })

const ACCOUNT = 'oracle-account'
const PROJECT = 'oracle-project'
const LIST_PATH = `/client/v4/accounts/${ACCOUNT}/pages/projects/${PROJECT}/deployments`
const ID_PATH = `${LIST_PATH}/${DEPLOYMENT_ID}`

/* oxlint-disable unicorn/no-null -- Cloudflare's bodies carry nulls. */
/** A stage's times, which the stub never sets. */
const STAGE_TIMES = {started_on: null, ended_on: null}

const deploymentBody = ({
  id,
  name,
  status,
  commit,
  branch
}: {
  id: string
  name: StageName
  status: StageStatus
  commit: string
  branch: string
}) => ({
  id,
  short_id: id.slice(0, 8),
  project_id: 'oracle-project-id',
  project_name: PROJECT,
  environment: 'preview',
  url: `https://${id}.${PROJECT}.pages.dev`,
  created_on: '2026-12-18T00:00:00Z',
  modified_on: '2026-12-18T00:00:00Z',
  aliases: null,
  latest_stage: {name, status, ...STAGE_TIMES},
  stages: [],
  deployment_trigger: {
    type: 'ad_hoc',
    metadata: {branch, commit_hash: commit, commit_message: 'oracle'}
  },
  build_config: {},
  source: null,
  env_vars: null,
  is_skipped: false,
  production_branch: 'main'
})

const failureBody = (at: number) => ({
  success: false,
  errors: [{code: 7000 + at, message: `oracle error ${at}`}],
  messages: [],
  result: null
})

const NO_RESULT_BODY = {success: true, errors: [], messages: [], result: null}

/** Cloudflare's body for a deployment id it doesn't know, as it sends it. */
const MISSING_BODY = {
  result: null,
  success: false,
  errors: [{code: MISSING_CODE, message: MISSING_MESSAGE}],
  messages: []
}
/* oxlint-enable unicorn/no-null */

const json = (body: unknown, status: number, headers = {}) =>
  Response.json(body, {status, headers})

/** The header a `rate-limited` reply sends, at the virtual time `now`. */
const retryAfterHeader = (reply: Reply, now: number) => {
  switch (reply.retryAfter) {
    case 'seconds': {
      return {'retry-after': String(reply.retrySeconds)}
    }
    case 'date': {
      return {
        'retry-after': new Date(now + reply.retrySeconds * 1000).toUTCString()
      }
    }
    case 'garbage': {
      return {'retry-after': 'soon'}
    }
    default: {
      return {}
    }
  }
}

/** Cloudflare's answer to request `index`, sent at `now`. */
const responseFor = (history: History, index: number, now: number) => {
  const {at, reply} = replyAt(history, index)
  switch (reply.kind) {
    case 'stage': {
      const result =
        history.mode === 'id'
          ? deploymentBody({
              id: DEPLOYMENT_ID,
              name: reply.name,
              status: reply.stageStatus,
              commit: SHA,
              branch: BRANCH
            })
          : reply.listed.map((listed, position) =>
              deploymentBody({
                id: listedId(at, position),
                name: listed.name,
                status: listed.status,
                commit: listed.thisCommit ? SHA : 'f'.repeat(40),
                branch: listed.thisBranch ? BRANCH : 'main'
              })
            )
      return json({success: true, errors: [], messages: [], result}, 200)
    }
    case 'envelope': {
      return json(failureBody(at), reply.status)
    }
    case 'rate-limited': {
      return json(failureBody(at), 429, retryAfterHeader(reply, now))
    }
    case 'html': {
      return new Response('<html>oracle</html>', {
        status: htmlStatus(reply),
        headers: {
          'content-type': 'text/html',
          ...(asksToWait(reply) ? retryAfterHeader(reply, now) : {})
        }
      })
    }
    case 'not-envelope': {
      return json({oracle: at}, reply.status)
    }
    case 'missing': {
      return json(MISSING_BODY, reply.status)
    }
    case 'not-json': {
      return new Response('oracle', {
        status: 200,
        headers: {'content-type': 'application/json'}
      })
    }
    case 'no-result': {
      return json(NO_RESULT_BODY, 200)
    }
    default: {
      return assert.fail(`no response for ${reply.kind}`)
    }
  }
}

type Sent = {start: number; end: number | undefined; path: string}
type Outcome =
  | {ok: true; id: string; status: string}
  | {ok: false; tag: string; message: string}
  | {ok: false; tag: 'defect'; message: string}

/** Settles promise callbacks and the fibers they wake. */
const settle = async () => {
  for (let index = 0; index < 20; index++) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

const STEP_COUNT_MAX = 400

/** Every debug line the poll wrote, stage and failure lines alike. */
const pollLogged = () => vi.mocked(debug).mock.calls.map(([message]) => message)

const outcomeOf = (exit: ExitType<unknown, unknown>): Outcome => {
  if (Exit.isSuccess(exit)) {
    const result = exit.value as
      | {deployment?: {id?: unknown}; status?: unknown}
      | undefined
    return {
      ok: true,
      id: String(result?.deployment?.id),
      status: String(result?.status)
    }
  }
  const failure = Cause.findErrorOption(exit.cause)
  if (failure._tag === 'Some') {
    const error = failure.value as {_tag?: string; message?: string}
    return {ok: false, tag: String(error._tag), message: String(error.message)}
  }
  return {ok: false, tag: 'defect', message: Cause.pretty(exit.cause)}
}

const driver = async (
  history: History,
  observe: (checkpoint: string, value: unknown) => void
) => {
  stubEnvironment()
  vi.mocked(debug).mockClear()
  const requests: Array<Sent> = []
  const due: Array<{at: number; deliver: () => void}> = []
  let clock: TestClock.TestClock | undefined
  const now = () => clock?.currentTimeMillisUnsafe() ?? 0

  const fetchStub = (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const index = requests.length
    const request: Sent = {start: now(), end: undefined, path: url.pathname}
    requests.push(request)
    const {at, reply} = replyAt(history, index)
    return new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        request.end ??= now()
        reject(
          new Error('oracle request aborted', {cause: init.signal?.reason})
        )
      })
      const delay = DELAYS[reply.delay]
      if (Number.isFinite(delay)) {
        due.push({
          at: request.start + delay,
          deliver: () => {
            if (request.end !== undefined) {
              return
            }
            request.end = now()
            if (reply.kind === 'network') {
              reject(new TypeError(`oracle network failure ${at}`))
            } else {
              resolve(responseFor(history, index, request.end))
            }
          }
        })
      }
    })
  }

  const layer = Layer.mergeAll(
    CommonLayer,
    Layer.succeed(PollInterval, Duration.millis(history.intervalMs)),
    Layer.succeed(PollTimeout, Duration.millis(history.timeoutMs)),
    Layer.succeed(PollCountMax, history.countMax)
  )
  const target = {
    accountId: ACCOUNT,
    projectName: PROJECT,
    branch: BRANCH,
    ...(history.mode === 'id' ? {deploymentId: DEPLOYMENT_ID} : {})
  }
  const program = Effect.gen(function* () {
    clock = yield* TestClock.testClockWith(Effect.succeed)
    return yield* statusCloudflareDeployment(target)
  }).pipe(
    Effect.provideService(FetchHttpClient.Fetch, fetchStub),
    Effect.provide(layer),
    Effect.provide(TestClock.layer())
  )

  let exit: ExitType<unknown, unknown> | undefined
  const finished = Effect.runPromiseExit(program).then(result => {
    exit = result
  })
  let finish = 0
  for (let step = 0; step < STEP_COUNT_MAX && exit === undefined; step++) {
    await settle()
    if (exit !== undefined || clock === undefined) {
      continue
    }
    const time = now()
    const ready = due.filter(item => item.at <= time)
    if (ready.length > 0) {
      for (const item of ready) {
        due.splice(due.indexOf(item), 1)
        item.deliver()
      }
      continue
    }
    const next = Math.min(
      ...due.map(item => item.at),
      ...clock.stateUnsafe().sleeps.map(([deadline]) => deadline)
    )
    if (!Number.isFinite(next)) {
      break
    }
    finish = next
    await Effect.runPromise(clock.setTime(next))
  }
  await settle()
  if (exit === undefined) {
    observe('outcome', {
      ok: false,
      tag: 'stalled',
      message: `stalled at ${now()}`
    })
    observe('requests', requests)
    observe('finish', now())
    return
  }
  await finished
  observe(
    'requests',
    requests.map(request => ({...request}))
  )
  observe('outcome', outcomeOf(exit))
  observe('finish', Math.max(finish, now()))
  observe('debug', pollLogged())
}

// --- Check -------------------------------------------------------------------

const LAW_ENDS = 'which reply ends the poll'
const LAW_RETRIED = 'which failures are retried'
const LAW_CEILINGS = 'the ceilings'
const LAW_WAIT = 'the wait between polls'
const LAW_TARGET = 'which deployment it polls'
const LAW_LOGGED = 'every finished request is logged'

type Trace = ReadonlyArray<{checkpoint: string; value: unknown}>
const value = (trace: Trace, checkpoint: string) =>
  trace.find(observation => observation.checkpoint === checkpoint)?.value

const read = (trace: Trace) => ({
  requests: value(trace, 'requests') as Array<Sent>,
  outcome: value(trace, 'outcome') as Outcome,
  finish: value(trace, 'finish') as number
})

/** The verdicts of the requests production made, and whether the last was cut. */
const walk = (history: History, trace: Trace) => {
  const {requests, outcome, finish} = read(trace)
  const verdicts = requests.map((_item, index) => verdictOf(history, index))
  const last = requests.at(-1)
  const lastIndex = requests.length - 1
  const cut =
    last !== undefined &&
    (last.end === undefined ||
      last.start + durationOf(history, lastIndex) > last.end)
  return {requests, outcome, finish, verdicts, last, lastIndex, cut}
}

/** Law 1: every reply before the last kept polling; a stage that ends it is returned. */
const checkEnds = (history: History, trace: Trace) => {
  if (bypassed(history)) {
    return
  }
  const {requests, outcome, verdicts, lastIndex, cut} = walk(history, trace)
  const early = verdicts
    .slice(0, -1)
    .findIndex(verdict => verdict.kind === 'ended')
  const lastVerdict = verdicts.at(-1)
  const expected =
    !cut && lastVerdict?.kind === 'ended'
      ? {ok: true, id: lastVerdict.id, status: lastVerdict.status}
      : undefined
  return (
    differs(
      'requests',
      LAW_ENDS,
      early,
      -1,
      `polled again after request ${early} ended the poll`
    ) ??
    differs(
      'outcome',
      LAW_ENDS,
      outcome.ok || outcome.tag === 'defect' || outcome.tag === 'stalled'
        ? outcome
        : undefined,
      expected,
      `request ${lastIndex} of ${requests.length}`
    )
  )
}

/** Law 2: no failure ended it early; the last one's own message ends it. */
const checkRetried = (history: History, trace: Trace) => {
  if (bypassed(history)) {
    return
  }
  const {requests, outcome, verdicts, lastIndex, cut} = walk(history, trace)
  const early = verdicts
    .slice(0, -1)
    .findIndex(verdict => verdict.kind === 'own')
  const durations = requests.map((request, index) =>
    request.end === undefined || index === lastIndex
      ? undefined
      : request.end - request.start
  )
  const expectedDurations = requests.map((_item, index) =>
    index === lastIndex ? undefined : durationOf(history, index)
  )
  const lastVerdict = verdicts.at(-1)
  const own =
    !cut && lastVerdict?.kind === 'own'
      ? {fails: true, timedOut: false, names: lastVerdict.text}
      : undefined
  const observedOwn =
    !outcome.ok && !outcome.message.startsWith(TIMEOUT_TEXT(history.timeoutMs))
      ? {
          fails: true,
          timedOut: false,
          names:
            own !== undefined && outcome.message.includes(own.names)
              ? own.names
              : outcome.message
        }
      : undefined
  return (
    differs(
      'requests',
      LAW_RETRIED,
      early,
      -1,
      `polled again after request ${early} failed for good`
    ) ??
    differs(
      'requests',
      LAW_RETRIED,
      durations,
      expectedDurations,
      'how long each request was given'
    ) ??
    differs(
      'outcome',
      LAW_RETRIED,
      observedOwn,
      outcome.ok || outcome.tag === 'defect' || outcome.tag === 'stalled'
        ? undefined
        : own,
      `the failure of request ${lastIndex}`
    )
  )
}

/** What the text after the timeout message names, as `expected` puts it. */
const lastErrorNamed = (
  suffix: string,
  expected: {names: string} | undefined
) => {
  if (suffix === '') {
    return 'nothing'
  }
  return expected !== undefined && suffix === ` Last error: ${expected.names}`
    ? expected.names
    : suffix
}

/** Law 3: the count and the time, and the message when either runs out. */
const checkCeilings = (history: History, trace: Trace) => {
  if (bypassed(history)) {
    const {requests, outcome} = read(trace)
    return differs(
      'outcome',
      LAW_CEILINGS,
      {
        requests: requests.length,
        defect: !outcome.ok && outcome.tag === 'defect'
      },
      {requests: 0, defect: true},
      `PollCountMax ${history.countMax}, PollTimeout ${history.timeoutMs} ms`
    )
  }
  const {requests, outcome, finish, verdicts, cut} = walk(history, trace)
  const lastVerdict = verdicts.at(-1)
  const stopped =
    cut ||
    lastVerdict === undefined ||
    lastVerdict.kind === 'pending' ||
    lastVerdict.kind === 'transient'
  const completed = cut ? verdicts.slice(0, -1) : verdicts
  const lastCompleted = completed.at(-1)
  const prefix = TIMEOUT_TEXT(history.timeoutMs)
  const expected = stopped
    ? {
        timedOut: true,
        names:
          lastCompleted?.kind === 'transient' ? lastCompleted.text : 'nothing'
      }
    : undefined
  const observed =
    !outcome.ok && outcome.message.startsWith(prefix)
      ? {
          timedOut: true,
          names: lastErrorNamed(outcome.message.slice(prefix.length), expected)
        }
      : undefined
  const ranOut =
    requests.length === history.countMax || finish === history.timeoutMs
  return (
    differs(
      'requests',
      LAW_CEILINGS,
      requests.length <= history.countMax,
      true,
      `${requests.length} requests, PollCountMax ${history.countMax}`
    ) ??
    differs(
      'finish',
      LAW_CEILINGS,
      finish <= history.timeoutMs,
      true,
      `ended at ${finish} ms, PollTimeout ${history.timeoutMs} ms`
    ) ??
    differs(
      'outcome',
      LAW_CEILINGS,
      observed,
      expected,
      'the message when a ceiling ends the poll'
    ) ??
    differs(
      'finish',
      LAW_CEILINGS,
      !stopped || ranOut,
      true,
      `gave up at ${finish} ms after ${requests.length} requests with neither ceiling reached`
    )
  )
}

/**
 * The stage line for request `index`: the latest stage of the deployment its
 * reply carries, as the stub sent it, or none when no deployment is listed.
 */
const stageLine = (history: History, index: number) => {
  const {reply} = replyAt(history, index)
  const listed =
    history.mode === 'id'
      ? {name: reply.name, status: reply.stageStatus}
      : reply.listed.find(item => item.thisCommit && item.thisBranch)
  return listed === undefined
    ? undefined
    : `Status Of Deployment: ${JSON.stringify({name: listed.name, status: listed.status, ...STAGE_TIMES})}`
}

/**
 * Law 6: each finished request writes one debug line, its stage or its
 * failure, in request order.
 */
const checkLogged = (history: History, trace: Trace) => {
  if (bypassed(history)) {
    return
  }
  const {verdicts, cut} = walk(history, trace)
  const lines = (value(trace, 'debug') ?? []) as Array<string>
  const expected = (cut ? verdicts.slice(0, -1) : verdicts)
    .map((verdict, index) =>
      verdict.kind === 'transient' || verdict.kind === 'own'
        ? verdict.text
        : stageLine(history, index)
    )
    .filter(line => line !== undefined)
  return differs(
    'debug',
    LAW_LOGGED,
    lines.map((line, index) =>
      expected[index] !== undefined &&
      line.startsWith('Status Of Deployment: ') &&
      line.includes(expected[index])
        ? expected[index]
        : line
    ),
    expected,
    'the debug lines of the poll'
  )
}

/**
 * Law 4: each request starts the wait after the previous reply, and the time
 * ceiling ends the poll between requests only once the next one is due.
 */
const checkWait = (history: History, trace: Trace) => {
  if (bypassed(history)) {
    return
  }
  const {requests, verdicts, last, lastIndex, cut} = walk(history, trace)
  const previous = requests.slice(0, -1)
  const gaps = previous.map((request, index) =>
    request.end === undefined
      ? undefined
      : requests[index + 1]!.start - request.end
  )
  const waits = previous.map((request, index) =>
    request.end === undefined ? undefined : waitOf(history, index, request.end)
  )
  const lastVerdict = verdicts.at(-1)
  const due =
    last?.end !== undefined &&
    !cut &&
    requests.length < history.countMax &&
    (lastVerdict?.kind === 'pending' || lastVerdict?.kind === 'transient')
      ? last.end + waitOf(history, lastIndex, last.end)
      : undefined
  return (
    differs(
      'requests',
      LAW_WAIT,
      gaps,
      waits,
      'the wait before each request'
    ) ??
    differs(
      'finish',
      LAW_WAIT,
      due === undefined || due >= history.timeoutMs,
      true,
      `gave up at PollTimeout ${history.timeoutMs} ms with request ${requests.length} due at ${due} ms`
    )
  )
}

/** Law 5: every request asks for the target, by id or by listing. */
const checkTarget = (history: History, trace: Trace) => {
  if (bypassed(history)) {
    return
  }
  const {requests} = read(trace)
  const expected = history.mode === 'id' ? ID_PATH : LIST_PATH
  return differs(
    'requests',
    LAW_TARGET,
    requests.map(request => request.path),
    requests.map(() => expected),
    'the deployment each request asks for'
  )
}

// --- Properties --------------------------------------------------------------

const reply = (overrides: Partial<Reply>): Reply => ({
  kind: 'stage',
  delay: 'none',
  status: 200,
  name: 'deploy',
  stageStatus: 'success',
  retryAfter: 'none',
  retrySeconds: 1,
  listed: [],
  ...overrides
})
const pending = reply({name: 'build', stageStatus: 'active'})
const live = reply({})
const base = (overrides: Partial<History>): History => ({
  mode: 'id',
  intervalMs: 1000,
  timeoutMs: 61_003,
  countMax: 12,
  replies: [live],
  ...overrides
})

const constructed = [
  {
    name: 'PollCountMax 0',
    states: ['a ceiling out of range'],
    build: (): History => base({countMax: 0, replies: [live]})
  },
  {
    name: 'PollTimeout 0',
    states: ['a ceiling out of range'],
    build: (): History => base({timeoutMs: 0, replies: [live]})
  },
  {
    name: 'a 429 page asks for 7 seconds',
    states: ['a 429 page with Retry-After', 'a failure retried'],
    build: (): History =>
      base({
        replies: [
          reply({
            kind: 'html',
            status: 429,
            retryAfter: 'seconds',
            retrySeconds: 7
          }),
          live
        ]
      })
  },
  {
    name: 'a 200 answers with JSON that is no envelope',
    states: ['a 200 whose JSON is no envelope', 'fails at once'],
    build: (): History =>
      base({replies: [pending, reply({kind: 'not-envelope', status: 200})]})
  },
  {
    name: 'a 404 answers with JSON that is no envelope',
    states: ['a 4xx whose JSON is no envelope', 'fails at once'],
    build: (): History =>
      base({replies: [reply({kind: 'not-envelope', status: 404})]})
  },
  {
    name: 'a deploy stage succeeds after two pending polls',
    states: ['ends on a stage', 'ends on deploy success'],
    build: (): History => base({replies: [pending, pending, live]})
  },
  {
    name: 'a build fails',
    states: ['ends on a stage'],
    build: (): History =>
      base({replies: [pending, reply({name: 'build', stageStatus: 'failure'})]})
  },
  {
    name: 'a 200 that says success: false ends the poll',
    states: ['a 200 that says success: false', 'fails at once'],
    build: (): History =>
      base({replies: [pending, reply({kind: 'envelope', status: 200})]})
  },
  {
    name: 'a 403 ends the poll',
    states: ['fails at once'],
    build: (): History =>
      base({replies: [pending, reply({kind: 'envelope', status: 403})]})
  },
  {
    name: 'a 503 is retried',
    states: ['a failure retried', 'ends on deploy success'],
    build: (): History =>
      base({replies: [reply({kind: 'html', status: 503}), live]})
  },
  {
    name: 'a request with no reply is retried',
    states: ['a request with no reply retried', 'ends on deploy success'],
    build: (): History => base({replies: [reply({delay: 'silent'}), live]})
  },
  {
    name: 'a reply after 31 s is retried',
    states: ['a reply after 30 s retried'],
    build: (): History => base({replies: [reply({delay: 'over'}), live]})
  },
  {
    name: 'a reply just under 30 s is used',
    states: ['a reply just under 30 s', 'ends on deploy success'],
    build: (): History => base({replies: [reply({delay: 'long'})]})
  },
  {
    name: 'the count runs out while pending',
    states: ['the count runs out', 'gives up while pending'],
    build: (): History => base({countMax: 3, replies: [pending]})
  },
  {
    name: 'the count runs out after 503s',
    states: ['the count runs out', 'gives up after a failure'],
    build: (): History =>
      base({countMax: 3, replies: [reply({kind: 'envelope', status: 503})]})
  },
  {
    name: 'the time runs out between requests',
    states: ['the time runs out between requests', 'gives up while pending'],
    build: (): History => base({timeoutMs: 4321, replies: [pending]})
  },
  {
    name: 'the time runs out during a silent request',
    states: ['the time runs out during a request', 'gives up after a failure'],
    build: (): History =>
      base({
        timeoutMs: 61_003,
        replies: [reply({kind: 'network'}), reply({delay: 'silent'})]
      })
  },
  {
    name: 'a 429 asks for 7 seconds',
    states: ['Retry-After longer than the interval', 'a failure retried'],
    build: (): History =>
      base({
        replies: [
          reply({kind: 'rate-limited', retryAfter: 'seconds', retrySeconds: 7}),
          live
        ]
      })
  },
  {
    name: 'a 429 asks for a date',
    states: ['Retry-After as a date'],
    build: (): History =>
      base({
        replies: [
          reply({
            kind: 'rate-limited',
            delay: 'short',
            retryAfter: 'date',
            retrySeconds: 7
          }),
          live
        ]
      })
  },
  {
    name: 'a 429 asks to wait past the window',
    states: [
      'Retry-After longer than the interval',
      'gives up after a failure'
    ],
    build: (): History =>
      base({
        timeoutMs: 10_007,
        replies: [
          reply({
            kind: 'rate-limited',
            retryAfter: 'seconds',
            retrySeconds: 45
          }),
          live
        ]
      })
  },
  {
    name: 'the new deployment is missing at first',
    states: [
      'a missing deployment retried',
      'a failure retried',
      'ends on deploy success'
    ],
    build: (): History =>
      base({replies: [reply({kind: 'missing', status: 404}), pending, live]})
  },
  {
    name: 'the deployment is never found',
    states: [
      'a missing deployment retried',
      'the count runs out',
      'gives up after a failure'
    ],
    build: (): History =>
      base({countMax: 3, replies: [reply({kind: 'missing', status: 404})]})
  },
  {
    name: 'code 8000009 with a 400 ends the poll',
    states: ['code 8000009 without a 404', 'fails at once'],
    build: (): History =>
      base({replies: [pending, reply({kind: 'missing', status: 400})]})
  },
  {
    name: 'a listing answers 8000009',
    states: ['a listing answers 8000009', 'fails at once'],
    build: (): History =>
      base({mode: 'list', replies: [reply({kind: 'missing', status: 404})]})
  },
  {
    name: 'a preview job lists the commit on main first',
    states: ['the commit listed on another branch', 'ends on deploy success'],
    build: (): History =>
      base({
        mode: 'list',
        replies: [
          reply({
            listed: [
              {
                thisCommit: true,
                thisBranch: false,
                name: 'deploy',
                status: 'success'
              },
              {
                thisCommit: true,
                thisBranch: true,
                name: 'build',
                status: 'active'
              }
            ]
          }),
          reply({
            listed: [
              {
                thisCommit: true,
                thisBranch: false,
                name: 'deploy',
                status: 'success'
              },
              {
                thisCommit: true,
                thisBranch: true,
                name: 'deploy',
                status: 'success'
              }
            ]
          })
        ]
      })
  },
  {
    name: 'the deployment is listed on the third poll',
    states: ['not listed yet', 'ends on deploy success'],
    build: (): History =>
      base({
        mode: 'list',
        replies: [
          reply({listed: []}),
          reply({
            listed: [
              {
                thisCommit: false,
                thisBranch: true,
                name: 'deploy',
                status: 'success'
              }
            ]
          }),
          reply({
            listed: [
              {
                thisCommit: true,
                thisBranch: true,
                name: 'deploy',
                status: 'success'
              }
            ]
          })
        ]
      })
  }
]

const histories = {
  arbitrary,
  runs: 60,
  fixedSeeds: [20_261_218],
  states: [...new Set(constructed.flatMap(item => item.states))],
  constructed: constructed.map(({name, states, build}) => ({
    name,
    enters: states,
    build
  }))
}

const reached = (_history: History, _trace: unknown, expected: Expected) =>
  expected.reach

const AUTHORITY_POLL =
  'README.md, How it works: it "polls the deployment Wrangler just created every second, for up to 10 minutes, until it\'s live. A build still running after 10 minutes fails the step. So does a failed, canceled or skipped build"; the comment in pollOnce: only the deploy stage succeeding completes it.'
const DECISIONS =
  'Decision by Andy Kenward (GitHub andykenward), 2026-12-18: a request with no reply within 30 seconds is a passing failure; Retry-After is honoured; when a ceiling ends the poll, the timeout message names the last error; PollCountMax is the number of requests; without an id, the deployment must match the commit and the --branch value; a PollCountMax below 1 or a PollTimeout of 0 is a defect, checked by a law; every Cloudflare failure stays in the debug log, checked by a law.'
const LIMITS =
  "Replies are the shapes Cloudflare documents, not recorded ones, except the 8000009 body, which is Cloudflare's own. Retry-After on a Pages 429 is taken from Cloudflare's API rate-limit docs, not seen live. A wrong deployment id also answers 8000009, so it fails only when a ceiling runs out. Retry-After is checked on 429s only."

const common = {
  histories,
  model,
  reached,
  driver,
  timeout: 120_000
}

const lastStage = (status: string) => (trace: Trace) =>
  trace.map(observation =>
    observation.checkpoint === 'outcome'
      ? {...observation, value: {ok: true, id: DEPLOYMENT_ID, status}}
      : observation
  )

oracleProperty({
  ...common,
  owns: [
    'src/common/cloudflare/deployment/status.ts#statusCloudflareDeployment',
    'src/common/cloudflare/deployment/get.ts#findCloudflareLatestDeployment',
    'src/common/cloudflare/deployment/get.ts#getCloudflareDeployment',
    'src/common/cloudflare/api/fetch-result.ts#unwrap',
    'src/common/cloudflare/api/fetch-result.ts#operationFailure',
    'src/common/cloudflare/api/fetch-result.ts#errorReason',
    'src/common/cloudflare/deployment/status.ts#pollOnce',
    'src/common/cloudflare/deployment/status.ts#isTransientError',
    'src/common/cloudflare/deployment/status.ts#isRetryable',
    'src/common/cloudflare/deployment/status.ts#retryAfterMillis',
    'src/common/cloudflare/deployment/status.ts#requestTimedOut',
    'src/common/cloudflare/deployment/status.ts#pollOnceResult'
  ],
  id: 'pages-polling/ends',
  law: {
    statement:
      'For every sequence of Cloudflare replies, the poll ends on the first deployment whose stage failed, was canceled or was skipped, or whose deploy stage succeeded, and returns that deployment and its status; any other stage keeps it polling, and it never throws on a valid reply.',
    authority: AUTHORITY_POLL,
    limits: LIMITS
  },
  check: (history, trace) => checkEnds(history, trace) ?? pass,
  calibrations: [
    {
      name: 'reports a failed build as live',
      law: LAW_ENDS,
      history: {constructed: 'a build fails'},
      corrupt: lastStage('success')
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/cloudflare/deployment/status.ts#statusCloudflareDeployment',
    'src/common/cloudflare/deployment/get.ts#findCloudflareLatestDeployment',
    'src/common/cloudflare/deployment/get.ts#getCloudflareDeployment',
    'src/common/cloudflare/api/fetch-result.ts#unwrap',
    'src/common/cloudflare/api/fetch-result.ts#operationFailure',
    'src/common/cloudflare/api/fetch-result.ts#errorReason',
    'src/common/cloudflare/deployment/status.ts#pollOnce',
    'src/common/cloudflare/deployment/status.ts#isTransientError',
    'src/common/cloudflare/deployment/status.ts#isRetryable',
    'src/common/cloudflare/deployment/status.ts#retryAfterMillis',
    'src/common/cloudflare/deployment/status.ts#requestTimedOut',
    'src/common/cloudflare/deployment/status.ts#pollOnceResult'
  ],
  id: 'pages-polling/retried',
  law: {
    statement:
      "For every failed request, the poll tries again on a 429, a 5xx, a network failure or a request with no reply within 30 seconds, and ends at once with that failure's own message on any other failure: another 4xx, or a 200 that says success: false, is not JSON, or has no result. Polling by deployment id, a 404 with code 8000009 is retried too, within PollCountMax and PollTimeout.",
    authority: `The isTransientError comment in src/common/cloudflare/deployment/status.ts: "no response at all, a rate limit, or a 5xx … Any other answer … is not retried". ${DECISIONS} Decision by Andy Kenward (GitHub andykenward), 2026-12-18: polling by deployment id, a 404 with code 8000009 is retried within PollCountMax and PollTimeout, because Cloudflare answers it at times for a deployment created a moment before.`,
    limits: LIMITS
  },
  check: (history, trace) => checkRetried(history, trace) ?? pass,
  calibrations: [
    {
      name: 'fails a deployment not readable yet at once',
      law: LAW_RETRIED,
      history: {constructed: 'the new deployment is missing at first'},
      corrupt: trace =>
        trace.map(observation => {
          if (observation.checkpoint === 'requests') {
            return {
              ...observation,
              value: (observation.value as Array<Sent>).slice(0, 1)
            }
          }
          return observation.checkpoint === 'outcome'
            ? {
                ...observation,
                value: {
                  ok: false,
                  tag: 'CloudflareApiError',
                  message: `${failedText(base({}))}. ${MISSING_MESSAGE} [code: ${MISSING_CODE}]`
                }
              }
            : observation
        })
    },
    {
      name: 'fails a 403 as a timeout',
      law: LAW_RETRIED,
      history: {constructed: 'a 403 ends the poll'},
      corrupt: trace =>
        trace.map(observation =>
          observation.checkpoint === 'outcome'
            ? {
                ...observation,
                value: {ok: false, tag: 'X', message: TIMEOUT_TEXT(61_003)}
              }
            : observation
        )
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/cloudflare/deployment/status.ts#statusCloudflareDeployment',
    'src/common/cloudflare/deployment/get.ts#findCloudflareLatestDeployment',
    'src/common/cloudflare/deployment/get.ts#getCloudflareDeployment',
    'src/common/cloudflare/api/fetch-result.ts#unwrap',
    'src/common/cloudflare/api/fetch-result.ts#operationFailure',
    'src/common/cloudflare/api/fetch-result.ts#errorReason',
    'src/common/cloudflare/deployment/status.ts#pollOnce',
    'src/common/cloudflare/deployment/status.ts#isTransientError',
    'src/common/cloudflare/deployment/status.ts#isRetryable',
    'src/common/cloudflare/deployment/status.ts#retryAfterMillis',
    'src/common/cloudflare/deployment/status.ts#requestTimedOut',
    'src/common/cloudflare/deployment/status.ts#pollOnceResult'
  ],
  id: 'pages-polling/ceilings',
  law: {
    statement:
      'For every sequence of replies, the poll makes at most PollCountMax requests and runs at most PollTimeout; when either runs out it fails with "timed out after <PollTimeout> waiting for the deploy stage to complete.", followed by the last error when the last finished request failed. A PollCountMax below 1 or a PollTimeout of 0 fails as a defect before any request.',
    authority: `README.md: "A build still running after 10 minutes fails the step"; Troubleshooting: "Status Of Deployment: timed out after 10m waiting for the deploy stage to complete." ${DECISIONS}`,
    limits: LIMITS
  },
  check: (history, trace) => checkCeilings(history, trace) ?? pass,
  calibrations: [
    {
      name: 'polls with a PollCountMax of 0',
      law: LAW_CEILINGS,
      history: {constructed: 'PollCountMax 0'},
      corrupt: trace =>
        trace.map(observation =>
          observation.checkpoint === 'outcome'
            ? {
                ...observation,
                value: {ok: false, tag: 'X', message: TIMEOUT_TEXT(61_003)}
              }
            : observation
        )
    },
    {
      name: 'drops the last error',
      law: LAW_CEILINGS,
      history: {constructed: 'the count runs out after 503s'},
      corrupt: trace =>
        trace.map(observation =>
          observation.checkpoint === 'outcome'
            ? {
                ...observation,
                value: {ok: false, tag: 'X', message: TIMEOUT_TEXT(61_003)}
              }
            : observation
        )
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/cloudflare/deployment/status.ts#statusCloudflareDeployment',
    'src/common/cloudflare/deployment/get.ts#findCloudflareLatestDeployment',
    'src/common/cloudflare/deployment/get.ts#getCloudflareDeployment',
    'src/common/cloudflare/api/fetch-result.ts#unwrap',
    'src/common/cloudflare/api/fetch-result.ts#operationFailure',
    'src/common/cloudflare/api/fetch-result.ts#errorReason',
    'src/common/cloudflare/deployment/status.ts#pollOnce',
    'src/common/cloudflare/deployment/status.ts#isTransientError',
    'src/common/cloudflare/deployment/status.ts#isRetryable',
    'src/common/cloudflare/deployment/status.ts#retryAfterMillis',
    'src/common/cloudflare/deployment/status.ts#requestTimedOut',
    'src/common/cloudflare/deployment/status.ts#pollOnceResult'
  ],
  id: 'pages-polling/wait',
  law: {
    statement:
      "For every pair of requests in a row, the second starts the poll interval after the first one's reply, or as long as Retry-After asks after a 429 that sends it when that is longer, and no later; PollTimeout ends the poll between requests only when the next one was due at or after it.",
    authority: `README.md, How it works: it "polls … every second". ${DECISIONS} Decision by Andy Kenward (GitHub andykenward), 2026-12-18: the wait is an upper bound as well as a lower one.`,
    limits: LIMITS
  },
  check: (history, trace) => checkWait(history, trace) ?? pass,
  calibrations: [
    {
      name: 'polls again at once after a 429',
      law: LAW_WAIT,
      history: {constructed: 'a 429 asks for 7 seconds'},
      corrupt: trace =>
        trace.map(observation =>
          observation.checkpoint === 'requests'
            ? {
                ...observation,
                value: (observation.value as Array<Sent>).map((sent, index) =>
                  index === 1 ? {...sent, start: 1000} : sent
                )
              }
            : observation
        )
    },
    {
      name: 'waits 2 s longer than a 429 asks',
      law: LAW_WAIT,
      history: {constructed: 'a 429 asks for 7 seconds'},
      corrupt: trace =>
        trace.map(observation =>
          observation.checkpoint === 'requests'
            ? {
                ...observation,
                value: (observation.value as Array<Sent>).map((sent, index) =>
                  index === 1 ? {...sent, start: sent.start + 2000} : sent
                )
              }
            : observation
        )
    },
    {
      name: 'sleeps past the window after a 429',
      law: LAW_WAIT,
      history: {constructed: 'a 429 asks for 7 seconds'},
      corrupt: trace =>
        trace.map(observation => {
          if (observation.checkpoint === 'requests') {
            return {
              ...observation,
              value: (observation.value as Array<Sent>).slice(0, 1)
            }
          }
          return observation.checkpoint === 'finish'
            ? {...observation, value: 61_003}
            : observation
        })
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/cloudflare/deployment/status.ts#statusCloudflareDeployment',
    'src/common/cloudflare/deployment/get.ts#findCloudflareLatestDeployment',
    'src/common/cloudflare/deployment/get.ts#getCloudflareDeployment',
    'src/common/cloudflare/api/fetch-result.ts#unwrap',
    'src/common/cloudflare/api/fetch-result.ts#operationFailure',
    'src/common/cloudflare/api/fetch-result.ts#errorReason',
    'src/common/cloudflare/deployment/status.ts#pollOnce',
    'src/common/cloudflare/deployment/status.ts#isTransientError',
    'src/common/cloudflare/deployment/status.ts#isRetryable',
    'src/common/cloudflare/deployment/status.ts#retryAfterMillis',
    'src/common/cloudflare/deployment/status.ts#requestTimedOut',
    'src/common/cloudflare/deployment/status.ts#pollOnceResult'
  ],
  id: 'pages-polling/target',
  law: {
    statement:
      "Given a deployment id, every request asks for that deployment; without one, the poll takes the newest listed deployment with the run's commit and the --branch value, and keeps polling until one is listed.",
    authority: `README.md, Inputs, wrangler-version: "Versions too old to report the new deployment's id fall back to the most recent deployment for the commit and branch". ${DECISIONS}`,
    limits: `${LIMITS} Cloudflare's spelling of the branch in deployment_trigger.metadata.branch is taken to be the --branch value.`
  },
  check: (history, trace) =>
    checkTarget(history, trace) ?? checkEnds(history, trace) ?? pass,
  calibrations: [
    {
      name: "returns main's deployment for a preview job",
      law: LAW_ENDS,
      history: {constructed: 'a preview job lists the commit on main first'},
      corrupt: trace =>
        trace.map(observation =>
          observation.checkpoint === 'outcome'
            ? {
                ...observation,
                value: {ok: true, id: listedId(0, 0), status: 'success'}
              }
            : observation
        )
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/cloudflare/deployment/status.ts#statusCloudflareDeployment',
    'src/common/cloudflare/deployment/get.ts#findCloudflareLatestDeployment',
    'src/common/cloudflare/deployment/get.ts#getCloudflareDeployment',
    'src/common/cloudflare/api/fetch-result.ts#unwrap',
    'src/common/cloudflare/api/fetch-result.ts#operationFailure',
    'src/common/cloudflare/api/fetch-result.ts#errorReason',
    'src/common/cloudflare/deployment/status.ts#pollOnce',
    'src/common/cloudflare/deployment/status.ts#isTransientError',
    'src/common/cloudflare/deployment/status.ts#isRetryable',
    'src/common/cloudflare/deployment/status.ts#retryAfterMillis',
    'src/common/cloudflare/deployment/status.ts#requestTimedOut',
    'src/common/cloudflare/deployment/status.ts#pollOnceResult'
  ],
  id: 'pages-polling/logged',
  law: {
    statement:
      'For every finished request, in request order, the poll writes one line to the debug log: "Status Of Deployment: <latest_stage as JSON>" when the reply carries a deployment, or "Status Of Deployment: <its message>" when it fails with a Cloudflare error, retried or not; a listing without the deployment and a request the ceiling cut short write none.',
    authority: `The tapError comment in src/common/cloudflare/deployment/status.ts: "A user can't act on a blip that the next poll recovers from, so it goes to the debug log". ${DECISIONS} Decision by Andy Kenward (GitHub andykenward), 2026-12-18: every reply that carries a deployment logs its latest stage to the debug log.`,
    limits: LIMITS
  },
  check: (history, trace) => checkLogged(history, trace) ?? pass,
  calibrations: [
    {
      name: 'logs nothing for a 503',
      law: LAW_LOGGED,
      history: {constructed: 'a 503 is retried'},
      corrupt: trace =>
        trace.map(observation =>
          observation.checkpoint === 'debug'
            ? {...observation, value: []}
            : observation
        )
    },
    {
      name: 'logs no stage lines',
      law: LAW_LOGGED,
      history: {constructed: 'a deploy stage succeeds after two pending polls'},
      corrupt: trace =>
        trace.map(observation =>
          observation.checkpoint === 'debug'
            ? {
                ...observation,
                value: (observation.value as Array<string>).filter(
                  line => !line.startsWith('Status Of Deployment: {')
                )
              }
            : observation
        )
    }
  ]
})
