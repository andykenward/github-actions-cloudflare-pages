import assert from 'node:assert/strict'

import {info, warning} from '@actions/core'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Ref from 'effect/Ref'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'

import type {BatchDeleteItem} from '@/common/batch-delete.js'
import type {GitHubDeployment} from '@/common/github/deployment/get.js'
import type {Product} from '@/common/github/deployment/payload.js'
import type {Summary} from '@/common/summary.js'

import {batchDelete, batchDeleteRow, PREFIX} from '@/common/batch-delete.js'
import {
  DeleteWholePreviews,
  DeletingDeploymentIds
} from '@/common/cloudflare/workers/delete.js'
import {errorMessage} from '@/common/errors.js'
import {
  formatGraphqlErrors,
  GitHubApi,
  GitHubApiError
} from '@/common/github/api/client.js'
import {GitHubRestApi} from '@/common/github/api/paginate.js'
import {GitHubContext} from '@/common/github/context.js'
import {getGitHubDeployments} from '@/common/github/deployment/get.js'
import {
  isMalformedPayload,
  payloadProduct,
  workersDeploymentId
} from '@/common/github/deployment/payload.js'
import {isForkEvent} from '@/common/github/workflow-event/fork.js'
import {code, escapeHtml, headerRow, link} from '@/common/html.js'
import {PayloadV1Inputs} from '@/common/inputs.js'
import {CommonLayer} from '@/common/layer.js'
import {writeSummary} from '@/common/summary.js'

import {DeleteInputs} from './inputs.js'

/**
 * Bounds the fan-out: each deletion is one Cloudflare DELETE and one GitHub
 * GraphQL request, so this many run at once on a busy repository. Their
 * GitHub requests still go one at a time (`runPacedGitHubApi`).
 */
const DELETE_CONCURRENCY = 5

/**
 * GitHub asks clients to "pause at least 1 second between mutative requests
 * and avoid concurrent requests", or risk its secondary rate limit.
 */
const GITHUB_DELETION_INTERVAL_SECONDS = 1

/**
 * GitHub answers a deletion in about a second. One that never answers would
 * hold the others' turn until `fetch` gives up, after 5 minutes.
 */
const GITHUB_REPLY_TIMEOUT_SECONDS = 30
const GITHUB_REPLY_TIMEOUT = Duration.seconds(GITHUB_REPLY_TIMEOUT_SECONDS)

/**
 * In GitHub's reply to a request over a rate limit: the `message` of a 403 or
 * 429, or a GraphQL error's `RATE_LIMITED` type.
 */
const RATE_LIMIT = /rate.limit/i

const NOT_TRIED =
  'Not tried on GitHub, whose rate limit was reached; wait a few minutes, then re-run to delete it'

/**
 * The most deployments one run deletes. GitHub answers each in about 0.9 to
 * 1.3 s, so 200 take 3.5 to 4.5 minutes, inside the 10-minute
 * `timeout-minutes` the README's examples set; a run that hits the cap says
 * so and the next run continues.
 */
const DELETE_COUNT_MAX = 200

export const DeleteCountMax = Context.Reference<number>(
  'github-actions-cloudflare-pages/delete/main/DeleteCountMax',
  {defaultValue: () => DELETE_COUNT_MAX}
)

const HEADING = 'andykenward/github-actions-cloudflare-pages'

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

const writeDeleteSummary = (build: (summary: Summary) => Summary) =>
  writeSummary(
    summary => build(summary.addHeading(HEADING).addBreak()),
    DeleteError.from
  )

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
 * each product in each GitHub Environment, and of those only the oldest
 * `deleteCountMax`, so repeated runs converge on `keepLatest`.
 * `remainingCount` is how many were eligible before that cap.
 *
 * Environment names compare ignoring case, as GitHub's do.
 *
 * Counting each product and environment apart matters on the default branch,
 * where `keep-latest` is the only cleanup: a Workers deploy never pushes out
 * the live Pages deployment, nor a preview recorded on `main` (earlier versions
 * deployed a fork's pull request under the fork's branch name) the live
 * production one. Another
 * tool's deployments aren't this action's to count or delete
 * (`skippedCount`). A deployment listed twice — a deploy landing between
 * two pages shifts the later ones — counts and is deleted once.
 */
const runDeploymentsToDelete = (
  listed: ReadonlyArray<GitHubDeployment>,
  keepLatest: number,
  product: Product | undefined,
  deleteCountMax: number
): {
  toDelete: ReadonlyArray<GitHubDeployment>
  remainingCount: number
  skippedCount: number
  malformedIds: ReadonlyArray<string>
} => {
  assert.ok(keepLatest >= 0)
  const owned = listed.flatMap(deployment => {
    const listedProduct = payloadProduct(deployment.payload)
    return listedProduct === undefined ? [] : [{deployment, listedProduct}]
  })
  // Keyed by id, so a deployment listed twice is counted once, where it was
  // first listed.
  const distinct = new Map(
    owned.map(entry => [entry.deployment.node_id, entry] as const)
  )
  const seenCount = new Map<string, number>()
  const remaining = [...distinct.values()]
    .filter(({deployment, listedProduct}) => {
      const group = `${listedProduct} ${deployment.environment.toLowerCase()}`
      const count = (seenCount.get(group) ?? 0) + 1
      seenCount.set(group, count)
      return (
        count > keepLatest &&
        (product === undefined || listedProduct === product)
      )
    })
    .map(({deployment}) => deployment)
  const toDelete = remaining.slice(-deleteCountMax)
  // A payload of the deploy actions' shape that doesn't decode is skipped
  // too, but named in a warning rather than counted as another tool's.
  const malformedIds = [
    ...new Set(
      listed
        .filter(({payload}) => isMalformedPayload(payload))
        .map(({node_id}) => node_id)
    )
  ]
  // Distinct ids, so a deployment listed twice is skipped once too.
  const skippedCount =
    new Set(listed.map(({node_id}) => node_id)).size -
    distinct.size -
    malformedIds.length
  assert.ok(skippedCount >= 0)
  return {
    toDelete,
    remainingCount: remaining.length,
    skippedCount,
    malformedIds
  }
}

/**
 * The ids a malformed-payload warning names at most: enough to find them on
 * the Deployments page, without one annotation listing a whole branch.
 */
const MALFORMED_ID_COUNT_MAX = 10

const runLogSelection = (
  {
    listedCount,
    keepLatest,
    deleteCountMax
  }: {
    listedCount: number
    keepLatest: number
    deleteCountMax: number
  },
  {
    remainingCount,
    skippedCount,
    malformedIds
  }: {
    remainingCount: number
    skippedCount: number
    malformedIds: ReadonlyArray<string>
  }
): void => {
  if (listedCount > 0 && keepLatest) {
    info(
      `${PREFIX} Keeping latest ${keepLatest} deployments of each Cloudflare product in each GitHub Environment`
    )
  }
  if (skippedCount > 0) {
    info(
      `${PREFIX} Skipping ${skippedCount} deployments the deploy actions didn't make`
    )
  }
  if (malformedIds.length > 0) {
    const more = malformedIds.length > MALFORMED_ID_COUNT_MAX ? ', …' : ''
    warning(
      `${PREFIX} Skipping ${malformedIds.length} deployments whose payload looks like the deploy actions' but isn't valid: ${malformedIds.slice(0, MALFORMED_ID_COUNT_MAX).join(', ')}${more}`
    )
  }
  if (remainingCount > deleteCountMax) {
    warning(
      `${PREFIX} Deleting the oldest ${deleteCountMax} of ${remainingCount} deployments; re-run to delete the rest`
    )
  }
}

/**
 * `GitHubRestApi` takes its inputs from `CommonLayer`, which stays exposed.
 */
export const DeleteLayer = Layer.mergeAll(
  GitHubRestApi.layer.pipe(Layer.provideMerge(CommonLayer)),
  DeleteInputs.layer,
  PayloadV1Inputs.layer
)

/**
 * `batchDelete` reports per-deployment failures as rows rather than failing,
 * so the rest still get deleted. `run` fails the step with this once the
 * summary is written, so it still lists every row.
 */
const runFailure = (
  rows: ReadonlyArray<BatchDeleteItem>
): Effect.Effect<void, DeleteError> => {
  const failedCount = rows.filter(row => !row.success).length
  return failedCount > 0
    ? Effect.fail(
        new DeleteError({
          message: `${PREFIX} ${failedCount} of ${rows.length} deployments failed to delete; see the job summary for details`
        })
      )
    : Effect.void
}

/**
 * `GitHubApi` for one run's deletions: one request at a time, each starting
 * a second after the one before, however that one ended. The pause runs
 * beside the request, so a reply slower than the second costs no more. Once
 * GitHub answers with a rate limit, `isLimited` is set and nothing more is
 * sent: requests made while limited can prolong the limit.
 */
const runPacedGitHubApi = Effect.fn('runPacedGitHubApi')(function* (
  isLimited: Ref.Ref<boolean>
) {
  const github = yield* GitHubApi
  const turn = yield* Semaphore.make(1)
  const pause = Effect.sleep(Duration.seconds(GITHUB_DELETION_INTERVAL_SECONDS))
  const noteLimit = (reply: string) =>
    RATE_LIMIT.test(reply) ? Ref.set(isLimited, true) : Effect.void

  return GitHubApi.of({
    request: params => {
      const send = github.request(params).pipe(
        Effect.timeoutOrElse({
          duration: GITHUB_REPLY_TIMEOUT,
          orElse: () =>
            Effect.fail(
              GitHubApiError.from(
                new Error(
                  `GitHub did not reply within ${Duration.format(GITHUB_REPLY_TIMEOUT)}; re-run to delete what is left`
                )
              )
            )
        }),
        Effect.tap(({errors = []}) => noteLimit(formatGraphqlErrors(errors))),
        Effect.tapError(({message}) => noteLimit(message))
      )
      const paced = Effect.all([Effect.exit(send), pause], {
        concurrency: 'unbounded'
      }).pipe(Effect.flatMap(([exit]) => exit))
      return Ref.get(isLimited).pipe(
        Effect.flatMap(limited =>
          limited
            ? Effect.fail(GitHubApiError.from(new Error(NOT_TRIED)))
            : paced
        ),
        Semaphore.withPermit(turn)
      )
    }
  })
})

/**
 * A row for each of `toDelete`. After a GitHub rate limit no other deletion
 * starts, so Cloudflare keeps what GitHub still lists; the few already past
 * Cloudflare are finished by a re-run.
 */
const runDelete = Effect.fn('runDelete')(function* (
  toDelete: ReadonlyArray<GitHubDeployment>
) {
  const isLimited = yield* Ref.make(false)
  // `unicorn/no-array-for-each` matches on the name; this is Effect's
  // bounded-concurrency combinator, not `Array#forEach`.
  // oxlint-disable-next-line unicorn/no-array-for-each
  return yield* Effect.forEach(
    toDelete,
    deployment =>
      Ref.get(isLimited).pipe(
        Effect.flatMap(limited =>
          limited
            ? Effect.succeed(
                batchDeleteRow(deployment, {success: false, error: NOT_TRIED})
              )
            : batchDelete(deployment)
        )
      ),
    {concurrency: DELETE_CONCURRENCY}
  ).pipe(Effect.provideServiceEffect(GitHubApi, runPacedGitHubApi(isLimited)))
})

/**
 * The branch's deployments, newest first. None when the run's commit is in a
 * fork: the fork names the branch, so a pull request from a fork's `main`
 * would delete the deployments of this repository's.
 */
const runList = Effect.fn('runList')(function* (
  environment: string | undefined
) {
  const {branch, event} = yield* GitHubContext
  if (isForkEvent(event)) {
    warning(
      `${PREFIX} the run's commit is in a fork, whose branch '${branch}' is not this repository's, so no deployments are deleted`
    )
    return []
  }
  return yield* getGitHubDeployments({environment})
})

export const run = Effect.gen(function* () {
  const {keepLatest, gitHubEnvironment, cloudflareProduct} = yield* DeleteInputs

  const deleteCountMax = yield* DeleteCountMax
  const deploymentsListed = yield* runList(gitHubEnvironment)

  const selected = runDeploymentsToDelete(
    deploymentsListed,
    keepLatest,
    cloudflareProduct,
    deleteCountMax
  )
  runLogSelection(
    {listedCount: deploymentsListed.length, keepLatest, deleteCountMax},
    selected
  )
  const {toDelete} = selected

  if (toDelete.length === 0) {
    info(`${PREFIX} No deployments to delete`)

    yield* writeDeleteSummary(summary =>
      summary.addTable([['No deployments to delete']])
    )
    return
  }

  const rows = yield* runDelete(toDelete).pipe(
    // Only a run that deletes every deployment of the branch, in every
    // environment, may take a Preview with what else is in it.
    Effect.provideService(
      DeleteWholePreviews,
      keepLatest === 0 && gitHubEnvironment === undefined
    ),
    Effect.provideService(
      DeletingDeploymentIds,
      new Set(
        toDelete.flatMap(({payload}) => workersDeploymentId(payload) ?? [])
      )
    )
  )

  yield* writeDeleteSummary(deletedSummary(rows))

  yield* runFailure(rows)
})
