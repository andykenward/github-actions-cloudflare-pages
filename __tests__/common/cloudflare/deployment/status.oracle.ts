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
 * // a reply by id with another deployment's id                              // → fails at once: "Cloudflare answered with deployment …"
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
 * or later when a retried failure says `Retry-After`. The ceilings: at most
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
 * that answers it, still fail at once. Polling by id, a reply that carries
 * another deployment fails at once, naming both ids. It makes at most `PollCountMax`
 * requests in at most `PollTimeout`, and then fails with "timed out after
 * …", naming the last error when the last finished request failed; a reply
 * due at `PollTimeout` itself is too late, but a request whose own 30 s
 * timeout falls at `PollTimeout` has finished and is named. A request starts the wait after
 * the previous reply: the interval, or what a retried failure's
 * `Retry-After` asks when that is longer, and no later. So the time ceiling
 * ends the poll between requests only when the next one was due at or after
 * it. Without a deployment id it
 * takes the first listed deployment with the run's commit and branch. Each
 * bound left unset is production's default: 1 s, 10 minutes and 1000
 * requests. A `PollCountMax` below 1 or
 * a `PollTimeout` of 0 fails as a defect before any request. Every finished
 * request writes one line to the debug log: its deployment's latest stage as
 * JSON when the reply carries one, or its message when it fails with a
 * Cloudflare error.
 *
 * The model reads each history's replies and classifies them, and gives
 * each request's duration and the wait after it. The check walks
 * what production did: every request before the last must have had a reply
 * that keeps polling, the last one's reply (or a ceiling) must explain how
 * the poll ended, and every gap between requests must be the wait. Time is
 * a `TestClock` that starts in 2026 and that the driver moves from one
 * scheduled event to the next, with `Date.now()` following it, so a
 * 10-minute window costs no real time. At one instant the driver fires
 * production's timers before it delivers the replies due then, as a reply
 * that arrives at a deadline would be too late. The stub stands in for
 * `fetch` under the real generated Cloudflare client.
 *
 * Limits: replies are the shapes Cloudflare documents, not recorded ones,
 * except the 8000009 body, which is Cloudflare's own. `Retry-After` on a
 * Pages 429 is taken from Cloudflare's API rate-limit docs (whole seconds),
 * not seen live. Cloudflare is taken to list deployments newest first. A wrong deployment id also answers 8000009,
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
 * with the given status. `no-result` is a success envelope whose `result` is
 * null, `no-result-key` one that has no `result` at all.
 */
type Kind =
  | 'stage'
  | 'envelope'
  | 'html'
  | 'not-json'
  | 'no-result'
  | 'no-result-key'
  | 'network'
  | 'rate-limited'
  | 'not-envelope'
  | 'missing'
type RetryAfter = 'none' | 'seconds' | 'date' | 'past' | 'garbage'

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
  /** Polling by id: whether the deployment in the reply is the one asked for. */
  sameId: boolean
  listed: Array<Listed>
}
/**
 * One poll: the target (by id, or by listing) and its bounds, then the reply
 * each request gets; requests past the last reply get the last one again.
 */
type History = {
  mode: 'id' | 'list'
  /**
   * The references left at production's defaults; the bounds below then
   * equal them. Each is chosen apart, so a default can be the one that ends
   * the poll.
   */
  defaults: Array<Reference>
  intervalMs: number
  timeoutMs: number
  countMax: number
  replies: Array<Reply>
}

// 499 is the last 4xx: it fails at once, where a 500 is retried.
const ENVELOPE_STATUSES = [
  200, 400, 401, 403, 404, 408, 409, 425, 429, 499, 500, 502, 503, 504, 520, 522
] as const
const INTERVALS = [0, 1000, 2500] as const
// 1 is the shortest PollTimeout that runs. 1137 is when a reply 137 ms long
// to a second request at 1000 ms arrives: a tie, which the timeout wins.
// 30_000 is when the first request's own 30 s timeout fires: a tie, which
// the request wins.
const TIMEOUTS = [1, 1137, 4321, 10_007, 30_000, 61_003, 600_000] as const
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
    {arbitrary: fc.constant<Kind>('no-result-key'), weight: 1},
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
  retryAfter: fc.constantFrom<RetryAfter>(
    'none',
    'seconds',
    'date',
    'past',
    'garbage'
  ),
  retrySeconds: fc.constantFrom(...RETRY_SECONDS),
  sameId: fc.oneof(
    {arbitrary: fc.constant(true), weight: 9},
    {arbitrary: fc.constant(false), weight: 1}
  ),
  listed: fc.array(listedArbitrary, {maxLength: 3})
})

/**
 * Production's defaults: 1 s and 10 minutes (README, How it works), and 1000
 * requests (docs/architecture.md, Deployment polling).
 */
const DEFAULTS = {intervalMs: 1000, timeoutMs: 600_000, countMax: 1000}
const REFERENCES = ['interval', 'timeout', 'count'] as const
type Reference = (typeof REFERENCES)[number]

/** A history's bounds, with each reference it leaves at its default. */
const withDefaults = (history: History): History => ({
  ...history,
  intervalMs: history.defaults.includes('interval')
    ? DEFAULTS.intervalMs
    : history.intervalMs,
  timeoutMs: history.defaults.includes('timeout')
    ? DEFAULTS.timeoutMs
    : history.timeoutMs,
  countMax: history.defaults.includes('count')
    ? DEFAULTS.countMax
    : history.countMax
})

const repliesArbitrary = fc.array(replyArbitrary, {minLength: 1, maxLength: 8})

// The bounds drawn here for a defaulted reference are ignored: `withDefaults`
// replaces them where the oracle reads a history, which keeps every
// constructed history one this arbitrary can take back.
const defaultsArbitrary: fc.Arbitrary<History> = fc.record({
  mode: fc.constantFrom<'id' | 'list'>('id', 'list'),
  defaults: fc.subarray([...REFERENCES], {minLength: 1}),
  intervalMs: fc.constantFrom(...INTERVALS),
  timeoutMs: fc.constantFrom(...TIMEOUTS),
  countMax: fc.integer({min: 1, max: 12}),
  replies: repliesArbitrary
})

const customArbitrary: fc.Arbitrary<History> = fc.record({
  mode: fc.constantFrom<'id' | 'list'>('id', 'list'),
  defaults: fc.subarray([...REFERENCES], {maxLength: 0}),
  intervalMs: fc.constantFrom(...INTERVALS),
  timeoutMs: fc.oneof(
    {arbitrary: fc.constantFrom(...TIMEOUTS), weight: 15},
    {arbitrary: fc.constant(0), weight: 1}
  ),
  countMax: fc.oneof(
    {arbitrary: fc.integer({min: 1, max: 12}), weight: 15},
    {arbitrary: fc.constantFrom(0, -1), weight: 1}
  ),
  replies: repliesArbitrary
})

const arbitrary: fc.Arbitrary<History> = fc.oneof(
  {arbitrary: customArbitrary, weight: 15},
  {arbitrary: defaultsArbitrary, weight: 1}
)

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
  | {kind: 'own'; text: string; line?: string}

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

/** Law 2: a rate limit or a 5xx is retried. */
const transientStatus = (status: number) => status === 429 || status >= 500

const listedId = (at: number, index: number) => `L${at}-${index}`
/** The id of the deployment a wrong reply carries. */
const OTHER_ID = 'oracle-other-deployment'
/** Decision by Andy Kenward: a reply with another deployment fails the poll. */
const WRONG_TEXT = `Status Of Deployment: Cloudflare answered with deployment ${OTHER_ID}, not oracle-deployment.`

/** What the deployment's reply means; law 5 picks the listed one. */
const stageVerdict = (history: History, at: number, reply: Reply): Verdict => {
  if (history.mode === 'id') {
    if (!reply.sameId) {
      return {
        kind: 'own',
        text: WRONG_TEXT,
        line: stageLine(history, at)
      }
    }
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
      return failureCode(reply.status, `${failed}: ${statusText(reply.status)}`)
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
    case 'no-result':
    case 'no-result-key': {
      return {kind: 'own', text: `${failed}: response missing 'result'`}
    }
    default: {
      return {kind: 'transient', text: `oracle network failure ${at}`}
    }
  }
}

/** A reply with HTTP headers, which may carry `Retry-After`. */
const sendsHeaders = (reply: Reply) =>
  reply.kind !== 'network' && answered(reply)

/** A request with no reply in 30 s is a passing failure (law 2). */
const verdictOf = (history: History, index: number): Verdict => {
  const {at, reply} = replyAt(history, index)
  if (DELAYS[reply.delay] >= REQUEST_TIMEOUT_MS) {
    return {
      kind: 'transient',
      text: 'no reply from Cloudflare within 30s'
    }
  }
  return reply.kind === 'stage'
    ? stageVerdict(history, at, reply)
    : failureVerdict(history, at, reply)
}

const durationOf = (history: History, index: number) =>
  Math.min(DELAYS[replyAt(history, index).reply.delay], REQUEST_TIMEOUT_MS)

/** Whether request `index` ends by its own 30 s timeout, not by a reply. */
const timesOut = (history: History, index: number) =>
  DELAYS[replyAt(history, index).reply.delay] >= REQUEST_TIMEOUT_MS

/**
 * Decision by Andy Kenward: a reply due at PollTimeout is too late, but a
 * request whose own 30 s timeout falls at PollTimeout has finished, and is
 * named and logged.
 */
const cutBy = (history: History, index: number, start: number) => {
  const end = start + durationOf(history, index)
  return (
    end > history.timeoutMs ||
    (end === history.timeoutMs && !timesOut(history, index))
  )
}

/**
 * Decision by Andy Kenward: a failure the poll retries is waited out as its
 * `Retry-After` asks, whatever its status.
 */
const asksToWait = (history: History, index: number) =>
  verdictOf(history, index).kind === 'transient' &&
  sendsHeaders(replyAt(history, index).reply)

/**
 * Law 4: the wait after request `index` replied at `end`. An HTTP
 * date has whole seconds, so it can ask for less than `retrySeconds`.
 */
const waitOf = (history: History, index: number, end: number) => {
  const {reply} = replyAt(history, index)
  if (!asksToWait(history, index)) {
    return history.intervalMs
  }
  const asked = {
    none: 0,
    garbage: 0,
    // Whole seconds, never a date: `Date.parse('7')` is 1 July 2001, already
    // past, which would wait the interval instead of 7 s.
    seconds: reply.retrySeconds * 1000,
    date: Math.floor((end + reply.retrySeconds * 1000) / 1000) * 1000 - end,
    past: Math.floor((end - reply.retrySeconds * 1000) / 1000) * 1000 - end
  }[reply.retryAfter]
  return Math.max(history.intervalMs, asked)
}

/** The poll with the shortest waits: what decides which states a history reaches. */
const nominal = (history: History) => {
  let time = 0
  let lastCompleted: Verdict | undefined
  let timeoutTie = false
  for (let index = 0; index < history.countMax; index++) {
    if (time >= history.timeoutMs) {
      return {
        end: 'window' as const,
        requests: index,
        lastCompleted,
        tie: false,
        timeoutTie
      }
    }
    const replied = time + durationOf(history, index)
    if (cutBy(history, index, time)) {
      return {
        end: 'mid-request' as const,
        requests: index + 1,
        lastCompleted,
        tie: replied === history.timeoutMs,
        timeoutTie
      }
    }
    timeoutTie ||= replied === history.timeoutMs
    const verdict = verdictOf(history, index)
    lastCompleted = verdict
    if (verdict.kind === 'ended' || verdict.kind === 'own') {
      return {
        end: verdict.kind,
        requests: index + 1,
        lastCompleted,
        tie: false,
        timeoutTie
      }
    }
    time = replied + waitOf(history, index, replied)
  }
  return {
    end: 'count' as const,
    requests: history.countMax,
    lastCompleted,
    tie: false,
    timeoutTie
  }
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

/** A listed deployment of the run's commit on the `--branch` value. */
const matches = (listed: Listed) => listed.thisCommit && listed.thisBranch

/**
 * The edges of laws 1 to 5 where a nearby wrong rule gives the same answer
 * everywhere else: the first 5xx, a 5xx Node has no reason phrase for,
 * PollCountMax 1, each 200 that fails, a 404 by id that is no missing
 * deployment, an older match listed after a newer one, an earlier stage
 * that succeeded, and a ceiling before any request finished.
 */
const boundaryReach = (
  history: History,
  run: ReturnType<typeof nominal>,
  verdicts: Array<Verdict>,
  replies: Array<Reply>
) => {
  const retried = (test: (reply: Reply) => boolean) =>
    verdicts
      .slice(0, -1)
      .some(
        (verdict, index) =>
          verdict.kind === 'transient' &&
          answered(replies[index]!) &&
          test(replies[index]!)
      )
  const replied = (test: (reply: Reply) => boolean) =>
    replies.some(reply => answered(reply) && test(reply))
  const pages = (reply: Reply) =>
    reply.kind === 'html' || reply.kind === 'not-envelope'
  return [
    retried(
      reply =>
        reply.status === 500 && (pages(reply) || reply.kind === 'envelope')
    ) && 'a 500 retried',
    retried(
      reply =>
        reply.status >= 500 &&
        STATUS_CODES[reply.status] === undefined &&
        pages(reply)
    ) && 'a 5xx without a reason phrase retried',
    history.countMax === 1 && 'a PollCountMax of 1',
    replied(reply => reply.kind === 'no-result') && 'a 200 with result null',
    replied(reply => reply.kind === 'no-result-key') &&
      'a 200 without a result',
    replied(reply => reply.kind === 'not-json') && 'a 200 that is not JSON',
    replied(reply => reply.kind === 'html' && reply.status === 200) &&
      'an HTML 200',
    history.mode === 'id' &&
      replied(reply => reply.kind === 'envelope' && reply.status === 404) &&
      'a 404 by id with another code',
    history.mode === 'list' &&
      replied(reply => {
        const listed = reply.listed.filter(matches)
        return (
          reply.kind === 'stage' &&
          listed.length > 1 &&
          !ends(listed[0]!.name, listed[0]!.status) &&
          listed.slice(1).some(item => ends(item.name, item.status))
        )
      }) &&
      'an older match ended, the newest still running',
    history.mode === 'id' &&
      verdicts
        .slice(0, -1)
        .some(
          (verdict, index) =>
            verdict.kind === 'pending' &&
            replies[index]!.stageStatus === 'success' &&
            replies[index]!.name !== 'deploy'
        ) &&
      'an earlier stage succeeded',
    history.mode === 'id' &&
      verdicts
        .slice(0, -1)
        .some(
          (verdict, index) =>
            verdict.kind === 'pending' &&
            replies[index]!.name === 'deploy' &&
            replies[index]!.kind === 'stage'
        ) &&
      'the deploy stage still running',
    run.end !== 'ended' &&
      run.end !== 'own' &&
      run.lastCompleted?.kind === 'transient' &&
      run.lastCompleted.text.startsWith('oracle network failure') &&
      'gives up after a network failure',
    run.end === 'mid-request' &&
      run.requests === 1 &&
      'the time runs out during the first request'
  ]
}

const modelOf = (history: History): Expected => {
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
      (reply, index) =>
        asksToWait(history, index) &&
        reply.retryAfter === 'seconds' &&
        reply.retrySeconds * 1000 > history.intervalMs
    ) && 'Retry-After longer than the interval',
    replies.some(
      (reply, index) =>
        asksToWait(history, index) &&
        reply.retryAfter === 'seconds' &&
        reply.retrySeconds * 1000 > history.intervalMs &&
        reply.status >= 500 &&
        reply.kind !== 'rate-limited'
    ) && 'Retry-After on a 5xx',
    replies.some(
      (reply, index) =>
        asksToWait(history, index) && reply.retryAfter === 'date'
    ) && 'Retry-After as a date',
    replies.some(
      (reply, index) =>
        asksToWait(history, index) && reply.retryAfter === 'past'
    ) && 'Retry-After as a past date',
    run.end === 'mid-request' && run.tie && 'a reply at the deadline',
    history.defaults.length === REFERENCES.length && 'the defaults',
    run.end === 'count' &&
      history.defaults.includes('count') &&
      'the default count runs out',
    run.timeoutTie && 'a request timeout at the deadline',
    history.timeoutMs === 1 && 'a PollTimeout of 1 ms',
    replies.some(
      reply =>
        (reply.kind === 'envelope' || reply.kind === 'html') &&
        reply.status === 499 &&
        answered(reply)
    ) && 'a 499',
    replies.some(
      (reply, index) =>
        asksToWait(history, index) &&
        reply.kind === 'missing' &&
        reply.retryAfter === 'seconds' &&
        reply.retrySeconds * 1000 > history.intervalMs
    ) && 'Retry-After on a missing deployment',
    replies.some(
      (reply, index) =>
        asksToWait(history, index) &&
        reply.kind === 'html' &&
        reply.status >= 500 &&
        reply.retryAfter === 'seconds' &&
        reply.retrySeconds * 1000 > history.intervalMs
    ) && 'Retry-After on an HTML 5xx',
    verdicts.some(
      (verdict, index) =>
        verdict.kind === 'pending' &&
        index > 0 &&
        index < verdicts.length - 1 &&
        asksToWait(history, index - 1) &&
        replies[index - 1]?.retryAfter === 'seconds' &&
        (replies[index - 1]?.retrySeconds ?? 0) * 1000 > history.intervalMs
    ) && 'a pending reply after Retry-After',
    verdicts.some(verdict => verdict.kind === 'own' && verdict.line) &&
      'another deployment',
    replies.some(
      reply =>
        reply.kind === 'html' &&
        reply.status === 429 &&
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
      'not listed yet',
    ...boundaryReach(history, run, verdicts, replies)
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
const NO_RESULT_KEY_BODY = {success: true, errors: [], messages: []}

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

/**
 * The `Retry-After` an HTTP reply sends, at the virtual time `now`. Every
 * reply may send one; production honours it only on a failure it retries.
 */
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
    case 'past': {
      return {
        'retry-after': new Date(now - reply.retrySeconds * 1000).toUTCString()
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
  const headers = retryAfterHeader(reply, now)
  switch (reply.kind) {
    case 'stage': {
      const result =
        history.mode === 'id'
          ? deploymentBody({
              id: reply.sameId ? DEPLOYMENT_ID : OTHER_ID,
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
      return json(
        {success: true, errors: [], messages: [], result},
        200,
        headers
      )
    }
    case 'envelope': {
      return json(failureBody(at), reply.status, headers)
    }
    case 'rate-limited': {
      return json(failureBody(at), 429, headers)
    }
    case 'html': {
      return new Response('<html>oracle</html>', {
        status: reply.status,
        headers: {
          'content-type': 'text/html',
          ...headers
        }
      })
    }
    case 'not-envelope': {
      return json({oracle: at}, reply.status, headers)
    }
    case 'missing': {
      return json(MISSING_BODY, reply.status, headers)
    }
    case 'not-json': {
      return new Response('oracle', {
        status: 200,
        headers: {'content-type': 'application/json', ...headers}
      })
    }
    case 'no-result': {
      return json(NO_RESULT_BODY, 200, headers)
    }
    case 'no-result-key': {
      return json(NO_RESULT_KEY_BODY, 200, headers)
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

/**
 * A history on the default count polls 1000 times, a few steps each; the
 * bound only stops a driver that stops advancing.
 */
const STEP_COUNT_MAX = 10_000

/**
 * Where the virtual clock starts: a whole second in 2026, so an HTTP date
 * in the past is in the past, as it is for production.
 */
const EPOCH = Date.UTC(2026, 11, 18)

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
    // A failure need not be an object: a broken production can fail with
    // undefined, and the laws then see a tag that no reply could produce.
    const error = failure.value as {_tag?: string; message?: string} | undefined
    return {
      ok: false,
      tag: String(error?._tag),
      message: String(error?.message)
    }
  }
  return {ok: false, tag: 'defect', message: Cause.pretty(exit.cause)}
}

/**
 * The poller, loaded per run rather than imported: a module that fails to
 * load is then an outcome the laws judge, as it is for the action.
 */
const loadPoller = () =>
  import('@/common/cloudflare/deployment/status.js').then(
    poller => ({loaded: true as const, poller}),
    (error: unknown) => ({loaded: false as const, error})
  )

const driverOf = async (
  history: History,
  observe: (checkpoint: string, value: unknown) => void
) => {
  const load = await loadPoller()
  if (!load.loaded) {
    observe('requests', [])
    observe('outcome', {ok: false, tag: 'defect', message: String(load.error)})
    observe('finish', 0)
    observe('debug', [])
    return
  }
  const {PollCountMax, PollInterval, PollTimeout, statusCloudflareDeployment} =
    load.poller
  stubEnvironment()
  vi.mocked(debug).mockClear()
  const requests: Array<Sent> = []
  const due: Array<{at: number; deliver: () => void}> = []
  let clock: TestClock.TestClock | undefined
  // Times are recorded from the start of the poll, as the model gives them.
  const now = () => (clock?.currentTimeMillisUnsafe() ?? EPOCH) - EPOCH
  // `Date.now()` follows the virtual clock too, so production may read either.
  vi.setSystemTime(EPOCH)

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
              resolve(responseFor(history, index, EPOCH + request.end))
            }
          }
        })
      }
    })
  }

  // Built inside the program, so a reference that is no Context.Reference
  // fails the run as a defect the laws judge, not the driver.
  const overrides = () =>
    Layer.mergeAll(
      Layer.empty,
      ...REFERENCES.filter(name => !history.defaults.includes(name)).map(name =>
        ({
          interval: () =>
            Layer.succeed(PollInterval, Duration.millis(history.intervalMs)),
          timeout: () =>
            Layer.succeed(PollTimeout, Duration.millis(history.timeoutMs)),
          count: () => Layer.succeed(PollCountMax, history.countMax)
        })[name]()
      )
    )
  const target = {
    accountId: ACCOUNT,
    projectName: PROJECT,
    branch: BRANCH,
    ...(history.mode === 'id' ? {deploymentId: DEPLOYMENT_ID} : {})
  }
  const program = Effect.gen(function* () {
    clock = yield* TestClock.testClockWith(Effect.succeed)
    yield* clock.setTime(EPOCH)
    return yield* Effect.suspend(() =>
      statusCloudflareDeployment(target).pipe(Effect.provide(overrides()))
    )
  }).pipe(
    Effect.provideService(FetchHttpClient.Fetch, fetchStub),
    Effect.provide(CommonLayer),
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
      ...clock.stateUnsafe().sleeps.map(([deadline]) => deadline - EPOCH)
    )
    if (!Number.isFinite(next)) {
      break
    }
    finish = next
    vi.setSystemTime(EPOCH + next)
    await Effect.runPromise(clock.setTime(EPOCH + next))
  }
  await settle()
  vi.useRealTimers()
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
const LAW_SAME = 'the deployment asked for'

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
  // The time ceiling cut the last request when it was due to end after
  // PollTimeout, or at it by a reply (`cutBy`).
  const cut =
    last !== undefined &&
    (last.end === undefined || cutBy(history, lastIndex, last.start))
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
            own !== undefined && outcome.message === own.names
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
    .map((verdict, index) => {
      if (verdict.kind === 'own' && verdict.line !== undefined) {
        return verdict.line
      }
      return verdict.kind === 'transient' || verdict.kind === 'own'
        ? `Status Of Deployment: ${verdict.text}`
        : stageLine(history, index)
    })
    .filter(line => line !== undefined)
  return differs(
    'debug',
    LAW_LOGGED,
    lines,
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

/**
 * Law 7: polling by id, a reply with another deployment ends the poll at
 * once with a message naming both ids.
 */
const checkSameDeployment = (history: History, trace: Trace) => {
  if (bypassed(history)) {
    return
  }
  const {outcome, verdicts, lastIndex, cut} = walk(history, trace)
  const wrong = verdicts.findIndex(
    verdict => verdict.kind === 'own' && verdict.line !== undefined
  )
  if (wrong === -1 || (cut && wrong === lastIndex)) {
    return
  }
  return (
    differs(
      'requests',
      LAW_SAME,
      lastIndex,
      wrong,
      `polled again after request ${wrong} carried another deployment`
    ) ??
    differs(
      'outcome',
      LAW_SAME,
      outcome,
      {ok: false, tag: 'DeploymentMismatchError', message: WRONG_TEXT},
      `the failure of request ${wrong}`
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
  sameId: true,
  listed: [],
  ...overrides
})
const pending = reply({name: 'build', stageStatus: 'active'})
const live = reply({})
const base = (overrides: Partial<History>): History => ({
  mode: 'id',
  defaults: [],
  intervalMs: 1000,
  timeoutMs: 61_003,
  countMax: 12,
  replies: [live],
  ...overrides
})

const constructed = [
  {
    name: 'a 503 asks for 45 seconds',
    states: ['Retry-After on a 5xx', 'a failure retried'],
    build: (): History =>
      base({
        replies: [
          reply({
            kind: 'envelope',
            status: 503,
            retryAfter: 'seconds',
            retrySeconds: 45
          }),
          live
        ]
      })
  },
  {
    name: 'a 429 asks for a date already past',
    states: ['Retry-After as a past date', 'a failure retried'],
    build: (): History =>
      base({
        replies: [
          reply({kind: 'rate-limited', retryAfter: 'past', retrySeconds: 7}),
          live
        ]
      })
  },
  {
    name: 'the deploy goes live as the time runs out',
    states: ['a reply at the deadline', 'the time runs out during a request'],
    build: (): History =>
      base({timeoutMs: 1137, replies: [pending, reply({delay: 'short'})]})
  },
  {
    name: 'the defaults give up after 10 minutes',
    states: ['the defaults', 'gives up while pending'],
    build: (): History =>
      base({
        defaults: [...REFERENCES],
        replies: [{...pending, delay: 'long'}]
      })
  },
  {
    name: 'the defaults poll every second',
    states: ['the defaults', 'ends on deploy success'],
    build: (): History =>
      base({
        defaults: [...REFERENCES],
        replies: [pending, pending, live]
      })
  },
  {
    name: 'the default count runs out',
    states: ['the default count runs out', 'gives up while pending'],
    build: (): History =>
      base({
        defaults: ['timeout', 'count'],
        intervalMs: 0,
        replies: [pending]
      })
  },
  {
    name: "a request's own timeout falls at the deadline",
    states: ['a request timeout at the deadline', 'gives up after a failure'],
    build: (): History =>
      base({timeoutMs: 30_000, replies: [reply({delay: 'silent'})]})
  },
  {
    name: "a later request's own timeout falls at the deadline",
    states: ['a request timeout at the deadline', 'a failure retried'],
    build: (): History =>
      base({
        intervalMs: 0,
        timeoutMs: 30_000,
        replies: [
          reply({kind: 'envelope', status: 503}),
          reply({delay: 'silent'})
        ]
      })
  },
  {
    name: 'PollTimeout 1 ms',
    states: ['a PollTimeout of 1 ms', 'ends on deploy success'],
    build: (): History => base({timeoutMs: 1, replies: [live]})
  },
  {
    name: 'a 499 fails at once',
    states: ['a 499', 'fails at once'],
    build: (): History =>
      base({replies: [reply({kind: 'envelope', status: 499}), live]})
  },
  {
    name: 'a missing deployment asks for 7 seconds',
    states: [
      'Retry-After on a missing deployment',
      'a missing deployment retried'
    ],
    build: (): History =>
      base({
        replies: [
          reply({
            kind: 'missing',
            status: 404,
            retryAfter: 'seconds',
            retrySeconds: 7
          }),
          live
        ]
      })
  },
  {
    name: 'a 503 page asks for 7 seconds',
    states: ['Retry-After on an HTML 5xx', 'a failure retried'],
    build: (): History =>
      base({
        replies: [
          reply({
            kind: 'html',
            status: 503,
            retryAfter: 'seconds',
            retrySeconds: 7
          }),
          live
        ]
      })
  },
  {
    name: 'a 429 asks for 45 seconds, then the build is pending',
    states: ['a pending reply after Retry-After', 'ends on deploy success'],
    build: (): History =>
      base({
        replies: [
          reply({
            kind: 'rate-limited',
            status: 429,
            retryAfter: 'seconds',
            retrySeconds: 45
          }),
          pending,
          live
        ]
      })
  },
  {
    name: 'Cloudflare answers with another deployment',
    states: ['another deployment', 'fails at once'],
    build: (): History => base({replies: [pending, reply({sameId: false})]})
  },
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
  },
  {
    name: 'a 500 is retried',
    states: ['a 500 retried'],
    build: (): History =>
      base({replies: [reply({kind: 'envelope', status: 500}), live]})
  },
  {
    name: 'a 520 page is retried',
    states: ['a 5xx without a reason phrase retried'],
    build: (): History =>
      base({replies: [reply({kind: 'html', status: 520}), live]})
  },
  {
    name: 'PollCountMax 1',
    states: ['a PollCountMax of 1', 'gives up while pending'],
    build: (): History => base({countMax: 1, replies: [pending]})
  },
  {
    name: 'a 200 with result null fails at once',
    states: ['a 200 with result null', 'fails at once'],
    build: (): History => base({replies: [pending, reply({kind: 'no-result'})]})
  },
  {
    name: 'a 200 without a result fails at once',
    states: ['a 200 without a result', 'fails at once'],
    build: (): History =>
      base({replies: [pending, reply({kind: 'no-result-key'})]})
  },
  {
    name: 'a 200 that is not JSON fails at once',
    states: ['a 200 that is not JSON', 'fails at once'],
    build: (): History => base({replies: [pending, reply({kind: 'not-json'})]})
  },
  {
    name: 'a 200 page fails at once',
    states: ['an HTML 200', 'fails at once'],
    build: (): History =>
      base({replies: [pending, reply({kind: 'html', status: 200})]})
  },
  {
    name: 'a 404 by id with another code fails at once',
    states: ['a 404 by id with another code', 'fails at once'],
    build: (): History =>
      base({replies: [pending, reply({kind: 'envelope', status: 404})]})
  },
  {
    name: 'an older deployment of the commit has ended',
    states: [
      'an older match ended, the newest still running',
      'ends on deploy success'
    ],
    build: (): History =>
      base({
        mode: 'list',
        replies: [
          reply({
            listed: [
              {
                thisCommit: true,
                thisBranch: true,
                name: 'build',
                status: 'active'
              },
              {
                thisCommit: true,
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
  },
  {
    name: 'the build succeeds, then the deploy stage runs',
    states: [
      'an earlier stage succeeded',
      'the deploy stage still running',
      'ends on deploy success'
    ],
    build: (): History =>
      base({
        replies: [
          reply({name: 'build', stageStatus: 'success'}),
          reply({name: 'deploy', stageStatus: 'active'}),
          live
        ]
      })
  },
  {
    name: 'the count runs out after network failures',
    states: ['gives up after a network failure', 'the count runs out'],
    build: (): History =>
      base({countMax: 2, replies: [reply({kind: 'network'})]})
  },
  {
    name: 'the time runs out during the first request',
    states: [
      'the time runs out during the first request',
      'gives up while pending'
    ],
    build: (): History =>
      base({timeoutMs: 4321, replies: [reply({delay: 'long'})]})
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

const model = (history: History) => modelOf(withDefaults(history))
const driver = (
  history: History,
  observe: (checkpoint: string, value: unknown) => void
) => driverOf(withDefaults(history), observe)
/** A law's check, on the bounds the poll really ran with. */
const effective =
  <R>(check: (history: History, trace: Trace) => R) =>
  (history: History, trace: Trace) =>
    check(withDefaults(history), trace)

const reached = (_history: History, _trace: unknown, expected: Expected) =>
  expected.reach

const AUTHORITY_POLL =
  'README.md, How it works: it "polls the deployment Wrangler just created every second, for up to 10 minutes, until it\'s live. A build still running after 10 minutes fails the step. So does a failed, canceled or skipped build". Decision by Andy Kenward (GitHub andykenward), 2026-12-18: only the deploy stage succeeding completes it.'
const DECISIONS =
  'Decision by Andy Kenward (GitHub andykenward), 2026-12-18: a request with no reply within 30 seconds is a passing failure; Retry-After is honoured; when a ceiling ends the poll, the timeout message names the last error; PollCountMax is the number of requests; without an id, the deployment must match the commit and the --branch value; a PollCountMax below 1 or a PollTimeout of 0 is a defect, checked by a law; every Cloudflare failure stays in the debug log, checked by a law.'
const LIMITS =
  "Replies are the shapes Cloudflare documents, not recorded ones, except the 8000009 body, which is Cloudflare's own. Retry-After on a Pages 429 is taken from Cloudflare's API rate-limit docs, not seen live. A wrong deployment id also answers 8000009, so it fails only when a ceiling runs out."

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
    'src/common/cloudflare/deployment/status.ts',
    'src/common/cloudflare/deployment/get.ts#findCloudflareLatestDeployment',
    'src/common/cloudflare/deployment/get.ts#getCloudflareDeployment',
    'src/common/cloudflare/api/fetch-result.ts#unwrap',
    'src/common/cloudflare/api/fetch-result.ts#operationFailure',
    'src/common/cloudflare/api/fetch-result.ts#errorReason'
  ],
  id: 'pages-polling/ends',
  law: {
    statement:
      'For every sequence of Cloudflare replies, the poll ends on the first deployment whose stage failed, was canceled or was skipped, or whose deploy stage succeeded, and returns that deployment and its status; any other stage keeps it polling, and it never throws on a valid reply.',
    authority: AUTHORITY_POLL,
    limits: LIMITS
  },
  check: effective((history, trace) => checkEnds(history, trace) ?? pass),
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
    'src/common/cloudflare/deployment/status.ts',
    'src/common/cloudflare/deployment/get.ts#findCloudflareLatestDeployment',
    'src/common/cloudflare/deployment/get.ts#getCloudflareDeployment',
    'src/common/cloudflare/api/fetch-result.ts#unwrap',
    'src/common/cloudflare/api/fetch-result.ts#operationFailure',
    'src/common/cloudflare/api/fetch-result.ts#errorReason'
  ],
  id: 'pages-polling/retried',
  law: {
    statement:
      "For every failed request, the poll tries again on a 429, a 5xx, a network failure or a request with no reply within 30 seconds, and ends at once with that failure's own message on any other failure: another 4xx, or a 200 that says success: false, is not JSON, or has no result. Polling by deployment id, a 404 with code 8000009 is retried too, within PollCountMax and PollTimeout.",
    authority: `README.md, How it works: "A rate limit, a Cloudflare server error, a network failure, a request with no reply within 30 seconds, or Cloudflare not finding the deployment it has just created (a 404 with code 8000009) is retried on the next poll". ${DECISIONS} Decision by Andy Kenward (GitHub andykenward), 2026-12-18: polling by deployment id, a 404 with code 8000009 is retried within PollCountMax and PollTimeout, because Cloudflare answers it at times for a deployment created a moment before.`,
    limits: LIMITS
  },
  check: effective((history, trace) => checkRetried(history, trace) ?? pass),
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
    'src/common/cloudflare/deployment/status.ts',
    'src/common/cloudflare/deployment/get.ts#findCloudflareLatestDeployment',
    'src/common/cloudflare/deployment/get.ts#getCloudflareDeployment',
    'src/common/cloudflare/api/fetch-result.ts#unwrap',
    'src/common/cloudflare/api/fetch-result.ts#operationFailure',
    'src/common/cloudflare/api/fetch-result.ts#errorReason'
  ],
  id: 'pages-polling/ceilings',
  law: {
    statement:
      'For every sequence of replies, the poll makes at most PollCountMax requests and runs at most PollTimeout; when either runs out it fails with "timed out after <PollTimeout> waiting for the deploy stage to complete.", followed by the last error when the last finished request failed; a reply due at PollTimeout itself is too late, but a request whose own 30 s timeout falls at PollTimeout has finished. Each ceiling left unset is the production default: 10 minutes and 1000 requests. A PollCountMax below 1 or a PollTimeout of 0 fails as a defect before any request.',
    authority: `README.md: "A build still running after 10 minutes fails the step"; Troubleshooting: "Status Of Deployment: timed out after 10m waiting for the deploy stage to complete." ${DECISIONS} Decision by Andy Kenward (GitHub andykenward), 2026-12-18: when a reply and PollTimeout tie, the timeout wins; when a request's own 30 s timeout and PollTimeout tie, the request has finished; PollCountMax defaults to 1000 requests.`,
    limits: LIMITS
  },
  check: effective((history, trace) => checkCeilings(history, trace) ?? pass),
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
    'src/common/cloudflare/deployment/status.ts',
    'src/common/cloudflare/deployment/get.ts#findCloudflareLatestDeployment',
    'src/common/cloudflare/deployment/get.ts#getCloudflareDeployment',
    'src/common/cloudflare/api/fetch-result.ts#unwrap',
    'src/common/cloudflare/api/fetch-result.ts#operationFailure',
    'src/common/cloudflare/api/fetch-result.ts#errorReason'
  ],
  id: 'pages-polling/wait',
  law: {
    statement:
      "For every pair of requests in a row, the second starts the poll interval after the first one's reply, or as long as Retry-After asks after a retried failure that sends it when that is longer, and no later; PollTimeout ends the poll between requests only when the next one was due at or after it.",
    authority: `README.md, How it works: it "polls … every second". ${DECISIONS} Decision by Andy Kenward (GitHub andykenward), 2026-12-18: the wait is an upper bound as well as a lower one, and Retry-After is honoured on every failure the poll retries, as README.md says ("waiting longer when Cloudflare's Retry-After asks to").`,
    limits: LIMITS
  },
  check: effective((history, trace) => checkWait(history, trace) ?? pass),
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
    'src/common/cloudflare/deployment/status.ts',
    'src/common/cloudflare/deployment/get.ts#findCloudflareLatestDeployment',
    'src/common/cloudflare/deployment/get.ts#getCloudflareDeployment',
    'src/common/cloudflare/api/fetch-result.ts#unwrap',
    'src/common/cloudflare/api/fetch-result.ts#operationFailure',
    'src/common/cloudflare/api/fetch-result.ts#errorReason'
  ],
  id: 'pages-polling/target',
  law: {
    statement:
      "Given a deployment id, every request asks for that deployment; without one, the poll takes the first listed deployment with the run's commit and the --branch value, and keeps polling until one is listed.",
    authority: `README.md, Inputs, wrangler-version: "Versions too old to report the new deployment's id fall back to the most recent deployment for the commit and branch". ${DECISIONS}`,
    limits: `${LIMITS} Cloudflare's spelling of the branch in deployment_trigger.metadata.branch is taken to be the --branch value, and its listing to be newest first, so the first match is the newest.`
  },
  check: effective(
    (history, trace) =>
      checkTarget(history, trace) ?? checkEnds(history, trace) ?? pass
  ),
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
    },
    {
      name: 'polls the listing when given an id',
      law: LAW_TARGET,
      history: {constructed: 'a deploy stage succeeds after two pending polls'},
      corrupt: trace =>
        trace.map(observation =>
          observation.checkpoint === 'requests'
            ? {
                ...observation,
                value: (observation.value as Array<Sent>).map((sent, index) =>
                  index === 1 ? {...sent, path: LIST_PATH} : sent
                )
              }
            : observation
        )
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/cloudflare/deployment/status.ts',
    'src/common/cloudflare/deployment/get.ts#findCloudflareLatestDeployment',
    'src/common/cloudflare/deployment/get.ts#getCloudflareDeployment',
    'src/common/cloudflare/api/fetch-result.ts#unwrap',
    'src/common/cloudflare/api/fetch-result.ts#operationFailure',
    'src/common/cloudflare/api/fetch-result.ts#errorReason'
  ],
  id: 'pages-polling/logged',
  law: {
    statement:
      'For every finished request, in request order, the poll writes one line to the debug log: "Status Of Deployment: <latest_stage as JSON>" when the reply carries a deployment, or "Status Of Deployment: <its message>" when it fails with a Cloudflare error, retried or not; a listing without the deployment and a request the ceiling cut short write none.',
    authority: `${DECISIONS} Decision by Andy Kenward (GitHub andykenward), 2026-12-18: every reply that carries a deployment logs its latest stage to the debug log.`,
    limits: LIMITS
  },
  check: effective((history, trace) => checkLogged(history, trace) ?? pass),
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

oracleProperty({
  ...common,
  owns: [
    'src/common/cloudflare/deployment/status.ts',
    'src/common/cloudflare/deployment/get.ts#findCloudflareLatestDeployment',
    'src/common/cloudflare/deployment/get.ts#getCloudflareDeployment',
    'src/common/cloudflare/api/fetch-result.ts#unwrap',
    'src/common/cloudflare/api/fetch-result.ts#operationFailure',
    'src/common/cloudflare/api/fetch-result.ts#errorReason'
  ],
  id: 'pages-polling/same-deployment',
  law: {
    statement:
      'Polling by deployment id, for every reply that carries a deployment with another id, the poll ends at once and fails with "Status Of Deployment: Cloudflare answered with deployment <its id>, not <the id asked for>."; it never reports that deployment as this one.',
    authority:
      'Decision by Andy Kenward (GitHub andykenward), 2026-12-18: a reply with another deployment fails the poll with a typed error, rather than being taken as this deploy or ignored.',
    limits: LIMITS
  },
  check: effective(
    (history, trace) => checkSameDeployment(history, trace) ?? pass
  ),
  calibrations: [
    {
      name: 'reports the other deployment as live',
      law: LAW_SAME,
      history: {constructed: 'Cloudflare answers with another deployment'},
      corrupt: trace =>
        trace.map(observation =>
          observation.checkpoint === 'outcome'
            ? {
                ...observation,
                value: {ok: true, id: OTHER_ID, status: 'success'}
              }
            : observation
        )
    }
  ]
})
