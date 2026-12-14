import assert from 'node:assert/strict'

import {debug, info, warning} from '@actions/core'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'

import type {BatchDeleteItem} from '@/common/batch-delete.js'
import type {GitHubDeployment} from '@/common/github/deployment/get.js'
import type {Product} from '@/common/github/deployment/payload.js'
import type {Summary} from '@/common/summary.js'

import {batchDelete, PREFIX} from '@/common/batch-delete.js'
import {DeletingDeploymentIds} from '@/common/cloudflare/workers/delete.js'
import {errorMessage} from '@/common/errors.js'
import {GitHubRestApi} from '@/common/github/api/paginate.js'
import {getGitHubDeployments} from '@/common/github/deployment/get.js'
import {
  payloadProduct,
  workersDeploymentId
} from '@/common/github/deployment/payload.js'
import {code, escapeHtml, headerRow, link} from '@/common/html.js'
import {PayloadV1Inputs} from '@/common/inputs.js'
import {CommonLayer} from '@/common/layer.js'
import {writeSummary} from '@/common/summary.js'

import {DeleteInputs} from './inputs.js'

/**
 * Bounds the fan-out: each deletion is one Cloudflare DELETE and one GitHub
 * GraphQL request, so this many run at once on a busy repository.
 */
const DELETE_CONCURRENCY = 5

/**
 * The most deployments one run deletes. Each is one Cloudflare and one GitHub
 * request, and GitHub's GraphQL budget is 5 000 points an hour; a run that
 * hits the cap says so and the next run continues.
 */
const DELETE_COUNT_MAX = 500

const HEADING = 'andykenward/github-actions-cloudflare-pages'

/** See the note on `DeployError` in `src/common/deploy.ts`. */
// oxlint-disable-next-line unicorn/throw-new-error
class DeleteError extends Schema.TaggedError<
  DeleteError,
  {readonly brand: unique symbol}
>()('DeleteError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect())
}) {
  static readonly from = (cause: unknown): DeleteError =>
    new DeleteError({
      message: `${PREFIX} Error deleting deployments: ${errorMessage(cause)}`,
      cause
    })
}

/** Writes the job summary under the action's heading. */
const writeDeleteSummary = (build: (summary: Summary) => Summary) =>
  writeSummary(
    summary => build(summary.addHeading(HEADING).addBreak()),
    DeleteError.from
  )

/** The summary table of every deletion attempted, one row each. */
const deletedSummary =
  (rows: ReadonlyArray<BatchDeleteItem>) =>
  (summary: Summary): Summary =>
    summary
      .addHeading('Deleted Deployments')
      .addBreak()
      .addTable([
        headerRow(
          'GitHub Deployment Id',
          'Success',
          'Environment',
          'Environment Url',
          'Comment Id',
          'Error'
        ),
        ...rows.map(value => [
          escapeHtml(value.deploymentId),
          value.success ? '✅' : '❌',
          escapeHtml(value.environment),
          value.environmentUrl
            ? link(value.environmentUrl, code(value.environmentUrl))
            : '',
          escapeHtml(value.commentId ?? ''),
          escapeHtml(value.error ?? value.warning ?? '')
        ])
      ])

/**
 * Which of the `listed` deployments (newest first) this run deletes: those
 * of `product` (both when `undefined`), all but the newest `keepLatest` of
 * each product, and of those only the oldest `DELETE_COUNT_MAX`, so repeated
 * runs converge on `keepLatest`. `remainingCount` is how many were
 * eligible before that cap.
 *
 * Counting each product apart matters on the default branch, where
 * `keep-latest` is the only cleanup: Workers deploys never push out the live
 * Pages deployment, nor the reverse.
 */
const runDeploymentsToDelete = (
  listed: ReadonlyArray<GitHubDeployment>,
  keepLatest: number,
  product: Product | undefined
): {toDelete: ReadonlyArray<GitHubDeployment>; remainingCount: number} => {
  assert.ok(keepLatest >= 0)
  const seenCount: Record<Product, number> = {pages: 0, workers: 0}
  const remaining = listed.filter(deployment => {
    const listedProduct = payloadProduct(deployment.payload)
    seenCount[listedProduct] += 1
    return (
      seenCount[listedProduct] > keepLatest &&
      (product === undefined || listedProduct === product)
    )
  })
  const toDelete = remaining.slice(-DELETE_COUNT_MAX)
  assert.ok(remaining.length <= listed.length)
  assert.ok(toDelete.length <= DELETE_COUNT_MAX)
  return {toDelete, remainingCount: remaining.length}
}

/**
 * Every service `run` needs, built from the action inputs and runner env.
 * `GitHubRestApi` takes its inputs from `CommonLayer`, which stays exposed.
 */
export const DeleteLayer = Layer.mergeAll(
  GitHubRestApi.layer.pipe(Layer.provideMerge(CommonLayer)),
  DeleteInputs.layer,
  PayloadV1Inputs.layer
)

/**
 * List, select, delete, summarise, then fail if any deletion did. See the note
 * on `run` in `src/deploy/main.ts` on why this is an Effect value.
 */
export const run = Effect.gen(function* () {
  const {keepLatest, gitHubEnvironment, cloudflareProduct} = yield* DeleteInputs

  const deploymentsListed = yield* getGitHubDeployments({
    environment: gitHubEnvironment
  })

  if (deploymentsListed.length > 0 && keepLatest) {
    info(
      `${PREFIX} Keeping latest ${keepLatest} deployments of each Cloudflare product`
    )
  }
  const {toDelete, remainingCount} = runDeploymentsToDelete(
    deploymentsListed,
    keepLatest,
    cloudflareProduct
  )

  if (remainingCount > DELETE_COUNT_MAX) {
    warning(
      `${PREFIX} Deleting the oldest ${DELETE_COUNT_MAX} of ${remainingCount} deployments; re-run to delete the rest`
    )
  }

  if (toDelete.length === 0) {
    info(`${PREFIX} No deployments to delete`)

    yield* writeDeleteSummary(summary =>
      summary.addTable([['No deployments to delete']])
    )
    return
  }

  // `unicorn/no-array-for-each` matches on the name; this is Effect's
  // bounded-concurrency combinator, not `Array#forEach`.
  // oxlint-disable-next-line unicorn/no-array-for-each
  const rows = yield* Effect.forEach(
    toDelete,
    deployment => batchDelete(deployment),
    {concurrency: DELETE_CONCURRENCY}
  ).pipe(
    Effect.provideService(
      DeletingDeploymentIds,
      new Set(
        toDelete.flatMap(({payload}) => workersDeploymentId(payload) ?? [])
      )
    )
  )

  assert.equal(rows.length, toDelete.length)
  debug(`${PREFIX} Deleted deployments: ${JSON.stringify(rows)}`)

  yield* writeDeleteSummary(deletedSummary(rows))

  /**
   * `batchDelete` reports per-deployment failures as rows rather than
   * failing, so the rest still get deleted. Fail the step once the summary is
   * written, so it still lists every row.
   */
  const failedCount = rows.filter(row => !row.success).length
  if (failedCount > 0) {
    return yield* new DeleteError({
      message: `${PREFIX} ${failedCount} of ${rows.length} deployments failed to delete; see the job summary for details`
    })
  }
})
