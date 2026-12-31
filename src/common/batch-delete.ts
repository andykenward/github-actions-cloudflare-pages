import assert from 'node:assert/strict'

import {error, info, warning} from '@actions/core'
import * as Effect from 'effect/Effect'
import * as Result from 'effect/Result'

import type {DeactivateAndDeleteGitHubDeploymentAndCommentMutation} from '@/gql/graphql.js'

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
import {getPayload, payloadDetails} from './github/deployment/payload.js'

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
  /** Deleted, but its comment is still there, or GitHub can't find it. */
  warning?: string
}

type Outcome =
  | {success: true; warning?: string}
  | {success: false; error: string}

/** Without `deleteIssueComment` when the payload recorded no comment. */
type BatchDeleteData =
  Partial<DeactivateAndDeleteGitHubDeploymentAndCommentMutation>

const COMMENT_NOT_FOUND =
  "The comment is already gone, or github-token can't see it"

export const batchDeleteRow = (
  deployment: GitHubDeployment,
  outcome: Outcome
): BatchDeleteItem => {
  const details = payloadDetails(deployment.payload)
  return {
    deploymentId: deployment.node_id,
    environment: deployment.environment,
    ...(details && {environmentUrl: details.url, commentId: details.commentId}),
    ...outcome
  }
}

const batchDeleteLogUrl = (payload: DecodedPayload): string =>
  payload.product === 'pages'
    ? getCloudflareLogEndpoint(payload.cloudflare)
    : getWorkersLogEndpoint(payload.cloudflare)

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
 * What the reply to `batchDeleteGitHubRequest` means for the row. The
 * request's fields run in order — set the status, delete the deployment,
 * delete the comment — and one failing doesn't stop the next, so each deletion
 * is read on its own. A rate limit or an invalid request has no data at all:
 * everything is left.
 *
 * NOT_FOUND can mean gone, or hidden from the token. The run has just listed
 * the deployment with this token, so there it means that another run got there
 * first. It never read the comment, so the row says both.
 *
 * Only the deployment decides the row: it's what a re-run would find, so a
 * comment left alone is a warning, and a status that wasn't set is nothing
 * once the deployment is gone.
 */
const batchDeleteOutcome = (
  {data, errors = []}: GraphqlResponse<BatchDeleteData>,
  hasComment: boolean
): Outcome => {
  const isNotFound = (field: keyof BatchDeleteData): boolean =>
    errors.some(({type, path}) => type === 'NOT_FOUND' && path?.[0] === field)
  const reason = (text: string): string =>
    `${text}: ${formatGraphqlErrors(errors)}`

  const isDeploymentGone =
    Boolean(data?.deleteDeployment) || isNotFound('deleteDeployment')
  const isCommentNotFound = isNotFound('deleteIssueComment')
  const isCommentLeft =
    hasComment && !data?.deleteIssueComment && !isCommentNotFound

  if (!isDeploymentGone) {
    const left = isCommentLeft
      ? 'Still on GitHub: the deployment and its comment'
      : 'Still on GitHub: the deployment'
    return {
      success: false,
      error: reason(isCommentNotFound ? `${left}. ${COMMENT_NOT_FOUND}` : left)
    }
  }
  if (isCommentLeft) {
    return {success: true, warning: reason('Still on GitHub: the comment')}
  }
  return isCommentNotFound
    ? {success: true, warning: reason(COMMENT_NOT_FOUND)}
    : {success: true}
}

const batchDeleteCloudflare = (payload: DecodedPayload) => {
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

    // Cloudflare first: GitHub's record is how a later run finds the
    // deployment, so it has to outlive a failed delete.
    const deleted = yield* Effect.result(batchDeleteCloudflare(payload))

    if (Result.isFailure(deleted)) {
      error(
        `Cloudflare Error deleting deployment: ${payload.cloudflare.id} - ${deleted.failure.message}`
      )
      return batchDeleteRow(deployment, {
        success: false,
        error: 'Deleting Cloudflare deployment failed'
      })
    }

    const response = yield* batchDeleteGitHubRequest(deployment, payload)
    const outcome = batchDeleteOutcome(response, Boolean(payload.commentId))

    if (outcome.success) {
      info(`${PREFIX} GitHub Deployment Deleted: ${deployment.node_id}`)
    }
    // Every error is logged, even one that left nothing behind.
    if (response.errors) {
      warning(
        `${PREFIX} GitHub reported errors deleting deployment ${deployment.node_id}: ${formatGraphqlErrors(response.errors)}`
      )
    }

    return batchDeleteRow(deployment, outcome)
  },
  (effect, deployment) =>
    Effect.catch(effect, failure => {
      // Any failure lands here — an invalid payload, a missing input, but also
      // network and API errors — so name the deployment rather than blaming
      // the payload.
      const message = errorMessage(failure)
      warning(
        `${PREFIX} Error deleting deployment ${deployment.node_id}: ${message}`
      )

      return Effect.succeed(
        batchDeleteRow(deployment, {success: false, error: message})
      )
    })
)
