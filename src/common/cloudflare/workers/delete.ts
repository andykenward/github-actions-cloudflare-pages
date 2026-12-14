import assert from 'node:assert/strict'

import {info, warning} from '@actions/core'
import * as Effect from 'effect/Effect'

import type {WorkersCloudflare} from '@/common/github/deployment/types.js'

import type {CloudflareApiError} from '../api/error.js'
import type {DeleteOutcome} from '../delete-outcome.js'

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
 * A listing over it is Cloudflare ignoring `per_page`, not a bug here, so it
 * keeps the Preview too rather than failing the run.
 */
const PREVIEW_DEPLOYMENTS_MAX = 100

/** How many Previews are listed and deleted at once, as rows are. */
const PREVIEW_CONCURRENCY = 5

/** A Workers Preview, as a preview payload names it. */
export type WorkersPreview = Pick<
  Extract<WorkersCloudflare, {environment: 'preview'}>,
  'accountId' | 'workerName' | 'previewId'
>

/** The key `WorkersPreviewPlan` holds a Preview under. */
export const workersPreviewKey = ({
  accountId,
  workerName,
  previewId
}: WorkersPreview): string => `${accountId}/${workerName}/${previewId}`

/**
 * What this run already did with each of its Previews, by
 * `workersPreviewKey`: deleted it whole (`'delete-record'`: its deployments
 * need no delete of their own), or kept it (`'keep-record'`: its latest
 * deployment stays). A Preview it couldn't decide on is absent, and its
 * deployments are deleted one by one.
 */
export type WorkersPreviewPlan = ReadonlyMap<string, DeleteOutcome>

/**
 * Deletes `preview` when every deployment it holds is one this run deletes
 * (`deleting`). Otherwise the Preview is kept: it holds a deployment of
 * another branch, environment or run, or one made by hand, which deleting the
 * Preview would take with it.
 *
 * Cloudflare has no conditional delete, so a deploy to the same Preview
 * between the listing and the delete is deleted too. The listing is the last
 * request before the delete, which keeps that window to one round trip.
 */
const deleteWorkersPreview = Effect.fn('deleteWorkersPreview')(function* (
  {accountId, workerName, previewId}: WorkersPreview,
  deleting: ReadonlySet<string>
) {
  assert.ok(previewId.length > 0)
  assert.ok(deleting.size > 0, 'The run deletes a Workers deployment')
  const cloudflare = yield* CloudflareApi

  const listed = yield* cloudflare.result(client =>
    client.workersPreviewsDeploymentsList(accountId, workerName, previewId, {
      params: {per_page: PREVIEW_DEPLOYMENTS_MAX},
      ...WITH_RESPONSE
    })
  )
  const others = listed.filter(deployment => !deleting.has(deployment.id))
  if (others.length > 0) {
    info(
      `Cloudflare Workers Preview kept, as it holds deployments this run doesn't delete: ${previewId} (${others.map(deployment => deployment.id).join(', ')})`
    )
    return 'keep-record' as const
  }
  if (listed.length >= PREVIEW_DEPLOYMENTS_MAX) {
    info(
      `Cloudflare Workers Preview kept, as it holds ${PREVIEW_DEPLOYMENTS_MAX} or more deployments, more than one listing can check: ${previewId}`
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
    `Cloudflare Workers Preview deleted, with every deployment in it: ${previewId}`
  )
  return 'delete-record' as const
})

/**
 * Lists and, where it can, deletes each Preview the run's preview
 * deployments belong to, before any row: a Preview deleted whole takes its
 * deployments with it, so they need no DELETE of their own (each would only
 * 404 once it was gone). A Preview already gone counts as deleted; one that
 * fails is left out of the plan, so its rows fall back to one delete each.
 */
export const planWorkersPreviews = Effect.fn('planWorkersPreviews')(function* (
  previews: ReadonlyArray<WorkersPreview>,
  deleting: ReadonlySet<string>
): Effect.fn.Return<WorkersPreviewPlan, never, CloudflareApi> {
  // oxlint-disable-next-line unicorn/no-array-for-each
  const planned = yield* Effect.forEach(
    previews,
    preview =>
      deleteWorkersPreview(preview, deleting).pipe(
        Effect.catchReason(
          'CloudflareApiError',
          'ApiErrors',
          (reason, failure) => {
            const gone =
              reason.code === PREVIEW_NOT_FOUND_CODE ||
              reason.code === WORKER_NOT_FOUND_CODE
            if (gone) {
              warning(
                `Cloudflare Workers Preview no longer exists, so neither do its deployments: ${preview.previewId}`
              )
            }
            return gone
              ? Effect.succeed<DeleteOutcome>('delete-record')
              : Effect.fail(failure)
          }
        ),
        Effect.map(outcome => [[workersPreviewKey(preview), outcome] as const]),
        Effect.catchTag('CloudflareApiError', error => {
          warning(
            `Cloudflare Workers Preview ${preview.previewId} could not be checked, so its deployments are deleted one by one: ${error.message}`
          )
          return Effect.succeed([])
        })
      ),
    {concurrency: PREVIEW_CONCURRENCY}
  )
  const plan = new Map(planned.flat())
  assert.ok(plan.size <= previews.length)
  return plan
})

/**
 * The outcome for a Preview's latest deployment, which Cloudflare won't
 * delete alone: a Preview the plan kept stays; one it couldn't decide on is
 * decided now.
 */
const deleteWorkersDeploymentLatest = (
  deployment: WorkersPreview,
  deleting: ReadonlySet<string>,
  planned: DeleteOutcome | undefined
): Effect.Effect<DeleteOutcome, CloudflareApiError, CloudflareApi> => {
  assert.ok(planned !== 'delete-record', 'A deleted Preview has no deletes')
  return planned === 'keep-record'
    ? Effect.succeed(planned)
    : deleteWorkersPreview(deployment, deleting)
}

/**
 * Deletes one Workers deployment the payload records. Production is never
 * touched: the version may be live, and older ones are what a rollback needs,
 * so only the GitHub record goes. A preview deployment whose Preview the run
 * deleted whole (`previews`, from `planWorkersPreviews`) is already gone.
 * Else it is deleted; when it is its Preview's latest, which Cloudflare won't
 * delete alone, the Preview and the GitHub record are both kept — or, for a
 * Preview the plan couldn't decide on, the whole Preview is deleted if every
 * deployment in it is one this run deletes (`deleting`, the Cloudflare ids
 * of the run's Workers deployments).
 */
export const deleteWorkersDeployment = Effect.fn('deleteWorkersDeployment')(
  function* (
    deployment: WorkersCloudflare,
    deleting: ReadonlySet<string>,
    previews: WorkersPreviewPlan
  ): Effect.fn.Return<DeleteOutcome, CloudflareApiError, CloudflareApi> {
    if (deployment.environment === 'production') {
      info(`Cloudflare Workers production version kept: ${deployment.id}`)
      return 'delete-record'
    }
    const {id, accountId, workerName, previewId} = deployment
    assert.ok(id.length > 0)
    assert.ok(previewId.length > 0)
    const planned = previews.get(workersPreviewKey(deployment))
    if (planned === 'delete-record') {
      info(
        `Cloudflare Workers preview deployment deleted with its Preview: ${id}`
      )
      return 'delete-record'
    }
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
        Effect.map((): DeleteOutcome => {
          info(`Cloudflare Workers preview deployment deleted: ${id}`)
          return 'delete-record'
        }),
        Effect.catchReason(
          'CloudflareApiError',
          'ApiErrors',
          (reason, failure) =>
            reason.code === ACTIVE_DEPLOYMENT_CODE
              ? deleteWorkersDeploymentLatest(deployment, deleting, planned)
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
        return Effect.succeed<DeleteOutcome>('delete-record')
      }
    )
)
