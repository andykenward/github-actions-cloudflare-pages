import {warning} from '@actions/core'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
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
 * How long GitHub has for the record of a stopped run, all its requests
 * together. A cancelled job has 10 seconds in all: wrangler may take 2 of them
 * to stop, and Cloudflare 4 to say what it has. In 60 real deploys, three
 * requests took 1.7 seconds at the median and 2.9 at most.
 */
const RECORD_TIMEOUT_SECONDS = 3

/**
 * `GitHubApi` for that record. A request still unanswered when the time is up
 * fails like one that GitHub refuses, so the warning says what is left.
 */
const timeLimitedGitHubApi = Effect.gen(function* () {
  const github = yield* GitHubApi
  const endsAt =
    (yield* Clock.currentTimeMillis) +
    Duration.toMillis(Duration.seconds(RECORD_TIMEOUT_SECONDS))
  return GitHubApi.of({
    request: params =>
      Clock.clockWith(clock =>
        github.request(params).pipe(
          Effect.timeoutOrElse({
            duration: endsAt - clock.currentTimeMillisUnsafe(),
            orElse: () =>
              Effect.fail(
                GitHubApiError.from(
                  `GitHub gave no answer within ${RECORD_TIMEOUT_SECONDS} seconds.`
                )
              )
          })
        )
      )
  })
})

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
  (effect, {url, logUrl}, _environment, why) =>
    effect.pipe(
      Effect.provideServiceEffect(GitHubApi, timeLimitedGitHubApi),
      Effect.catchTag('GitHubDeploymentStatusError', error =>
        Effect.sync(() => {
          warning(
            `${why} after Wrangler deployed ${url}. It has a GitHub Deployment, so the delete action can find it, but marking that as an error failed. Reason: ${errorMessage(error)}`
          )
        })
      ),
      Effect.catch(error =>
        Effect.sync(() => {
          warning(
            `${why}, and recording what Wrangler deployed failed, so the delete action can't find it. Delete it in Cloudflare: ${logUrl} Reason: ${errorMessage(error)}`
          )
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
 * What every deploy action does around its product's own `deploy` step:
 * check the event, the GitHub Environment and the pull request, then comment
 * and record the GitHub Deployment. Cancelling it stops the deploy step, and
 * records what that had deployed; past the deploy step it finishes instead.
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

      // A failed comment must not lose the GitHub Deployment: without that record
      // the delete action can never find the Cloudflare deployment. Warn and go on.
      const commentId = yield* addComment(
        pullRequestId,
        deployment,
        wranglerCommentOutput ? wranglerOutput : undefined
      ).pipe(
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
      })
    })
  )
})
