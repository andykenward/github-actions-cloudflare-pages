import {warning} from '@actions/core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {WebhookEventName} from '@/types/github/workflow-events.js'

import {DeploymentStatusState} from '@/gql/graphql.js'

import type {Deployment, RecordedDeployment} from './deployment.js'

import {TrackDeployment} from './deployment.js'
import {errorMessage} from './errors.js'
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

const CANCELLED = 'The run was cancelled'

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

/** Records it, or says where to delete it by hand. */
const recordCancelledDeployment = Effect.fn('recordCancelledDeployment')(
  function* (deployment: RecordedDeployment, gitHubEnvironment: string) {
    yield* createGitHubDeployment({
      deployment,
      // Asked again: the first check may not have been answered yet.
      environment: yield* checkEnvironment(gitHubEnvironment),
      state: DeploymentStatusState.Error
    })
    warning(
      `${CANCELLED} after Wrangler deployed ${deployment.url}. Its GitHub Deployment is marked as an error, and the delete action can find it.`
    )
  },
  (effect, {logUrl}) =>
    Effect.catch(effect, error =>
      Effect.sync(() => {
        warning(
          `${CANCELLED}, and recording what Wrangler deployed failed, so the delete action may never find it. Delete it in Cloudflare: ${logUrl} Reason: ${errorMessage(error)}`
        )
      })
    )
)

/**
 * Records the deployment of a cancelled run, if it made one, which no comment
 * or later step will: without a GitHub Deployment the delete action could
 * never find it. The run is ending, so a failure can only be a warning.
 */
const recordCancelled = Effect.fn('recordCancelled')(
  function* (
    find: Effect.Effect<RecordedDeployment | undefined, Error>,
    gitHubEnvironment: string
  ) {
    const deployment = yield* find
    if (deployment) {
      yield* recordCancelledDeployment(deployment, gitHubEnvironment)
    }
  },
  Effect.catch(error =>
    Effect.sync(() => {
      warning(
        `${CANCELLED}, and Cloudflare didn't say whether Wrangler had deployed. If it had, the delete action can't find that deployment. Reason: ${errorMessage(error)}`
      )
    })
  )
)

/**
 * Runs the deploy step beside the environment check and the pull request
 * lookup, which don't need the deployment. Either failing interrupts the
 * deploy, which stops wrangler — so a missing environment stops the upload
 * instead of leaving an orphaned Cloudflare deployment behind. A cancel stops
 * all three, and records what wrangler had already deployed.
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
    return Effect.all(
      [
        deploy.pipe(
          Effect.provideService(TrackDeployment, tracked => {
            find = tracked
          })
        ),
        checkEnvironment(gitHubEnvironment),
        pullRequestToComment(pullRequestNumber)
      ],
      {concurrency: 'unbounded'}
    ).pipe(Effect.onInterrupt(() => recordCancelled(find, gitHubEnvironment)))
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
