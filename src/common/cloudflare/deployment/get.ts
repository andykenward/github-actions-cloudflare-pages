import assert from 'node:assert/strict'

import * as Effect from 'effect/Effect'

import {GitHubContext} from '@/common/github/context.js'

import type {CloudflareApiEndpoint} from '../api/endpoints.js'
import type {PagesDeployment} from '../types.js'

import {CloudflareApi, WITH_RESPONSE} from '../api/client.js'

/**
 * The URL that follows the deployment's branch: its first alias, or its own
 * URL when Cloudflare lists none.
 */
export const getCloudflareDeploymentAlias = (
  deployment: PagesDeployment
): string => {
  const alias = deployment.aliases?.at(0) ?? deployment.url
  assert.ok(alias.length > 0)
  return alias
}

/** The deployment with `deploymentId`. */
export const getCloudflareDeployment = Effect.fn('getCloudflareDeployment')(
  function* ({
    accountId,
    projectName,
    deploymentId
  }: CloudflareApiEndpoint & {deploymentId: string}) {
    const cloudflare = yield* CloudflareApi

    return yield* cloudflare.result(client =>
      client.pagesDeploymentGetDeploymentInfo(
        accountId,
        projectName,
        deploymentId,
        WITH_RESPONSE
      )
    )
  }
)

/**
 * Find the latest deployment of the commit on `branch` (the `--branch`
 * value) — the fallback when wrangler reports no deployment id. The branch
 * keeps a preview job from taking the production deployment of the same
 * commit. On a re-run for the same commit this can match the previous
 * deployment until Cloudflare lists the new one.
 *
 * Succeeds with `undefined` rather than failing when nothing matches:
 * immediately after wrangler returns, Cloudflare has usually not registered
 * the deployment yet, and that race is an expected, retryable state rather
 * than a failure.
 */
export const findCloudflareLatestDeployment = Effect.fn(
  'findCloudflareLatestDeployment'
)(function* ({
  accountId,
  projectName,
  branch
}: CloudflareApiEndpoint & {branch: string}) {
  const {sha: commitHash} = yield* GitHubContext
  const cloudflare = yield* CloudflareApi

  const deployments = yield* cloudflare.result(client =>
    client.pagesDeploymentGetDeployments(accountId, projectName, WITH_RESPONSE)
  )

  return deployments.find(
    ({deployment_trigger: {metadata}}) =>
      metadata.commit_hash === commitHash && metadata.branch === branch
  )
})
