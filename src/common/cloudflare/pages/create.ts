import assert from 'node:assert/strict'

import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {PagesEndpoint} from '@/common/cloudflare/api/endpoints.js'
import type {PagesDeployment} from '@/common/cloudflare/types.js'
import type {Deployment, SummaryRow} from '@/common/deployment.js'

import {getPagesLogEndpoint} from '@/common/cloudflare/api/endpoints.js'
import {reportDeployment} from '@/common/deployment.js'
import {errorMessage} from '@/common/errors.js'
import {GitHubContext} from '@/common/github/context.js'
import {code, escapeHtml} from '@/common/html.js'
import {CommonInputs} from '@/common/inputs.js'
import {logVerbatim} from '@/common/utils.js'

import type {DeploymentStatus} from './status.js'

import {getPagesDeploymentAlias} from './get.js'
import {statusPagesDeployment} from './status.js'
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
    endpoint: PagesEndpoint
  ): CreateDeploymentError => {
    const {skip_reason} = deployment
    const reason =
      status === 'skipped' && skip_reason ? ` (${skip_reason})` : ''
    const logUrl = getPagesLogEndpoint({id: deployment.id, ...endpoint})
    return new CreateDeploymentError({
      message: `${PREFIX} the Cloudflare Pages build ${BUILD_OUTCOMES[status]}${reason}. Build log: ${logUrl}`
    })
  }
}

/** The rows only a Pages deployment has: its commit message and status. */
const createPagesDeploymentSummaryRows = (
  deployment: PagesDeployment,
  status: string
): ReadonlyArray<SummaryRow> => [
  [
    'Commit Message:',
    escapeHtml(deployment.deployment_trigger.metadata.commit_message)
  ],
  ['Status:', `<strong>${escapeHtml(status.toUpperCase())}</strong>`]
]

/**
 * The branch Cloudflare recorded, when the `branch` input set it. That name
 * need not exist on GitHub, so the summary links the workflow's branch and
 * shows this one apart.
 */
const createPagesDeploymentBranchRows = (
  branchInput: string | undefined,
  cloudflareBranch: string
): ReadonlyArray<SummaryRow> =>
  branchInput === undefined
    ? []
    : [['Cloudflare Branch:', code(cloudflareBranch)]]

/** What the comment and the GitHub Deployment record of a Pages deployment. */
export const pagesDeployment = (
  deployment: PagesDeployment,
  accountId: string
): Deployment => {
  const {id, url, environment, project_name: projectName} = deployment
  assert.ok(id.length > 0)
  assert.ok(accountId.length > 0)
  return {
    url,
    alias: getPagesDeploymentAlias(deployment),
    environment,
    cloudflare: {id, accountId, projectName}
  }
}

export const createPagesDeployment = Effect.fn('createPagesDeployment')(
  function* ({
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

    const {stdout, deploymentId} = yield* wranglerPagesDeploy({
      wranglerVersion,
      apiToken: cloudflareApiToken,
      accountId,
      projectName,
      directory,
      branch: branchOverride ?? contextBranch,
      commitHash,
      workingDirectory
    })
    logVerbatim(stdout)

    // Poll the deployment wrangler created until it reaches a terminal stage.
    const {deployment, status} = yield* statusPagesDeployment({
      accountId,
      projectName,
      deploymentId
    })

    const record = pagesDeployment(deployment, accountId)
    const {metadata} = deployment.deployment_trigger
    yield* reportDeployment(
      {
        deployment: record,
        stdout,
        repo,
        branch: contextBranch,
        sha: metadata.commit_hash,
        leadingRows: createPagesDeploymentBranchRows(
          branchOverride,
          metadata.branch
        ),
        trailingRows: createPagesDeploymentSummaryRows(deployment, status)
      },
      CreateDeploymentError.from
    )

    /**
     * A failed, canceled or skipped build fails the step — but only once the
     * outputs and summary are written, so both still describe it. No comment or
     * GitHub Deployment records a broken deploy as green.
     */
    if (status !== 'success') {
      return yield* CreateDeploymentError.buildEnded(status, deployment, {
        accountId,
        projectName
      })
    }

    return {deployment: record, wranglerOutput: stdout}
  }
)
