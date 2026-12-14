import assert from 'node:assert/strict'

import {info, warning} from '@actions/core'
import * as Effect from 'effect/Effect'

import type {WorkersCloudflare} from '@/common/github/deployment/types.js'

import {CloudflareApi, WITH_RESPONSE} from '../api/client.js'

/**
 * Cloudflare won't delete a Preview's latest deployment on its own: HTTP 409
 * "Actively deployed versions cannot be deleted" (checked live 2026-12-13).
 */
const ACTIVE_DEPLOYMENT_CODE = 10_339

/**
 * The codes, each with HTTP 404, that mean there is nothing left to delete:
 * the deployment, its Preview, or its whole Worker is gone (checked live
 * 2026-12-13). Deleted by hand, or by another row of the same run.
 */
const DEPLOYMENT_NOT_FOUND_CODE = 10_071
const PREVIEW_NOT_FOUND_CODE = 10_025
const WORKER_NOT_FOUND_CODE = 10_007
const NOT_FOUND_CODES = new Map([
  [DEPLOYMENT_NOT_FOUND_CODE, 'deployment'],
  [PREVIEW_NOT_FOUND_CODE, 'Preview'],
  [WORKER_NOT_FOUND_CODE, 'Worker']
])

/**
 * Deletes one Workers deployment the payload records. Production is never
 * touched: the version may be live, and older ones are what a rollback needs,
 * so only the GitHub record goes. A preview deployment is deleted; when it is
 * its Preview's latest, which Cloudflare won't delete alone, the whole Preview
 * is. The delete action only selects a latest one once every newer
 * deployment of that Preview is selected too, so nothing it keeps goes.
 */
export const deleteWorkersDeployment = Effect.fn('deleteWorkersDeployment')(
  function* (deployment: WorkersCloudflare) {
    if (deployment.environment === 'production') {
      info(`Cloudflare Workers production version kept: ${deployment.id}`)
      return
    }
    const {id, accountId, workerName, previewId} = deployment
    assert.ok(id.length > 0)
    assert.ok(previewId.length > 0)
    const cloudflare = yield* CloudflareApi

    const deleted = yield* Effect.result(
      cloudflare.success(client =>
        client.workersPreviewsDeploymentsDelete(
          accountId,
          workerName,
          previewId,
          id,
          WITH_RESPONSE
        )
      )
    )
    if (deleted._tag === 'Success') {
      info(`Cloudflare Workers preview deployment deleted: ${id}`)
      return
    }
    const {reason} = deleted.failure
    if (reason._tag !== 'ApiErrors' || reason.code !== ACTIVE_DEPLOYMENT_CODE) {
      return yield* Effect.fail(deleted.failure)
    }

    yield* cloudflare.success(client =>
      client.workersPreviewsDelete(
        accountId,
        workerName,
        previewId,
        WITH_RESPONSE
      )
    )
    info(
      `Cloudflare Workers Preview deleted, as ${id} was its latest deployment: ${previewId}`
    )
  },
  (effect, {id}) =>
    Effect.catch(effect, failure => {
      const code =
        failure.reason._tag === 'ApiErrors' ? failure.reason.code : undefined
      const gone = code === undefined ? undefined : NOT_FOUND_CODES.get(code)
      if (gone === undefined) {
        return Effect.fail(failure)
      }
      warning(
        `Cloudflare Workers ${gone} no longer exists, so neither does deployment ${id}`
      )
      return Effect.void
    })
)
