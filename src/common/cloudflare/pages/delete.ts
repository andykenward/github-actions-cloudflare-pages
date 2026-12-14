import {info, warning} from '@actions/core'
import * as Effect from 'effect/Effect'

import type {DeleteOutcome} from '../delete-outcome.js'

import {CloudflareApi, WITH_RESPONSE} from '../api/client.js'

/** A Pages project keeps nothing back, so its record always goes. */
const DELETED: DeleteOutcome = 'delete-record'

/**
 * Cloudflare's "deployment does not exist" code. Treated as success: the
 * deployment may have been deleted manually already.
 *
 * ```json
 * {
 *   "code": 8000009,
 *   "message": "The deployment ID you have specified does not exist. Update the deployment ID and try again. "
 * }
 * ```
 */
const DEPLOYMENT_NOT_FOUND_CODE = 8_000_009

/**
 * Cloudflare's "project does not exist" code, sent with HTTP 404. Once a Pages
 * project is deleted, so are all its deployments.
 */
const PROJECT_NOT_FOUND_CODE = 8_000_007

/**
 * Deletes the deployment. Succeeds once it is gone — including when Cloudflare
 * says it never existed, or, with `projectGoneIsDeleted`, that its project
 * doesn't — and fails with `CloudflareApiError` otherwise; the caller decides
 * what a failed delete means.
 */
export const deletePagesDeployment = Effect.fn('deletePagesDeployment')(
  function* (
    {
      id,
      accountId,
      projectName
    }: {
      /** The Cloudflare deployment id. */
      id: string
      accountId: string
      projectName: string
    },
    // Read by the pipe argument below.
    _options: {projectGoneIsDeleted: boolean}
  ) {
    const cloudflare = yield* CloudflareApi

    yield* cloudflare.success(client =>
      client.pagesDeploymentDeleteDeployment(accountId, projectName, id, {
        params: {force: true},
        ...WITH_RESPONSE
      })
    )

    info(`Cloudflare Deployment Deleted: ${id}`)
    return DELETED
  },
  (effect, {id, projectName}, {projectGoneIsDeleted}) =>
    Effect.catchReason(
      effect,
      'CloudflareApiError',
      'ApiErrors',
      (reason, failure) => {
        if (reason.code === DEPLOYMENT_NOT_FOUND_CODE) {
          warning(
            `Cloudflare Deployment might have been deleted already: ${id}`
          )
          return Effect.succeed(DELETED)
        }
        // A project name read from an input (legacy payloads) may be a typo,
        // which gives this same error, so only an embedded name is trusted.
        if (projectGoneIsDeleted && reason.code === PROJECT_NOT_FOUND_CODE) {
          warning(
            `Cloudflare Pages project ${projectName} no longer exists, so neither does deployment ${id}`
          )
          return Effect.succeed(DELETED)
        }
        return Effect.fail(failure)
      }
    )
)
