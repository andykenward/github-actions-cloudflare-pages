import assert from 'node:assert/strict'

import {error, info, warning} from '@actions/core'
import * as Effect from 'effect/Effect'
import * as Result from 'effect/Result'

import {
  DeactivateAndDeleteGitHubDeploymentAndCommentDocument,
  DeactivateAndDeleteGitHubDeploymentDocument,
  DeploymentStatusState
} from '@/gql/graphql.js'

import type {CloudflareApi} from './cloudflare/api/client.js'
import type {GraphqlResponse} from './github/api/client.js'
import type {GitHubDeployment} from './github/deployment/get.js'
import type {DecodedPayload} from './github/deployment/payload.js'
import type {PayloadV1Inputs} from './inputs.js'

import {
  getCloudflareLogEndpoint,
  getWorkersLogEndpoint
} from './cloudflare/api/endpoints.js'
import {
  deleteCloudflareDeployment,
  PROJECT_NOT_FOUND_CODE
} from './cloudflare/deployment/delete.js'
import {deleteWorkersDeployment} from './cloudflare/workers/delete.js'
import {errorMessage} from './errors.js'
import {formatGraphqlErrors, GitHubApi} from './github/api/client.js'
import {deploymentStatusInput} from './github/deployment/deployment-status.js'
import {getPayload} from './github/deployment/payload.js'

/**
 * Log prefix for the delete action. Declared here rather than in
 * `src/delete/`, which imports this module, so the dependency points one way.
 */
export const PREFIX = `delete -`

export type BatchDeleteItem = {
  deploymentId: string
  success: boolean
  environment: string
  environmentUrl?: string
  commentId?: string
  error?: string
  /** Deleted, but a follow-up mutation failed. */
  warning?: string
}

type Outcome =
  | {success: true; warning?: string}
  | {success: false; error: string}

/** The summary row for `deployment`, with what its payload gave, if decoded. */
const batchDeleteRow = (
  deployment: GitHubDeployment,
  outcome: Outcome,
  payload?: {url: string; commentId?: string | undefined}
): BatchDeleteItem => {
  assert.ok(deployment.node_id.length > 0)
  // A failed row must say why: the summary's Error column is its only trace.
  assert.ok(outcome.success || outcome.error.length > 0)
  return {
    deploymentId: deployment.node_id,
    environment: deployment.environment,
    ...(payload && {environmentUrl: payload.url, commentId: payload.commentId}),
    ...outcome
  }
}

/** The dashboard page the inactive status links, on the payload's product. */
const batchDeleteLogUrl = (payload: DecodedPayload): string => {
  assert.ok(payload.cloudflare.accountId.length > 0)
  const logUrl =
    payload.product === 'pages'
      ? getCloudflareLogEndpoint(payload.cloudflare)
      : getWorkersLogEndpoint(payload.cloudflare)
  assert.ok(URL.canParse(logUrl))
  return logUrl
}

/**
 * One GraphQL request that marks the GitHub deployment inactive and deletes
 * it — with its comment when the payload recorded one. Errors are returned,
 * not thrown, so the caller can tell which mutation failed.
 */
const batchDeleteGitHubRequest = Effect.fn('batchDeleteGitHubRequest')(
  function* (deployment: GitHubDeployment, payload: DecodedPayload) {
    const {url, commentId} = payload
    const github = yield* GitHubApi

    const variables = {
      status: deploymentStatusInput({
        deploymentId: deployment.node_id,
        environment: deployment.environment,
        url,
        logUrl: batchDeleteLogUrl(payload),
        state: DeploymentStatusState.Inactive
      }),
      deployment: {id: deployment.node_id}
    }

    if (commentId) {
      return yield* github.request({
        query: DeactivateAndDeleteGitHubDeploymentAndCommentDocument,
        variables: {...variables, comment: {id: commentId}},
        options: {errorThrows: false}
      })
    }
    return yield* github.request({
      query: DeactivateAndDeleteGitHubDeploymentDocument,
      variables,
      options: {errorThrows: false}
    })
  }
)

/**
 * What the response to `batchDeleteGitHubRequest` means for the row, and the
 * `problem` to log when a mutation failed. The request's fields run in order
 * — set the status, delete the deployment, delete the comment — and one
 * failing doesn't stop the next.
 */
const batchDeleteOutcome = ({
  data,
  errors
}: GraphqlResponse): {outcome: Outcome; problem?: string} => {
  // No `data`, or an error without a `path`, means GitHub ran none of the
  // mutations: a rate limit, or a request it rejected as invalid.
  if (!data || errors?.some(error => !error.path)) {
    return {
      outcome: {success: false, error: 'Deleting GitHub deployment failed'},
      problem: 'GitHub ran none of the deployment mutations'
    }
  }

  if (errors?.some(error => error.path?.[0] === 'createDeploymentStatus')) {
    return {
      outcome: {
        success: false,
        error: 'Updating GitHub deployment status failed'
      },
      problem: 'Error updating GitHub deployment status'
    }
  }

  // The status was set; a later mutation (deleting the deployment or its
  // comment) failed. The row succeeds but records it, so the summary says.
  if (errors) {
    return {
      outcome: {
        success: true,
        warning: `Deleting the GitHub deployment or its comment failed: ${formatGraphqlErrors(errors)}`
      },
      problem: 'Error deleting GitHub deployment or its comment'
    }
  }

  // Every mutation ran and none reported an error.
  assert.ok(data)
  assert.equal(errors, undefined)
  return {outcome: {success: true}}
}

/**
 * Deletes the Cloudflare deployment `payload` records, on whichever product.
 * Fails with `CloudflareApiError` when Cloudflare refused.
 */
const batchDeleteCloudflare = (payload: DecodedPayload) => {
  assert.ok(payload.cloudflare.id.length > 0)
  assert.ok(payload.cloudflare.accountId.length > 0)
  switch (payload.product) {
    case 'pages': {
      const {cloudflare, legacy} = payload
      return deleteCloudflareDeployment(cloudflare).pipe(
        Effect.catchReason(
          'CloudflareApiError',
          'ApiErrors',
          (reason, failure) => {
            // A V1 payload's project name came from an input, where a typo
            // gives the same error: only a recorded name is trusted.
            if (legacy || reason.code !== PROJECT_NOT_FOUND_CODE) {
              return Effect.fail(failure)
            }
            warning(
              `Cloudflare Pages project ${cloudflare.projectName} no longer exists, so neither does deployment ${cloudflare.id}`
            )
            return Effect.void
          }
        )
      )
    }
    case 'workers': {
      return deleteWorkersDeployment(payload.cloudflare)
    }
    default: {
      return assert.fail('unknown product')
    }
  }
}

/**
 * Deletes one deployment from Cloudflare and GitHub. Never fails: a failure
 * comes back as a `success: false` row, so the rest still get deleted. The
 * explicit type pins the `never` error channel the `Effect.catch` below gives.
 */
export const batchDelete: (
  deployment: GitHubDeployment
) => Effect.Effect<
  BatchDeleteItem,
  never,
  CloudflareApi | GitHubApi | PayloadV1Inputs
> = Effect.fn('batchDelete')(
  function* (deployment: GitHubDeployment) {
    const payload = yield* getPayload(deployment.payload)

    // Delete the Cloudflare deployment first; GitHub's record follows it.
    const deleted = yield* Effect.result(batchDeleteCloudflare(payload))

    if (Result.isFailure(deleted)) {
      // Include the reason, so a failed delete says why.
      error(
        `Cloudflare Error deleting deployment: ${payload.cloudflare.id} - ${deleted.failure.message}`
      )
      return batchDeleteRow(
        deployment,
        {success: false, error: 'Deleting Cloudflare deployment failed'},
        payload
      )
    }

    // Then mark the GitHub deployment inactive and delete it, with its
    // comment, in one request.
    const response = yield* batchDeleteGitHubRequest(deployment, payload)
    const {outcome, problem} = batchDeleteOutcome(response)
    // A failed row always has something to log about it.
    assert.ok(outcome.success || problem !== undefined)

    if (outcome.success) {
      info(`${PREFIX} GitHub Deployment Deleted: ${deployment.node_id}`)
    }
    if (problem !== undefined) {
      warning(
        `${PREFIX} ${problem}: ${formatGraphqlErrors(response.errors ?? [])}`
      )
    }

    return batchDeleteRow(deployment, outcome, payload)
  },
  (effect, deployment) =>
    Effect.catch(effect, failure => {
      // Any failure lands here — an invalid payload, but also network and API
      // errors — so name the deployment rather than blaming the payload.
      const message = errorMessage(failure)
      warning(
        `${PREFIX} Error deleting deployment ${deployment.node_id}: ${message}`
      )

      return Effect.succeed(
        batchDeleteRow(deployment, {success: false, error: message})
      )
    })
)
