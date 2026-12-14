import assert from 'node:assert/strict'

import {warning} from '@actions/core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {WebhookEventName} from '@/types/github/workflow-events.js'

import type {Deployment} from './deployment.js'

import {addComment, pullRequestToComment} from './github/comment.js'
import {GitHubContext} from './github/context.js'
import {createGitHubDeployment} from './github/deployment/create.js'
import {checkEnvironment} from './github/environment.js'

/** Only these events carry the context the deploy needs. */
const SUPPORTED_EVENT_NAMES = new Set<string>([
  'push',
  'pull_request',
  'workflow_dispatch',
  'workflow_run'
] as const satisfies ReadonlyArray<WebhookEventName>)

/**
 * `message` is what `Error.message` resolves to, so `index.ts` only has to
 * surface it via `setFailed`.
 */
// oxlint-disable-next-line unicorn/throw-new-error
class DeployError extends Schema.TaggedError<
  DeployError,
  {readonly brand: unique symbol}
>()('DeployError', {
  message: Schema.String
}) {}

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
  assert.ok(gitHubEnvironment.length > 0)
  const {event} = yield* GitHubContext

  if (!SUPPORTED_EVENT_NAMES.has(event.eventName)) {
    return yield* new DeployError({
      message: `GitHub Action event name '${event.eventName}' not supported.`
    })
  }

  /**
   * The environment check and the pull request lookup don't need the
   * deployment, so they run while wrangler does. Either failing interrupts the
   * deploy, which kills wrangler — previously a missing environment failed the
   * step only after a full upload, leaving an orphaned Cloudflare deployment.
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
  assert.ok(deployment.cloudflare.id.length > 0)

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
