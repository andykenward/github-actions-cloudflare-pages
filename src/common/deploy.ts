import {warning} from '@actions/core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {WebhookEventName} from '@/types/github/workflow-events.js'

import type {Deployment} from './deployment.js'
import type {WorkflowEvent} from './github/workflow-event/types.js'

import {addComment, pullRequestToComment} from './github/comment.js'
import {GitHubContext, unsupportedEventMessage} from './github/context.js'
import {createGitHubDeployment} from './github/deployment/create.js'
import {checkEnvironment} from './github/environment.js'

/** Only these events carry the context the deploy needs. */
const SUPPORTED_EVENT_NAMES = new Set<string>([
  'push',
  'pull_request',
  'workflow_dispatch',
  'workflow_run'
] as const satisfies ReadonlyArray<WebhookEventName>)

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
 * Whether the run's commit is in another repository, or in one that no longer
 * exists. Compared by id: `head.repo.fork` is also true for a pull request
 * inside a repository that is itself a fork.
 */
const isForkEvent = ({eventName, payload}: WorkflowEvent): boolean =>
  (eventName === 'pull_request' &&
    payload.pull_request.head.repo?.id !== payload.repository.id) ||
  (eventName === 'workflow_run' &&
    payload.workflow_run.head_repository?.id !== payload.repository.id)

/**
 * What every deploy action does around its product's own `deploy` step:
 * check the event, the GitHub Environment and the pull request, then comment
 * and record the GitHub Deployment.
 */
export const runDeploy = Effect.fn('runDeploy')(function* <E, R>({
  deploy,
  gitHubEnvironment,
  pullRequestNumber,
  wranglerCommentOutput
}: {
  deploy: Effect.Effect<{deployment: Deployment; wranglerOutput: string}, E, R>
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

  /**
   * The environment check and the pull request lookup don't need the
   * deployment, so they run while wrangler does. Either failing interrupts the
   * deploy, which kills wrangler — so a missing environment stops the upload
   * instead of leaving an orphaned Cloudflare deployment behind.
   */
  const [{deployment, wranglerOutput}, environment, pullRequestId] =
    yield* Effect.all(
      [
        deploy,
        checkEnvironment(gitHubEnvironment),
        pullRequestToComment(pullRequestNumber)
      ],
      {concurrency: 'unbounded'}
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
    environment
  })
})
