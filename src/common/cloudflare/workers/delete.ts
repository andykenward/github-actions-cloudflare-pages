import assert from 'node:assert/strict'

import {info, warning} from '@actions/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'

import type {WorkersPreviewDeployment} from '@/common/cloudflare/types.js'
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
 * 2026-12-13). Deleted by hand, or by another row of the same run deleting
 * the Preview.
 */
const DEPLOYMENT_NOT_FOUND_CODE = 10_071
const PREVIEW_NOT_FOUND_CODE = 10_025
const WORKER_NOT_FOUND_CODE = 10_007
const NOT_FOUND_CODES = new Map<number | undefined, string>([
  [DEPLOYMENT_NOT_FOUND_CODE, 'deployment'],
  [PREVIEW_NOT_FOUND_CODE, 'Preview'],
  [WORKER_NOT_FOUND_CODE, 'Worker']
])

/**
 * The most deployments one request lists: Cloudflare's `per_page` maximum,
 * and the most a Preview holds (Cloudflare deletes the oldest past it, per
 * its Previews docs), so a listing of this many is complete. More would mean
 * the documented limit no longer holds, and the Preview is kept. Only `id` is
 * read from the list, whose shape comes from the OpenAPI schema: it hasn't
 * been checked against a live response.
 */
const PREVIEW_DEPLOYMENT_COUNT_MAX = 100

/**
 * The ids of the Workers deployments this run deletes. Unless
 * `DeleteWholePreviews` is set, a Preview is deleted with its deployments
 * only when every one of them is here: the `branch` input can point several
 * branches at one Preview, and their deployments aren't this run's to
 * delete. Empty unless the delete action provides it, so nothing else ever
 * deletes a whole Preview.
 */
export const DeletingDeploymentIds = Context.Reference<ReadonlySet<string>>(
  'github-actions-cloudflare-pages/common/cloudflare/workers/delete/DeletingDeploymentIds',
  {defaultValue: () => new Set()}
)

/**
 * Set by the delete action at `keep-latest: 0`, when every deployment of the
 * branch goes: then a Preview it deploys to goes whole, with any deployment
 * GitHub has no record of and any another branch made through the `branch`
 * input.
 */
export const DeleteWholePreviews = Context.Reference<boolean>(
  'github-actions-cloudflare-pages/common/cloudflare/workers/delete/DeleteWholePreviews',
  {defaultValue: () => false}
)

type WorkersPreviewCloudflare = Extract<
  WorkersCloudflare,
  {environment: 'preview'}
>

/**
 * Deletes the whole Preview, with every deployment in it, when this run
 * deletes all of them (`DeletingDeploymentIds`), or at `keep-latest: 0`
 * (`DeleteWholePreviews`). Otherwise keeps it, with a
 * warning: its latest deployment stays on Cloudflare, but the GitHub record
 * still goes. Only reached for a Preview's latest deployment, which
 * Cloudflare won't delete on its own.
 */
const deleteWorkersDeploymentPreview = Effect.fn(
  'deleteWorkersDeploymentPreview'
)(function* ({id, accountId, workerName, previewId}: WorkersPreviewCloudflare) {
  const cloudflare = yield* CloudflareApi
  const deleting = yield* DeletingDeploymentIds
  const deleteWhole = yield* DeleteWholePreviews
  assert.ok(id.length > 0)
  const listed = yield* cloudflare.result(client =>
    client.workersPreviewsDeploymentsList(accountId, workerName, previewId, {
      params: {per_page: PREVIEW_DEPLOYMENT_COUNT_MAX},
      ...WITH_RESPONSE
    })
  )
  const others = listed.filter(
    (deployment: WorkersPreviewDeployment) => !deleting.has(deployment.id)
  )
  if (
    listed.length > PREVIEW_DEPLOYMENT_COUNT_MAX ||
    (!deleteWhole && others.length > 0)
  ) {
    warning(
      `Cloudflare Workers Preview ${previewId} kept: it has deployments this run doesn't delete, so its latest, ${id}, stays on Cloudflare`
    )
    return
  }
  yield* cloudflare.success(client =>
    client.workersPreviewsDelete(accountId, workerName, previewId, {
      params: {force: true},
      ...WITH_RESPONSE
    })
  )
  info(`Cloudflare Workers Preview deleted, with its deployments: ${previewId}`)
})

/**
 * Deletes the Workers deployment a payload records. Succeeds once it is gone
 * — including when Cloudflare says it, its Preview or its Worker no longer
 * exists — and fails with `CloudflareApiError` otherwise. A production
 * version is never touched: it may be live, and older ones are what a
 * rollback needs, so only its GitHub record goes.
 */
export const deleteWorkersDeployment = Effect.fn('deleteWorkersDeployment')(
  function* (deployment: WorkersCloudflare) {
    if (deployment.environment === 'production') {
      info(`Cloudflare Workers production version kept: ${deployment.id}`)
      return
    }
    const {id, accountId, workerName, previewId} = deployment
    const cloudflare = yield* CloudflareApi

    yield* cloudflare
      .success(client =>
        client.workersPreviewsDeploymentsDelete(
          accountId,
          workerName,
          previewId,
          id,
          WITH_RESPONSE
        )
      )
      .pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            info(`Cloudflare Workers preview deployment deleted: ${id}`)
          })
        ),
        Effect.catchReason(
          'CloudflareApiError',
          'ApiErrors',
          (reason, failure) =>
            reason.code === ACTIVE_DEPLOYMENT_CODE
              ? deleteWorkersDeploymentPreview(deployment)
              : Effect.fail(failure)
        )
      )
  },
  (effect, {id}) =>
    Effect.catchReason(
      effect,
      'CloudflareApiError',
      'ApiErrors',
      (reason, failure) => {
        const gone = NOT_FOUND_CODES.get(reason.code)
        if (gone === undefined) {
          return Effect.fail(failure)
        }
        warning(
          `Cloudflare Workers ${gone} no longer exists, so neither does deployment ${id}`
        )
        return Effect.void
      }
    )
)
