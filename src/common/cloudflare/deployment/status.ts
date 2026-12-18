import assert from 'node:assert/strict'

import {debug} from '@actions/core'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Ref from 'effect/Ref'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'

import type {GitHubContext} from '@/common/github/context.js'

import type {CloudflareApi} from '../api/client.js'
import type {CloudflareApiEndpoint} from '../api/endpoints.js'
import type {PagesDeployment} from '../types.js'

import {CloudflareApiError} from '../api/client.js'
import {RequestError} from '../api/error.js'
import {DEPLOYMENT_NOT_FOUND_CODE} from './delete.js'
import {findCloudflareLatestDeployment, getCloudflareDeployment} from './get.js'

const PREFIX = `Status Of Deployment:`

/**
 * How long to wait between polls. A `Context.Reference` rather than an
 * argument: production never overrides it, and tests provide zero instead of
 * threading a test-only option through `createCloudflareDeployment`.
 */
export const PollInterval = Context.Reference<Duration.Duration>(
  'github-actions-cloudflare-pages/common/cloudflare/deployment/status/PollInterval',
  {defaultValue: () => Duration.seconds(1)}
)

/** README and `action.yml` document the 10 minutes. */
const POLL_TIMEOUT_MINUTES = 10

/**
 * The ceiling on polling. Without one the action spun until the job timeout
 * killed it.
 */
export const PollTimeout = Context.Reference<Duration.Duration>(
  'github-actions-cloudflare-pages/common/cloudflare/deployment/status/PollTimeout',
  {defaultValue: () => Duration.minutes(POLL_TIMEOUT_MINUTES)}
)

/**
 * With the defaults, 10 minutes at one poll a second is 600 polls, so the
 * duration is the operative ceiling; the count is the belt for a zero interval
 * (tests) or a stalled clock, where a duration alone bounds nothing.
 */
const POLL_COUNT_MAX = 1000

/** The most requests a deploy makes before giving up, whatever the clock says. */
export const PollCountMax = Context.Reference<number>(
  'github-actions-cloudflare-pages/common/cloudflare/deployment/status/PollCountMax',
  {defaultValue: () => POLL_COUNT_MAX}
)

export type DeploymentStatus = Exclude<
  PagesDeployment['latest_stage']['status'],
  'idle' | 'active'
>

type StatusResult = {
  deployment: PagesDeployment
  status: DeploymentStatus
}

/**
 * Cloudflare has not reached a terminal stage yet. Retryable, unlike a
 * transport or envelope failure.
 */
// oxlint-disable-next-line unicorn/throw-new-error
class DeploymentPendingError extends Schema.TaggedError<
  DeploymentPendingError,
  {readonly brand: unique symbol}
>()('DeploymentPendingError', {}) {}

/**
 * Cloudflare answered a request by id with another deployment. Not retried:
 * the outputs, comment and GitHub Deployment would describe the wrong one.
 */
// oxlint-disable-next-line unicorn/throw-new-error
class DeploymentMismatchError extends Schema.TaggedError<
  DeploymentMismatchError,
  {readonly brand: unique symbol}
>()('DeploymentMismatchError', {message: Schema.String}) {}

// oxlint-disable-next-line unicorn/throw-new-error
class DeploymentPollTimeoutError extends Schema.TaggedError<
  DeploymentPollTimeoutError,
  {readonly brand: unique symbol}
>()('DeploymentPollTimeoutError', {message: Schema.String}) {}

/**
 * How long one status request may go unanswered. Cloudflare answers in well
 * under a second; Node's own fetch would wait 5 minutes for the headers,
 * which in the second half of the window fails a deploy that finished.
 * Decided by the maintainer: 30 seconds.
 */
const REQUEST_TIMEOUT_SECONDS = 30
const REQUEST_TIMEOUT = Duration.seconds(REQUEST_TIMEOUT_SECONDS)

export type DeploymentTarget = CloudflareApiEndpoint & {
  /** The `--branch` value, which the commit-hash fallback matches too. */
  branch: string
  /**
   * The id wrangler reported. Without one, the deployment is found by commit
   * hash and branch.
   */
  deploymentId?: string | undefined
}

/** A request with no reply in time: a passing failure, like no response at all. */
const requestTimedOut = (): CloudflareApiError =>
  CloudflareApiError.from(
    new RequestError({
      cause: new Error(
        `no reply from Cloudflare within ${Duration.format(REQUEST_TIMEOUT)}`
      )
    })
  )

/** What a reply's latest stage means: the poll's result, or still running. */
const pollOnceResult = (
  deployment: PagesDeployment | undefined,
  deploymentId: string | undefined
): Effect.Effect<
  StatusResult,
  DeploymentPendingError | DeploymentMismatchError
> => {
  if (deployment === undefined) {
    return Effect.fail(new DeploymentPendingError())
  }
  const {latest_stage} = deployment
  const {name, status} = latest_stage

  debug(`${PREFIX} ${JSON.stringify(latest_stage)}`)

  if (deploymentId !== undefined && deployment.id !== deploymentId) {
    return Effect.fail(
      new DeploymentMismatchError({
        message: `${PREFIX} Cloudflare answered with deployment ${deployment.id}, not ${deploymentId}.`
      })
    )
  }

  // Any stage failing, canceled or skipped ends the deploy; only the `deploy`
  // stage succeeding completes it. Anything else — an earlier stage done, or
  // a stage `idle` / `active` — is still running, as wrangler also treats it.
  // A skipped stage never resumes, so waiting on it only ends in the timeout.
  if (status === 'failure' || status === 'canceled' || status === 'skipped') {
    return Effect.succeed({deployment, status})
  }
  if (status === 'success' && name === 'deploy') {
    return Effect.succeed({deployment, status})
  }
  return Effect.fail(new DeploymentPendingError())
}

const pollOnce = Effect.fn('pollOnce')(function* ({
  deploymentId,
  ...endpoint
}: DeploymentTarget): Effect.fn.Return<
  StatusResult,
  DeploymentPendingError | DeploymentMismatchError | CloudflareApiError,
  CloudflareApi | GitHubContext
> {
  return yield* (
    deploymentId === undefined
      ? findCloudflareLatestDeployment(endpoint)
      : getCloudflareDeployment({...endpoint, deploymentId})
  ).pipe(
    Effect.timeout(REQUEST_TIMEOUT),
    Effect.catchTag('TimeoutError', () => Effect.fail(requestTimedOut())),
    Effect.flatMap(deployment => pollOnceResult(deployment, deploymentId))
  )
})

const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_TOO_MANY_REQUESTS = 429
/** The first HTTP status that means the server, not the request, failed. */
const HTTP_STATUS_SERVER_ERROR_MIN = 500

/**
 * A failure that the next poll may not repeat: no response at all, a rate
 * limit, or a 5xx — with or without an envelope, as wrangler retries them
 * too. One of these during a ten-minute poll shouldn't fail a finished
 * deploy, and would leave the Cloudflare deployment with no comment or GitHub
 * Deployment. Polling by id, so is a 404 saying the deployment doesn't
 * exist: Cloudflare answers that at times for a deployment created a moment
 * before, and the next request finds it. A wrong id answers the same, so it
 * fails only when a ceiling runs out. Any other answer (a token without the
 * permission) is not retried.
 */
const isTransientError = (
  {reason}: CloudflareApiError,
  byId: boolean
): boolean =>
  reason._tag === 'RequestError' ||
  ((reason._tag === 'ApiErrors' || reason._tag === 'HttpError') &&
    (reason.status === HTTP_STATUS_TOO_MANY_REQUESTS ||
      reason.status >= HTTP_STATUS_SERVER_ERROR_MIN)) ||
  (byId &&
    reason._tag === 'ApiErrors' &&
    reason.status === HTTP_STATUS_NOT_FOUND &&
    reason.code === DEPLOYMENT_NOT_FOUND_CODE)

/**
 * Deliberately a plain boolean predicate rather than a refinement: as a
 * refinement, `Effect.retry`'s result type would claim a retried error cannot
 * escape, but the last failure still propagates when the schedule itself is
 * exhausted.
 */
const isRetryable =
  (byId: boolean) =>
  (
    error: DeploymentPendingError | DeploymentMismatchError | CloudflareApiError
  ): boolean =>
    Predicate.isTagged(error, 'DeploymentPendingError') ||
    (Predicate.isTagged(error, 'CloudflareApiError') &&
      isTransientError(error, byId))

const MILLIS_PER_SECOND = 1000
const DELTA_SECONDS_PATTERN = /^\d+$/u

/**
 * How long the last failure's `Retry-After` asks to wait from `now`:
 * delay-seconds or an HTTP date, as wrangler reads it. Anything else gives
 * `NaN`, and a date already past a negative wait; `Duration.max` with the
 * interval ignores both.
 */
const retryAfterMillis = (
  failure: Option.Option<CloudflareApiError>,
  now: number
): number => {
  const header =
    Option.isSome(failure) && 'retryAfter' in failure.value.reason
      ? failure.value.reason.retryAfter
      : ''
  return DELTA_SECONDS_PATTERN.test(header)
    ? Number(header) * MILLIS_PER_SECOND
    : Date.parse(header) - now
}

/**
 * The wait before the next request: the interval, or longer when the last
 * failure's `Retry-After` (a 429's, or a 5xx's) asks. It also records when
 * that request will start.
 */
const statusCloudflareDeploymentWait =
  (
    lastFailure: Ref.Ref<Option.Option<CloudflareApiError>>,
    requestStart: Ref.Ref<number>
  ) =>
  ({duration}: {duration: Duration.Input}) =>
    Effect.all([Ref.get(lastFailure), Clock.currentTimeMillis]).pipe(
      Effect.map(([failure, now]) => ({
        now,
        wait: Duration.max(
          Duration.fromInputUnsafe(duration),
          Duration.millis(retryAfterMillis(failure, now))
        )
      })),
      Effect.tap(({now, wait}) =>
        Ref.set(requestStart, now + Duration.toMillis(wait))
      ),
      Effect.map(({wait}) => wait)
    )

/**
 * The failure a ceiling names. When the time runs out at the instant the
 * request in progress reaches its own 30 s, that request has finished
 * (decided by the maintainer): it is logged and named like any request that
 * got no reply. Otherwise which of the two timers fires first would depend on
 * which was started first.
 */
const statusCloudflareDeploymentLastFailure = Effect.fn(
  'statusCloudflareDeploymentLastFailure'
)(function* (
  lastFailure: Ref.Ref<Option.Option<CloudflareApiError>>,
  requestStart: Ref.Ref<number>
) {
  const start = yield* Ref.get(requestStart)
  const now = yield* Clock.currentTimeMillis
  if (now - start >= Duration.toMillis(REQUEST_TIMEOUT)) {
    const error = requestTimedOut()
    debug(`${PREFIX} ${error.message}`)
    return Option.fromNullishOr(error)
  }
  return yield* Ref.get(lastFailure)
})

/**
 * Polls the deployment until it reaches a terminal stage — by id when wrangler
 * reported one, otherwise the newest deployment for the context commit. A
 * pending stage and a transient failure (`isTransientError`) are retried on
 * the same bounded schedule; any other `CloudflareApiError` fails at once.
 */
export const statusCloudflareDeployment = Effect.fn(
  'statusCloudflareDeployment'
)(function* (target: DeploymentTarget) {
  const pollInterval = yield* PollInterval
  const pollTimeout = yield* PollTimeout
  const pollCountMax = yield* PollCountMax
  assert.ok(pollCountMax >= 1)
  assert.ok(Duration.toMillis(pollTimeout) > 0)
  // The last finished request's failure: its `Retry-After` sets the next
  // wait, and a ceiling ending the poll names it.
  const lastFailure = yield* Ref.make(Option.none<CloudflareApiError>())
  // When the latest request started, or the next will: the first starts
  // now, and `statusCloudflareDeploymentWait` sets the rest as each failure
  // is scheduled.
  const requestStart = yield* Ref.make(yield* Clock.currentTimeMillis)
  const retryable = isRetryable(target.deploymentId !== undefined)

  return yield* pollOnce(target).pipe(
    // A user can't act on a blip that the next poll recovers from, so it goes
    // to the debug log; one still failing when the poll gives up is named.
    Effect.tapError(error =>
      Predicate.isTagged(error, 'CloudflareApiError')
        ? Effect.sync(() => debug(`${PREFIX} ${error.message}`)).pipe(
            Effect.andThen(Ref.set(lastFailure, Option.fromNullishOr(error)))
          )
        : Ref.set(lastFailure, Option.none())
    ),
    Effect.retry({
      while: retryable,
      // `times` counts schedule steps, and the effect runs once before the
      // first step: `pollCountMax` requests in all. The time bound is the
      // `Effect.timeout` below: `upTo`'s duration would count from the first
      // failure, so it could never end the poll before that does.
      schedule: Schedule.spaced(pollInterval).pipe(
        Schedule.modifyDelay(
          statusCloudflareDeploymentWait(lastFailure, requestStart)
        ),
        Schedule.upTo({times: pollCountMax - 1})
      )
    }),
    // The ceiling on the whole poll, waits and requests together.
    Effect.timeout(pollTimeout),
    // The poll ran out of time or polls, by either route: the retry schedule
    // exhausted (propagating the last retryable failure) or the overall
    // `Effect.timeout` fired. Any other `CloudflareApiError` is Cloudflare's
    // answer and surfaces with its own message.
    Effect.catchIf(
      error => Predicate.isTagged(error, 'TimeoutError') || retryable(error),
      () =>
        statusCloudflareDeploymentLastFailure(lastFailure, requestStart).pipe(
          Effect.flatMap(failure =>
            Effect.fail(
              new DeploymentPollTimeoutError({
                message: `${PREFIX} timed out after ${Duration.format(pollTimeout)} waiting for the deploy stage to complete.${Option.isSome(failure) ? ` Last error: ${failure.value.message}` : ''}`
              })
            )
          )
        )
    )
  )
})
