import {info, warning} from '@actions/core'
import * as Effect from 'effect/Effect'

import {CloudflareApi, WITH_RESPONSE} from '../api/client.js'

/**
 * Cloudflare's "deployment does not exist" code. A delete treats it as
 * success: the deployment may have been deleted manually already.
 *
 * ```json
 * {
 *   "code": 8000009,
 *   "message": "The deployment ID you have specified does not exist. Update the deployment ID and try again. "
 * }
 * ```
 */
export const DEPLOYMENT_NOT_FOUND_CODE = 8_000_009

/**
 * Cloudflare's "project does not exist" code, with HTTP 404: the project was
 * deleted, taking its deployments with it — the usual last step of moving a
 * site to Workers. Only the caller knows whether to trust it: a project name
 * from an input gives the same error for a typo.
 */
export const PROJECT_NOT_FOUND_CODE = 8_000_007

/**
 * Deletes the deployment. Succeeds once it is gone — including when Cloudflare
 * says it never existed — and fails with `CloudflareApiError` otherwise; the
 * caller decides what a failed delete means.
 */
export const deleteCloudflareDeployment = Effect.fn(
  'deleteCloudflareDeployment'
)(
  function* ({
    id,
    accountId,
    projectName
  }: {
    /** The Cloudflare deployment id. */
    id: string
    accountId: string
    projectName: string
  }) {
    const cloudflare = yield* CloudflareApi

    yield* cloudflare.success(client =>
      client.pagesDeploymentDeleteDeployment(accountId, projectName, id, {
        params: {force: true},
        ...WITH_RESPONSE
      })
    )

    info(`Cloudflare Deployment Deleted: ${id}`)
  },
  (effect, {id}) =>
    Effect.catchReason(
      effect,
      'CloudflareApiError',
      'ApiErrors',
      (reason, failure) => {
        if (reason.code !== DEPLOYMENT_NOT_FOUND_CODE) {
          return Effect.fail(failure)
        }
        warning(`Cloudflare Deployment might have been deleted already: ${id}`)
        return Effect.void
      }
    )
)
