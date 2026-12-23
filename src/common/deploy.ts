import {warning} from '@actions/core'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'

import type {WebhookEventName} from '@/types/github/workflow-events.js'

import {DeploymentStatusState} from '@/gql/graphql.js'

import type {Deployment, RecordedDeployment} from './deployment.js'

import {TrackDeployment} from './deployment.js'
import {errorMessage} from './errors.js'
import {GitHubApi, GitHubApiError} from './github/api/client.js'
import {addComment, pullRequestToComment} from './github/comment.js'
import {GitHubContext, unsupportedEventMessage} from './github/context.js'
import {createGitHubDeployment} from './github/deployment/create.js'
import {checkEnvironment} from './github/environment.js'
import {isForkEvent} from './github/workflow-event/fork.js'

/** What a product's deploy step hands on to the comment and the record. */
type DeployResult = {deployment: Deployment; wranglerOutput: string}

/** Only these events carry the context the deploy needs. */
const SUPPORTED_EVENT_NAMES = new Set<string>([
  'push',
  'pull_request',
  'workflow_dispatch',
  'workflow_run'
] as const satisfies ReadonlyArray<WebhookEventName>)

/** Why a run was cut short, as its warning words it. */
const CANCELLED = 'The run was cancelled'
const CHECK_FAILED = 'A check failed'
const STEP_FAILED = 'The deploy step failed'

const FORK_MESSAGE =
  'Deploying a commit from a fork is not supported: its code would run with your Cloudflare API token.'

/**
 * `message` is what `Error.message` resolves to, so `reportFailure`
 * (`./errors.ts`) only has to surface it via `setFailed`.
 */
// oxlint-disable-next-line unicorn/throw-new-error
class DeployError extends Schema.TaggedError<
  DeployError,
  {readonly brand: unique symbol}
>()('DeployError', {
  message: Schema.String
}) {}

/**
 * How long GitHub has to take the comment of a cancelled run, and how long to
 * take its record, all requests of that together. A cancelled job has 10
 * seconds in all. One cut short may spend 2 of them on stopping wrangler and 4
 * on asking Cloudflare what it has, and posts no comment. In 60 real deploys,
 * the record's three requests took 1.7 seconds at the median and 2.9 at most.
 */
const CANCELLED_TIMEOUT_SECONDS = 3

/**
 * `GitHubApi` for one of those. The time counts from here, or from
 * `cancelledAt` if that comes later; without a cancel there is no limit. A
 * request still unanswered when the time is up fails like one that GitHub
 * refuses, so the warning says what is left.
 */
const timeLimitedGitHubApi = Effect.fn('timeLimitedGitHubApi')(function* (
  cancelledAt: Effect.Effect<number>
) {
  const github = yield* GitHubApi
  const startedAt = yield* Clock.currentTimeMillis
  const timeUp = Effect.gen(function* () {
    const endsAt =
      Math.max(startedAt, yield* cancelledAt) +
      Duration.toMillis(Duration.seconds(CANCELLED_TIMEOUT_SECONDS))
    yield* Effect.sleep(endsAt - (yield* Clock.currentTimeMillis))
    return yield* GitHubApiError.from(
      `GitHub gave no answer within ${CANCELLED_TIMEOUT_SECONDS} seconds.`
    )
  })
  return GitHubApi.of({
    request: params => Effect.raceFirst(github.request(params), timeUp)
  })
})

/** Warns that GitHub didn't take a record, and where to delete by hand. */
const warnUnrecorded = (
  error: Error,
  {url, logUrl}: RecordedDeployment,
  why: string
): void => {
  const reason = `Reason: ${errorMessage(error)}`
  warning(
    Predicate.isTagged(error, 'GitHubDeploymentStatusError')
      ? `${why} after Wrangler deployed ${url}. It has a GitHub Deployment, so the delete action can find it, but setting its status failed. ${reason}`
      : `${why}, and recording what Wrangler deployed failed, so the delete action can't find it. Delete it in Cloudflare: ${logUrl} ${reason}`
  )
}

/** Records it, or says where to delete it by hand. */
const recordStoppedDeployment = Effect.fn('recordStoppedDeployment')(
  function* (
    deployment: RecordedDeployment,
    environment: ReturnType<typeof checkEnvironment>,
    why: string
  ) {
    yield* createGitHubDeployment({
      deployment,
      environment: yield* environment,
      state: DeploymentStatusState.Error
    })
    warning(
      `${why} after Wrangler deployed ${deployment.url}. Its GitHub Deployment is marked as an error, and the delete action can find it.`
    )
  },
  (effect, deployment, _environment, why) =>
    effect.pipe(
      // Whatever stopped the run did so before this.
      Effect.provideServiceEffect(
        GitHubApi,
        timeLimitedGitHubApi(Effect.succeed(0))
      ),
      Effect.catch(error =>
        Effect.sync(() => {
          warnUnrecorded(error, deployment, why)
        })
      )
    )
)

/**
 * Records the deployment of a run cut short, if it made one, which no comment
 * or later step will: without a GitHub Deployment the delete action could
 * never find it. The run is ending, so a failure can only be a warning.
 */
const recordStopped = Effect.fn('recordStopped')(
  function* (
    find: Effect.Effect<RecordedDeployment | undefined, Error>,
    environment: ReturnType<typeof checkEnvironment>,
    why: string
  ) {
    const deployment = yield* find
    if (deployment) {
      yield* recordStoppedDeployment(deployment, environment, why)
    }
  },
  // The whole cause: a bug on the way here must not hide what may be left.
  (effect, _find, _environment, why) =>
    Effect.catchCause(effect, cause =>
      Effect.sync(() => {
        warning(
          `${why}, and Wrangler may have left a deployment on Cloudflare that is not recorded, so the delete action can't find it. Reason: ${errorMessage(Cause.squash(cause))}`
        )
      })
    )
)

/**
 * Runs the deploy step beside the environment check and the pull request
 * lookup, which don't need the deployment. Either failing interrupts the
 * deploy, which stops wrangler, and a cancel stops all three. What wrangler had
 * already deployed by then is recorded, as it is when wrangler runs out of time
 * or the deploy step has a bug. Any other failure is the deploy step's own
 * account of what happened, such as a failed build, and records nothing.
 */
const deployAndCheck = <E, R>({
  deploy,
  gitHubEnvironment,
  pullRequestNumber
}: {
  deploy: Effect.Effect<DeployResult, E, R>
  gitHubEnvironment: string
  pullRequestNumber: number | undefined
}) =>
  Effect.suspend(() => {
    let find: Effect.Effect<RecordedDeployment | undefined, Error> =
      Effect.undefined
    // Asked again for a record only if the check failed or wasn't answered.
    let environment = checkEnvironment(gitHubEnvironment)
    let why = CHECK_FAILED
    return Effect.all(
      [
        deploy.pipe(
          Effect.provideService(TrackDeployment, tracked => {
            find = tracked
          }),
          Effect.tapError(error =>
            Effect.sync(() => {
              if (!Predicate.isTagged(error, 'WranglerTimeoutError')) {
                find = Effect.undefined
              }
            })
          ),
          Effect.tapCause(() =>
            Effect.sync(() => {
              why = STEP_FAILED
            })
          )
        ),
        environment.pipe(
          Effect.tap(found =>
            Effect.sync(() => {
              environment = Effect.succeed(found)
            })
          )
        ),
        pullRequestToComment(pullRequestNumber)
      ],
      {concurrency: 'unbounded'}
    ).pipe(
      Effect.onError(cause =>
        recordStopped(
          find,
          environment,
          Cause.hasInterruptsOnly(cause) ? CANCELLED : why
        )
      )
    )
  })

/**
 * Comments on the pull request, then records the GitHub Deployment. A failed
 * comment must not lose that record: without it the delete action can never
 * find the Cloudflare deployment. Warn and go on.
 */
const report = Effect.fn('report')(function* ({
  deployment,
  wranglerOutput,
  environment,
  pullRequestId,
  cancelledAt
}: {
  deployment: Deployment
  wranglerOutput: string | undefined
  environment: Effect.Success<ReturnType<typeof checkEnvironment>>
  pullRequestId: string | undefined
  cancelledAt: Effect.Effect<number>
}) {
  const commentId = yield* addComment(
    pullRequestId,
    deployment,
    wranglerOutput
  ).pipe(
    Effect.provideServiceEffect(GitHubApi, timeLimitedGitHubApi(cancelledAt)),
    Effect.catchTag('GitHubApiError', error => {
      warning(
        `addComment - Posting the pull request comment failed; recording the deployment without one: ${error.message}`
      )
      return Effect.undefined
    })
  )

  yield* createGitHubDeployment({
    deployment,
    commentId,
    environment,
    state: DeploymentStatusState.Success
  }).pipe(
    Effect.provideServiceEffect(GitHubApi, timeLimitedGitHubApi(cancelledAt))
  )
})

/**
 * `report`, for an uninterruptible caller, in a fiber that a cancel of the
 * caller doesn't stop. From a cancel on GitHub has limited time, and what it
 * doesn't take is warned about: a cancelled run has no failure to say so.
 */
const reportThroughCancel = Effect.fn('reportThroughCancel')(function* (
  options: Omit<Parameters<typeof report>[0], 'cancelledAt'>
) {
  const cancelledAt = yield* Deferred.make<number>()
  const reporting = yield* Effect.forkChild(
    report({...options, cancelledAt: Deferred.await(cancelledAt)})
  )
  const finish = Clock.currentTimeMillis.pipe(
    Effect.flatMap(now => Deferred.succeed(cancelledAt, now)),
    Effect.andThen(Fiber.join(reporting)),
    Effect.catch(error =>
      Effect.sync(() => {
        warnUnrecorded(error, options.deployment, CANCELLED)
      })
    )
  )
  yield* Effect.interruptible(Fiber.join(reporting)).pipe(
    Effect.onInterrupt(() => finish)
  )
})

/**
 * What every deploy action does around its product's own `deploy` step:
 * check the event, the GitHub Environment and the pull request, then comment
 * and record the GitHub Deployment. Cancelling it stops the deploy step, and
 * records what that had deployed; past the deploy step it finishes instead, in
 * the time the runner leaves it.
 */
export const runDeploy = Effect.fn('runDeploy')(function* <E, R>({
  deploy,
  gitHubEnvironment,
  pullRequestNumber,
  wranglerCommentOutput
}: {
  deploy: Effect.Effect<DeployResult, E, R>
  gitHubEnvironment: string
  pullRequestNumber: number | undefined
  wranglerCommentOutput: boolean
}) {
  const {event} = yield* GitHubContext

  if (!SUPPORTED_EVENT_NAMES.has(event.eventName)) {
    return yield* new DeployError({
      message: unsupportedEventMessage(event.eventName)
    })
  }

  // Before anything runs: `npx` would run a wrangler, or an `.npmrc`, that the
  // fork put in the checkout, with the Cloudflare API token.
  if (isForkEvent(event)) {
    return yield* new DeployError({message: FORK_MESSAGE})
  }

  yield* Effect.uninterruptibleMask(restore =>
    Effect.gen(function* () {
      const [{deployment, wranglerOutput}, environment, pullRequestId] =
        yield* restore(
          deployAndCheck({deploy, gitHubEnvironment, pullRequestNumber})
        )

      yield* reportThroughCancel({
        deployment,
        wranglerOutput: wranglerCommentOutput ? wranglerOutput : undefined,
        environment,
        pullRequestId
      })
    })
  )
})
