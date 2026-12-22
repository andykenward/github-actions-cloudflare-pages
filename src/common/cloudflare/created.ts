import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'

import type {RecordedDeployment} from '@/common/deployment.js'

import {TrackDeployment} from '@/common/deployment.js'

import type {CloudflareApiError} from './api/client.js'

/**
 * Cloudflare can list a deployment a moment after it creates it, so one
 * "nothing there" isn't an answer. Zero in tests.
 */
export const CreatedLookupInterval = Context.Reference<Duration.Duration>(
  'github-actions-cloudflare-pages/common/cloudflare/created/CreatedLookupInterval',
  {defaultValue: () => Duration.seconds(1)}
)

const LOOKUP_RETRY_COUNT_MAX = 2

/**
 * A cancelled job has 10 seconds in all: wrangler may take 2 of them to stop,
 * and the GitHub Deployment is still to be created.
 */
const LOOKUP_TIMEOUT_SECONDS = 4

// oxlint-disable-next-line unicorn/throw-new-error
class NothingCreatedError extends Schema.TaggedError<
  NothingCreatedError,
  {readonly brand: unique symbol}
>()('NothingCreatedError', {}) {}

// oxlint-disable-next-line unicorn/throw-new-error
class CreatedLookupError extends Schema.TaggedError<
  CreatedLookupError,
  {readonly brand: unique symbol}
>()('CreatedLookupError', {
  message: Schema.String
}) {}

/**
 * Tracks, from now on, the deployment that wrangler is about to create, for a
 * run cancelled before wrangler reports it: `lookup` asks Cloudflare for the
 * newest deployment this run can have made, and one from before now is an
 * earlier run's. A Pages deployment is live for 1 to 31 seconds before
 * wrangler reports it, while it waits for the build.
 */
export const trackCreatedDeployment = Effect.fn('trackCreatedDeployment')(
  function* <R>(
    lookup: Effect.Effect<
      {createdOn: string; deployment: RecordedDeployment} | undefined,
      CloudflareApiError,
      R
    >
  ) {
    const track = yield* TrackDeployment
    const interval = yield* CreatedLookupInterval
    const services = yield* Effect.context<R>()
    const startedAt = yield* Clock.currentTimeMillis

    track(
      lookup.pipe(
        Effect.flatMap(found =>
          found && Date.parse(found.createdOn) >= startedAt
            ? Effect.succeed(found.deployment)
            : Effect.fail(new NothingCreatedError())
        ),
        Effect.retry(
          Schedule.spaced(interval).pipe(
            Schedule.upTo({times: LOOKUP_RETRY_COUNT_MAX})
          )
        ),
        Effect.timeoutOrElse({
          duration: Duration.seconds(LOOKUP_TIMEOUT_SECONDS),
          orElse: () =>
            Effect.fail(
              new CreatedLookupError({
                message: `Cloudflare gave no answer within ${LOOKUP_TIMEOUT_SECONDS} seconds.`
              })
            )
        }),
        Effect.catchTag('NothingCreatedError', () => Effect.undefined),
        Effect.provideContext(services)
      )
    )
  }
)
