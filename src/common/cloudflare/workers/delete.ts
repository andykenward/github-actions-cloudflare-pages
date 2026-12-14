import assert from 'node:assert/strict'

import {info, warning} from '@actions/core'
import * as Effect from 'effect/Effect'

import type {WorkersCloudflare} from '@/common/github/deployment/types.js'

import type {CloudflareApiError} from '../api/error.js'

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
 * The most deployments one listing of a Preview returns (Cloudflare's
 * `per_page` limit). A Preview with this many may hold more, so it is kept.
 */
const PREVIEW_DEPLOYMENTS_MAX = 100

/**
 * Whether the deployment's GitHub record goes too. It stays only when its
 * Preview is kept, so a later run can delete them both.
 */
export type WorkersDeleteOutcome = 'delete-record' | 'keep-record'

/**
 * Deletes the Preview `id` is the latest of, when every deployment it holds
 * is one this run deletes (`deleting`). Otherwise the Preview is kept: it
 * holds a deployment of another branch, environment or run, or one made by
 * hand, which deleting the Preview would take with it.
 *
 * Cloudflare has no conditional delete, so a deploy to the same Preview
 * between the listing and the delete is deleted too. The listing is the last
 * request before the delete, which keeps that window to one round trip.
 */
const deleteWorkersPreview = Effect.fn('deleteWorkersPreview')(function* (
  {
    id,
    accountId,
    workerName,
    previewId
  }: Extract<WorkersCloudflare, {environment: 'preview'}>,
  deleting: ReadonlySet<string>
) {
  assert.ok(deleting.has(id), 'The deployment being deleted is in the run')
  const cloudflare = yield* CloudflareApi

  const listed = yield* cloudflare.result(client =>
    client.workersPreviewsDeploymentsList(accountId, workerName, previewId, {
      params: {per_page: PREVIEW_DEPLOYMENTS_MAX},
      ...WITH_RESPONSE
    })
  )
  assert.ok(listed.length <= PREVIEW_DEPLOYMENTS_MAX)
  const others = listed.filter(deployment => !deleting.has(deployment.id))
  if (others.length > 0 || listed.length === PREVIEW_DEPLOYMENTS_MAX) {
    info(
      `Cloudflare Workers Preview kept, as it holds deployments this run doesn't delete: ${previewId} (${others.map(deployment => deployment.id).join(', ') || `${PREVIEW_DEPLOYMENTS_MAX} or more`})`
    )
    return 'keep-record' as const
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
  return 'delete-record' as const
})

/**
 * Deletes one Workers deployment the payload records. Production is never
 * touched: the version may be live, and older ones are what a rollback needs,
 * so only the GitHub record goes. A preview deployment is deleted; when it is
 * its Preview's latest, which Cloudflare won't delete alone, the whole Preview
 * is, if every deployment in it is one this run deletes (`deleting`, the
 * Cloudflare ids of the run's Workers deployments). Else the Preview and the
 * GitHub record are both kept.
 */
export const deleteWorkersDeployment = Effect.fn('deleteWorkersDeployment')(
  function* (
    deployment: WorkersCloudflare,
    deleting: ReadonlySet<string>
  ): Effect.fn.Return<WorkersDeleteOutcome, CloudflareApiError, CloudflareApi> {
    if (deployment.environment === 'production') {
      info(`Cloudflare Workers production version kept: ${deployment.id}`)
      return 'delete-record'
    }
    const {id, accountId, workerName, previewId} = deployment
    assert.ok(id.length > 0)
    assert.ok(previewId.length > 0)
    const cloudflare = yield* CloudflareApi

    return yield* cloudflare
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
        Effect.map((): WorkersDeleteOutcome => {
          info(`Cloudflare Workers preview deployment deleted: ${id}`)
          return 'delete-record'
        }),
        Effect.catchReason(
          'CloudflareApiError',
          'ApiErrors',
          (reason, failure) =>
            reason.code === ACTIVE_DEPLOYMENT_CODE
              ? deleteWorkersPreview(deployment, deleting)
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
        const gone =
          reason.code === undefined
            ? undefined
            : NOT_FOUND_CODES.get(reason.code)
        if (gone === undefined) {
          return Effect.fail(failure)
        }
        warning(
          `Cloudflare Workers ${gone} no longer exists, so neither does deployment ${id}`
        )
        return Effect.succeed<WorkersDeleteOutcome>('delete-record')
      }
    )
)
