import assert from 'node:assert/strict'

import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {Deployment} from '@/common/deployment.js'
import type {Repo} from '@/common/github/context.js'
import type {WorkersCloudflare} from '@/common/github/deployment/types.js'
import type {Summary} from '@/common/summary.js'

import {getWorkersLogEndpoint} from '@/common/cloudflare/api/endpoints.js'
import {
  deploymentSummaryGitRows,
  setDeploymentOutputs,
  TrackDeployment
} from '@/common/deployment.js'
import {errorMessage} from '@/common/errors.js'
import {GitHubContext} from '@/common/github/context.js'
import {code, escapeHtml, headerRow, link} from '@/common/html.js'
import {CommonInputs} from '@/common/inputs.js'
import {writeSummary} from '@/common/summary.js'
import {logVerbatim} from '@/common/utils.js'

import type {DeployEntry, PreviewEntry} from './wrangler.js'

import {trackCreatedDeployment} from '../created.js'
import {findWorkersPreviewDeployment} from './get.js'
import {wranglerWorkers} from './wrangler.js'

const PREFIX = `Workers Deployment:`

/** The first wrangler that writes the `preview` entry. */
const WORKERS_WRANGLER_VERSION_MIN = '4.135.0'

/** Cloudflare's limit on a Preview name, in characters. */
const PREVIEW_NAME_LENGTH_MAX = 256

/** Cloudflare's rule for a Preview name; `feature/x` is valid. */
const PREVIEW_NAME_PATTERN = /^[\dA-Za-z](?:[\w+./=-]*[\dA-Za-z])?$/u

// oxlint-disable-next-line unicorn/throw-new-error
class WorkersDeploymentError extends Schema.TaggedError<
  WorkersDeploymentError,
  {readonly brand: unique symbol}
>()('WorkersDeploymentError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect())
}) {
  /** Prefixed, so a failed summary write is attributable in the annotation. */
  static readonly from = (cause: unknown): WorkersDeploymentError =>
    new WorkersDeploymentError({
      message: `${PREFIX} ${errorMessage(cause)}`,
      cause
    })

  /** Wrangler ran but wrote no entry this action can record. */
  static readonly noEntry = (
    command: 'preview' | 'deploy'
  ): WorkersDeploymentError =>
    new WorkersDeploymentError({
      message: `${PREFIX} wrangler ${command} reported no deployment. Use wrangler-version ${WORKERS_WRANGLER_VERSION_MIN} or newer.`
    })
}

/** Whether Cloudflare accepts `name` as a Preview name. */
export const isPreviewName = (name: string): boolean =>
  name.length <= PREVIEW_NAME_LENGTH_MAX && PREVIEW_NAME_PATTERN.test(name)

/**
 * A `wrangler deploy` target as a URL, or `undefined` when it isn't one:
 * `example.com (custom domain)` and `example.com/*` give
 * `https://example.com`; a wildcard host such as `*.example.com/*` gives
 * nothing.
 */
export const targetUrl = (target: string): string | undefined => {
  const route = target
    .replace(/ \(.*\)$/u, '')
    .replace(/\/\*$/u, '')
    .trim()
  if (route === '' || route.includes('*') || /\s/u.test(route)) {
    return undefined
  }
  const candidate = /^https?:\/\//u.test(route) ? route : `https://${route}`
  return URL.canParse(candidate) ? candidate : undefined
}

/** What the comment and the GitHub Deployment record of a Workers deployment. */
const workersDeployment = (
  cloudflare: WorkersCloudflare,
  url: string,
  alias: string
): Deployment => {
  assert.ok(cloudflare.id.length > 0)
  assert.ok(cloudflare.workerName.length > 0)
  const logUrl = getWorkersLogEndpoint(cloudflare)
  assert.ok(URL.canParse(logUrl))
  return {
    product: 'Cloudflare Workers',
    id: cloudflare.id,
    url,
    alias,
    environment: cloudflare.environment,
    name: cloudflare.workerName,
    logUrl,
    cloudflare
  }
}

/**
 * The Preview deployment's record. `url` is the deployment's own URL and
 * `alias` the Preview's, which later deploys to it keep. With preview URLs off
 * it has neither, and both are the Worker's dashboard page.
 */
const createWorkersDeploymentPreview = (
  entry: PreviewEntry,
  accountId: string,
  workerName: string
): Deployment => {
  const cloudflare = {
    id: entry.deployment_id,
    accountId,
    workerName,
    environment: 'preview' as const,
    previewId: entry.preview_id
  }
  const url = entry.deployment_urls?.[0] || getWorkersLogEndpoint(cloudflare)
  return workersDeployment(cloudflare, url, entry.preview_urls?.[0] ?? url)
}

/**
 * The production deploy's record. Its URL is the first target that is one,
 * or the Worker's dashboard page when none is (only wildcard routes, or no
 * route at all).
 */
const createWorkersDeploymentProduction = (
  entry: DeployEntry,
  accountId: string,
  workerName: string
): Deployment => {
  const cloudflare = {
    id: entry.version_id,
    accountId,
    workerName,
    environment: 'production' as const
  }
  const url =
    (entry.targets ?? []).map(target => targetUrl(target)).find(Boolean) ??
    getWorkersLogEndpoint(cloudflare)
  return workersDeployment(cloudflare, url, url)
}

/** The job summary table; every cell is built with `src/common/html.ts`. */
const createWorkersDeploymentSummary =
  ({
    deployment,
    previewName,
    stdout,
    repo,
    branch,
    sha
  }: {
    deployment: Deployment
    previewName: string | undefined
    stdout: string
    repo: Repo
    branch: string
    sha: string
  }) =>
  (summary: Summary): Summary =>
    summary
      .addHeading('Cloudflare Workers Deployment')
      .addBreak()
      .addTable([
        headerRow('Name', 'Result'),
        ['Environment:', escapeHtml(deployment.environment)],
        ['Worker:', escapeHtml(deployment.name)],
        ...(previewName === undefined ? [] : [['Preview:', code(previewName)]]),
        ...deploymentSummaryGitRows(repo, branch, sha),
        ['URL:', link(deployment.url, escapeHtml(deployment.url))],
        ['Alias URL:', link(deployment.alias, escapeHtml(deployment.alias))],
        ['Wrangler Output:', escapeHtml(stdout)]
      ])

/**
 * Wrangler's entry as a `Deployment`. The Worker's name comes from the entry,
 * or from the `cloudflare-worker-name` input for a wrangler that leaves it out.
 */
const createWorkersDeploymentFromEntry = Effect.fn(
  'createWorkersDeploymentFromEntry'
)(function* (
  entry: PreviewEntry | DeployEntry,
  accountId: string,
  workerNameInput: string | undefined
) {
  // An empty name is no name: it would go into Cloudflare API paths.
  const workerName = entry.worker_name || workerNameInput
  if (workerName === undefined) {
    return yield* new WorkersDeploymentError({
      message: `${PREFIX} wrangler didn't report the Worker's name. Set cloudflare-worker-name.`
    })
  }
  return entry.type === 'deploy'
    ? createWorkersDeploymentProduction(entry, accountId, workerName)
    : createWorkersDeploymentPreview(entry, accountId, workerName)
})

/**
 * Tracks the Preview deployment wrangler is about to create. Not a production
 * one: the delete action never deletes those from Cloudflare, so only its
 * GitHub record would be missing. The Worker's name is only known here from the
 * input; one in the Wrangler config can't be read without wrangler. A run cut
 * short says that it didn't look.
 */
const createWorkersDeploymentTrack = Effect.fn('createWorkersDeploymentTrack')(
  function* ({
    accountId,
    workerName,
    previewName,
    tag
  }: Pick<
    Parameters<typeof wranglerWorkers>[0],
    'accountId' | 'workerName' | 'previewName' | 'tag'
  >) {
    const track = yield* TrackDeployment
    if (previewName === undefined) {
      track(
        Effect.fail(
          new WorkersDeploymentError({
            message: `${PREFIX} wrangler hadn't reported a production deployment, and one isn't looked up. If it was made, the new version is live: check the Worker's deployments in Cloudflare.`
          })
        )
      )
      return
    }
    if (workerName === undefined) {
      track(
        Effect.fail(
          new WorkersDeploymentError({
            message: `${PREFIX} a Preview deployment can't be looked up without the Worker's name. Set cloudflare-worker-name.`
          })
        )
      )
      return
    }
    yield* trackCreatedDeployment(
      findWorkersPreviewDeployment({
        accountId,
        workerName,
        previewName,
        tag
      }).pipe(
        Effect.map(found => {
          if (found === undefined) {
            return
          }
          const {previewId, deployment} = found
          // The entry wrangler would have written.
          const entry = {
            type: 'preview' as const,
            preview_id: previewId,
            deployment_id: deployment.id,
            deployment_urls: deployment.urls
          }
          return {
            createdOn: deployment.created_on,
            deployment: createWorkersDeploymentPreview(
              entry,
              accountId,
              workerName
            )
          }
        })
      )
    )
  }
)

/** Runs the wrangler command and turns its entry into a `Deployment`. */
const createWorkersDeploymentRun = Effect.fn('createWorkersDeploymentRun')(
  function* (options: Omit<Parameters<typeof wranglerWorkers>[0], 'onEntry'>) {
    const {accountId, workerName, previewName} = options
    const trackDeployment = yield* TrackDeployment
    yield* createWorkersDeploymentTrack(options)
    const {stdout, entry} = yield* wranglerWorkers({
      ...options,
      onEntry: reported => {
        trackDeployment(
          createWorkersDeploymentFromEntry(reported, accountId, workerName)
        )
      }
    })
    if (entry === undefined) {
      return yield* WorkersDeploymentError.noEntry(
        previewName === undefined ? 'deploy' : 'preview'
      )
    }
    const deployment = yield* createWorkersDeploymentFromEntry(
      entry,
      accountId,
      workerName
    )
    if (entry.type === 'preview' && !entry.deployment_urls?.[0]) {
      return yield* new WorkersDeploymentError({
        message: `${PREFIX} the Preview has no URL. Turn preview URLs on for the Worker: set preview_urls to true in the Wrangler config.`
      })
    }
    return {deployment, stdout}
  }
)

/**
 * Deploys to Cloudflare Workers with wrangler: to the Preview named after the
 * branch, or to production. Both commands return once the deployment is
 * live, so there is nothing to poll. `branch` overrides the Preview name.
 */
export const createWorkersDeployment = Effect.fn('createWorkersDeployment')(
  function* ({
    environment,
    branch: branchOverride,
    ...options
  }: {
    environment: WorkersCloudflare['environment']
    branch: string | undefined
    accountId: string
    workerName: string | undefined
    workingDirectory: string
    wranglerVersion: string
  }) {
    const {cloudflareApiToken} = yield* CommonInputs
    const {repo, branch, sha} = yield* GitHubContext

    const previewName =
      environment === 'preview' ? (branchOverride ?? branch) : undefined
    if (previewName !== undefined && !isPreviewName(previewName)) {
      return yield* new WorkersDeploymentError({
        message: `${PREFIX} '${previewName}' is not a valid Preview name: at most ${PREVIEW_NAME_LENGTH_MAX} letters, digits and - _ / . + =, starting and ending with a letter or digit. Set the branch input to a valid name.`
      })
    }

    const {deployment, stdout} = yield* createWorkersDeploymentRun({
      ...options,
      previewName,
      apiToken: cloudflareApiToken,
      tag: sha
    })
    logVerbatim(stdout)
    assert.equal(deployment.environment, environment)

    setDeploymentOutputs(deployment, stdout)
    yield* writeSummary(
      createWorkersDeploymentSummary({
        deployment,
        previewName,
        stdout,
        repo,
        branch,
        sha
      }),
      WorkersDeploymentError.from
    )

    return {deployment, wranglerOutput: stdout}
  }
)
