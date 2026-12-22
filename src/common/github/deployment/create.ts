import assert from 'node:assert/strict'

import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {RecordedDeployment} from '@/common/deployment.js'
import type {DeploymentStatusState} from '@/gql/graphql.js'

import {errorMessage} from '@/common/errors.js'
import {
  CreateGitHubDeploymentDocument,
  CreateGitHubDeploymentStatusDocument
} from '@/gql/graphql.js'

import type {Environment} from '../environment.js'

import {GitHubApi} from '../api/client.js'
import {GitHubContext} from '../context.js'
import {deploymentStatusInput} from './deployment-status.js'
import {Payload} from './types.js'

// oxlint-disable-next-line unicorn/throw-new-error
class GitHubDeploymentError extends Schema.TaggedError<
  GitHubDeploymentError,
  {readonly brand: unique symbol}
>()('GitHubDeploymentError', {message: Schema.String}) {}

/** The GitHub Deployment was created, but GitHub didn't take its status. */
// oxlint-disable-next-line unicorn/throw-new-error
class GitHubDeploymentStatusError extends Schema.TaggedError<
  GitHubDeploymentStatusError,
  {readonly brand: unique symbol}
>()('GitHubDeploymentStatusError', {
  message: Schema.String,
  cause: Schema.Defect()
}) {
  static readonly from = (cause: unknown): GitHubDeploymentStatusError =>
    new GitHubDeploymentStatusError({message: errorMessage(cause), cause})
}

/**
 * Writes the payload through the same schema `getPayload` decodes it with, so
 * the two cannot drift.
 */
const encodePayload = Schema.encodeSync(Schema.fromJsonString(Payload))

/**
 * Creates the GitHub Deployment for `deployment` in `environment`, then gives
 * it the status `state`. Its payload records the Cloudflare deployment and the comment,
 * which is how the delete action later finds both.
 */
export const createGitHubDeployment = Effect.fn('createGitHubDeployment')(
  function* ({
    deployment: {product, id, url, logUrl, cloudflare},
    commentId,
    environment: {name, refId},
    state
  }: {
    deployment: RecordedDeployment
    commentId?: string | undefined
    environment: Environment
    state: DeploymentStatusState
  }) {
    assert.ok(id.length > 0)
    // The description names `id`; the delete action finds `cloudflare.id`.
    assert.equal(cloudflare.id, id)
    assert.ok(refId.length > 0)
    assert.ok(URL.canParse(url))
    assert.ok(URL.canParse(logUrl))

    const {repo} = yield* GitHubContext
    const github = yield* GitHubApi

    /**
     * Create GitHub Deployment. `autoMerge` and `requiredContexts` are off:
     * the deployment records what Cloudflare already deployed.
     */
    const created = yield* github.request({
      query: CreateGitHubDeploymentDocument,
      variables: {
        input: {
          repositoryId: repo.node_id,
          refId,
          environment: name,
          description: `${product} Deployment: ${id}`,
          payload: encodePayload({url, commentId, cloudflare}),
          autoMerge: false,
          requiredContexts: []
        }
      }
    })
    const gitHubDeploymentId = created.data?.createDeployment?.deployment?.id

    if (!gitHubDeploymentId) {
      return yield* new GitHubDeploymentError({
        message: 'GitHub Deployment: GitHub deployment id is required'
      })
    }

    yield* github
      .request({
        query: CreateGitHubDeploymentStatusDocument,
        variables: {
          input: deploymentStatusInput({
            deploymentId: gitHubDeploymentId,
            environment: name,
            url,
            logUrl,
            state
          })
        }
      })
      .pipe(Effect.mapError(GitHubDeploymentStatusError.from))
  }
)
