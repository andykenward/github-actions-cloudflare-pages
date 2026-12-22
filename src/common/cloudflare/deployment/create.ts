import assert from 'node:assert/strict'

import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {PagesDeployment} from '@/common/cloudflare/types.js'
import type {Deployment, RecordedDeployment} from '@/common/deployment.js'
import type {Repo} from '@/common/github/context.js'
import type {Summary} from '@/common/summary.js'

import {getCloudflareLogEndpoint} from '@/common/cloudflare/api/endpoints.js'
import {
  deploymentSummaryGitRows,
  setDeploymentOutputs,
  TrackDeployment
} from '@/common/deployment.js'
import {errorMessage} from '@/common/errors.js'
import {GitHubContext} from '@/common/github/context.js'
import {escapeHtml, headerRow, link} from '@/common/html.js'
import {CommonInputs} from '@/common/inputs.js'
import {writeSummary} from '@/common/summary.js'
import {logVerbatim} from '@/common/utils.js'

import type {DeploymentStatus} from './status.js'
import type {PagesDeployDetailed} from './wrangler.js'

import {trackCreatedDeployment} from '../created.js'
import {
  findCloudflareLatestDeployment,
  getCloudflareDeploymentAlias
} from './get.js'
import {statusCloudflareDeployment} from './status.js'
import {wranglerPagesDeploy} from './wrangler.js'

const PREFIX = `Create Deployment:`

/** The terminal statuses, from Cloudflare's schema, that aren't a success. */
type BuildEndedStatus = Exclude<DeploymentStatus, 'success'>

/**
 * How the error message words each of them. The keys are checked against the
 * generated type, so a status Cloudflare adds fails the type-check here.
 */
const BUILD_OUTCOMES = {
  failure: 'failed',
  canceled: 'was canceled',
  skipped: 'was skipped'
} as const satisfies Record<BuildEndedStatus, string>

// oxlint-disable-next-line unicorn/throw-new-error
class CreateDeploymentError extends Schema.TaggedError<
  CreateDeploymentError,
  {readonly brand: unique symbol}
>()('CreateDeploymentError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect())
}) {
  /** Prefixed, so a failed summary write is attributable in the annotation. */
  static readonly from = (cause: unknown): CreateDeploymentError =>
    new CreateDeploymentError({
      message: `${PREFIX} ${errorMessage(cause)}`,
      cause
    })

  /**
   * The build ended `failure`, `canceled` or `skipped`; the message links its
   * log, and gives Cloudflare's reason for a skip when it sent one.
   */
  static readonly buildEnded = (
    status: BuildEndedStatus,
    deployment: PagesDeployment,
    endpoint: {accountId: string; projectName: string}
  ): CreateDeploymentError => {
    const {skip_reason} = deployment
    const reason =
      status === 'skipped' && skip_reason ? ` (${skip_reason})` : ''
    const logUrl = getCloudflareLogEndpoint({id: deployment.id, ...endpoint})
    return new CreateDeploymentError({
      message: `${PREFIX} the Cloudflare Pages build ${BUILD_OUTCOMES[status]}${reason}. Build log: ${logUrl}`
    })
  }
}

/** The job summary table; every cell is built with `src/common/html.ts`. */
const createCloudflareDeploymentSummary =
  ({
    deployment,
    status,
    alias,
    stdout,
    repo
  }: {
    deployment: PagesDeployment
    status: string
    alias: string
    stdout: string
    repo: Repo
  }) =>
  (summary: Summary): Summary => {
    const {metadata} = deployment.deployment_trigger

    return summary
      .addHeading('Cloudflare Pages Deployment')
      .addBreak()
      .addTable([
        headerRow('Name', 'Result'),
        ['Environment:', escapeHtml(deployment.environment)],
        ...deploymentSummaryGitRows(
          repo,
          metadata.branch,
          metadata.commit_hash
        ),
        ['Commit Message:', escapeHtml(metadata.commit_message)],
        ['Status:', `<strong>${escapeHtml(status.toUpperCase())}</strong>`],
        ['Preview URL:', link(deployment.url, escapeHtml(deployment.url))],
        ['Branch Preview URL:', link(alias, escapeHtml(alias))],
        ['Wrangler Output:', escapeHtml(stdout)]
      ])
  }

/**
 * What the comment and the GitHub Deployment record of a Pages deployment:
 * the product-neutral `Deployment` that `runDeploy` works with.
 */
export const pagesDeployment = (
  deployment: PagesDeployment,
  accountId: string
): Deployment => {
  const {id, url, environment, project_name: projectName} = deployment
  assert.ok(id.length > 0)
  assert.ok(accountId.length > 0)
  const cloudflare = {id, accountId, projectName}
  const logUrl = getCloudflareLogEndpoint(cloudflare)
  assert.ok(URL.canParse(logUrl))
  return {
    product: 'Cloudflare Pages',
    id,
    url,
    alias: getCloudflareDeploymentAlias(deployment),
    environment,
    name: projectName,
    logUrl,
    cloudflare
  }
}

/**
 * What a run cut short records of the deployment wrangler reported, before
 * Cloudflare is asked about it.
 */
const reportedDeployment = (
  {deployment_id: id, url}: PagesDeployDetailed,
  {accountId, projectName}: {accountId: string; projectName: string}
): RecordedDeployment => {
  const cloudflare = {id, accountId, projectName}
  const logUrl = getCloudflareLogEndpoint(cloudflare)
  return {
    product: 'Cloudflare Pages',
    id,
    url: url !== undefined && URL.canParse(url) ? url : logUrl,
    logUrl,
    cloudflare
  }
}

/**
 * Tracks the deployment of this commit that wrangler is about to create.
 * Returns the `onEntry` that tracks the one wrangler reports instead.
 */
const createCloudflareDeploymentTrack = Effect.fn(
  'createCloudflareDeploymentTrack'
)(function* (endpoint: Parameters<typeof findCloudflareLatestDeployment>[0]) {
  const track = yield* TrackDeployment
  yield* trackCreatedDeployment(
    findCloudflareLatestDeployment(endpoint).pipe(
      Effect.map(
        deployment =>
          deployment && {
            createdOn: deployment.created_on,
            deployment: pagesDeployment(deployment, endpoint.accountId)
          }
      )
    )
  )
  return (entry: PagesDeployDetailed): void => {
    track(Effect.succeed(reportedDeployment(entry, endpoint)))
  }
})

/**
 * Deploys `directory` to the Pages project and waits for Cloudflare to
 * finish building it. Succeeds with the deployment and wrangler's stdout;
 * fails with `CreateDeploymentError` when the build ended `failure`,
 * `canceled` or `skipped`, after the outputs and summary are written.
 * `branch` overrides the context branch for Cloudflare's `--branch` only.
 */
export const createCloudflareDeployment = Effect.fn(
  'createCloudflareDeployment'
)(function* ({
  accountId,
  projectName,
  directory,
  workingDirectory = '',
  branch: branchOverride,
  wranglerVersion
}: {
  accountId: string
  projectName: string
  directory: string
  workingDirectory?: string
  branch?: string
  wranglerVersion: string
}) {
  const {cloudflareApiToken} = yield* CommonInputs
  const {repo, branch: contextBranch, sha: commitHash} = yield* GitHubContext

  const branch = branchOverride ?? contextBranch
  const endpoint = {accountId, projectName, branch}
  const onEntry = yield* createCloudflareDeploymentTrack(endpoint)

  const {stdout, deploymentId} = yield* wranglerPagesDeploy({
    wranglerVersion,
    apiToken: cloudflareApiToken,
    accountId,
    projectName,
    directory,
    branch,
    commitHash,
    workingDirectory,
    onEntry
  })
  logVerbatim(stdout)

  // Poll the deployment wrangler created until it reaches a terminal stage.
  const {deployment, status} = yield* statusCloudflareDeployment({
    ...endpoint,
    deploymentId
  })

  // Outputs and summary describe the deployment whatever its outcome.
  const record = pagesDeployment(deployment, accountId)
  setDeploymentOutputs(record, stdout)

  yield* writeSummary(
    createCloudflareDeploymentSummary({
      deployment,
      status,
      alias: record.alias,
      stdout,
      repo
    }),
    CreateDeploymentError.from
  )

  // Only now, so the outputs and summary still describe a broken build. No
  // comment or GitHub Deployment records it as green.
  if (status !== 'success') {
    return yield* CreateDeploymentError.buildEnded(status, deployment, {
      accountId,
      projectName
    })
  }

  return {deployment: record, wranglerOutput: stdout}
})
