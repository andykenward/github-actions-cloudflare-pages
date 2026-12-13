import assert from 'node:assert/strict'

import {setOutput} from '@actions/core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {Deployment} from '@/common/deployment.js'
import type {Repo} from '@/common/github/context.js'
import type {WorkersCloudflare} from '@/common/github/deployment/types.js'
import type {Summary} from '@/common/summary.js'

import {getWorkersLogEndpoint} from '@/common/cloudflare/api/endpoints.js'
import {errorMessage} from '@/common/errors.js'
import {GitHubContext} from '@/common/github/context.js'
import {code, escapeHtml, githubUrl, headerRow, link} from '@/common/html.js'
import {CommonInputs} from '@/common/inputs.js'
import {writeSummary} from '@/common/summary.js'
import {logVerbatim} from '@/common/utils.js'

import type {DeployEntry, PreviewEntry} from './wrangler.js'

import {wranglerDeploy, wranglerPreview} from './wrangler.js'

const PREFIX = `Workers Deployment:`

/** The first wrangler that names the Worker in its `preview` entry. */
const WORKERS_WRANGLER_VERSION_MIN = '4.136.0'

/** Cloudflare's limit on a Preview name, in characters. */
const PREVIEW_NAME_LENGTH_MAX = 256

/** Cloudflare's rule for a Preview name; `feature/x` is valid. */
const PREVIEW_NAME_PATTERN = /^[\dA-Za-z](?:[\w+./=-]*[\dA-Za-z])?$/

export type WorkersEnvironment = WorkersCloudflare['environment']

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

  /** Wrangler ran but reported nothing to record: it is too old. */
  static readonly noEntry = (command: string): WorkersDeploymentError =>
    new WorkersDeploymentError({
      message: `${PREFIX} wrangler ${command} reported no deployment. Use wrangler-version ${WORKERS_WRANGLER_VERSION_MIN} or newer.`
    })
}

/** Whether Cloudflare accepts `name` as a Preview name. */
export const isPreviewName = (name: string): boolean =>
  name.length <= PREVIEW_NAME_LENGTH_MAX && PREVIEW_NAME_PATTERN.test(name)

/**
 * A `wrangler deploy` target as a URL, or `undefined` when it names no single
 * page: `example.com (custom domain)` and `example.com/*` give
 * `https://example.com`, a wildcard host gives nothing.
 */
export const targetUrl = (target: string): string | undefined => {
  const route = target
    .replace(/ \(.*\)$/u, '')
    .replace(/\/\*$/u, '')
    .trim()
  if (route === '' || route.includes('*')) {
    return undefined
  }
  const candidate = /^https?:\/\//u.test(route) ? route : `https://${route}`
  return URL.canParse(candidate) ? candidate : undefined
}

/** What the comment and the GitHub Deployment record of a Workers deployment. */
export const workersDeployment = ({
  url,
  alias,
  cloudflare
}: {
  url: string
  alias: string
  cloudflare: WorkersCloudflare
}): Deployment => {
  assert.ok(cloudflare.id.length > 0)
  assert.equal(
    cloudflare.previewId === undefined,
    cloudflare.environment === 'production'
  )
  const logUrl = getWorkersLogEndpoint(cloudflare)
  assert.ok(URL.canParse(logUrl))
  return {
    product: 'Cloudflare Workers',
    id: cloudflare.id,
    url,
    alias,
    environment: cloudflare.environment,
    nameLabel: 'Worker',
    name: cloudflare.workerName,
    logUrl,
    cloudflare
  }
}

/** The Preview deployment's record, from wrangler's `preview` entry. */
const previewDeployment = (
  entry: PreviewEntry,
  accountId: string
): Deployment | undefined => {
  const url = entry.deployment_urls?.[0]
  const alias = entry.preview_urls?.[0]
  if (url === undefined || alias === undefined) {
    return undefined
  }
  return workersDeployment({
    url,
    alias,
    cloudflare: {
      id: entry.deployment_id,
      accountId,
      workerName: entry.worker_name,
      environment: 'preview',
      previewId: entry.preview_id
    }
  })
}

/**
 * The production deploy's record, from wrangler's `deploy` entry. With no
 * target that is a URL (only wildcard routes, or none), both URLs are the
 * Worker's dashboard page.
 */
export const productionDeployment = (
  entry: DeployEntry,
  accountId: string
): Deployment => {
  const cloudflare = {
    id: entry.version_id,
    accountId,
    workerName: entry.worker_name,
    environment: 'production' as const
  }
  const url =
    (entry.targets ?? []).map(target => targetUrl(target)).find(Boolean) ??
    getWorkersLogEndpoint(cloudflare)
  return workersDeployment({url, alias: url, cloudflare})
}

/** What the deploy and the comment need from one wrangler run. */
type WorkersRun = {deployment: Deployment; stdout: string}

/** What both wrangler commands take. */
type WorkersRunOptions = {
  accountId: string
  workerName: string | undefined
  workingDirectory: string
  wranglerVersion: string
  tag: string
}

/** Runs `wrangler preview` for `previewName` and checks what it reported. */
const createWorkersDeploymentPreview = Effect.fn(
  'createWorkersDeploymentPreview'
)(function* (
  previewName: string,
  {accountId, ...options}: WorkersRunOptions
): Effect.fn.Return<WorkersRun, WorkersDeploymentError, CommonInputs> {
  if (!isPreviewName(previewName)) {
    return yield* new WorkersDeploymentError({
      message: `${PREFIX} '${previewName}' is not a valid Preview name: at most ${PREVIEW_NAME_LENGTH_MAX} letters, digits and - _ / . + =, starting and ending with a letter or digit. Set the branch input to a valid name.`
    })
  }
  const {cloudflareApiToken} = yield* CommonInputs

  const {stdout, entry} = yield* wranglerPreview({
    ...options,
    previewName,
    apiToken: cloudflareApiToken,
    accountId
  }).pipe(Effect.mapError(WorkersDeploymentError.from))
  logVerbatim(stdout)

  if (entry === undefined) {
    return yield* WorkersDeploymentError.noEntry('preview')
  }
  const deployment = previewDeployment(entry, accountId)
  if (deployment === undefined) {
    return yield* new WorkersDeploymentError({
      message: `${PREFIX} the Preview has no URL. Turn preview URLs on for the Worker: set preview_urls to true in the Wrangler config.`
    })
  }
  return {deployment, stdout}
})

/** Runs `wrangler deploy` and checks what it reported. */
const createWorkersDeploymentProduction = Effect.fn(
  'createWorkersDeploymentProduction'
)(function* ({
  accountId,
  ...options
}: WorkersRunOptions): Effect.fn.Return<
  WorkersRun,
  WorkersDeploymentError,
  CommonInputs
> {
  const {cloudflareApiToken} = yield* CommonInputs

  const {stdout, entry} = yield* wranglerDeploy({
    ...options,
    apiToken: cloudflareApiToken,
    accountId
  }).pipe(Effect.mapError(WorkersDeploymentError.from))
  logVerbatim(stdout)

  if (entry === undefined) {
    return yield* WorkersDeploymentError.noEntry('deploy')
  }
  return {deployment: productionDeployment(entry, accountId), stdout}
})

/** The job summary table; every cell is built with `src/common/html.ts`. */
const createWorkersDeploymentSummary =
  ({
    deployment,
    branch,
    sha,
    stdout,
    repo
  }: WorkersRun & {branch: string; sha: string; repo: Repo}) =>
  (summary: Summary): Summary =>
    summary
      .addHeading('Cloudflare Workers Deployment')
      .addBreak()
      .addTable([
        headerRow('Name', 'Result'),
        ['Environment:', escapeHtml(deployment.environment)],
        ['Worker:', escapeHtml(deployment.name)],
        [
          'Branch:',
          link(githubUrl(repo.owner, repo.repo, 'tree', branch), code(branch))
        ],
        [
          'Commit Hash:',
          link(githubUrl(repo.owner, repo.repo, 'commit', sha), code(sha))
        ],
        ['Preview URL:', link(deployment.url, escapeHtml(deployment.url))],
        [
          'Branch Preview URL:',
          link(deployment.alias, escapeHtml(deployment.alias))
        ],
        ['Wrangler Output:', escapeHtml(stdout)]
      ])

/**
 * Deploys to Cloudflare Workers with wrangler: a Preview named after the
 * branch, or production. Both commands return once the deployment is live, so
 * there is nothing to poll.
 */
export const createWorkersDeployment = Effect.fn('createWorkersDeployment')(
  function* ({
    environment,
    branch: branchOverride,
    ...options
  }: Omit<WorkersRunOptions, 'tag'> & {
    environment: WorkersEnvironment
    branch: string | undefined
  }) {
    const {repo, branch: contextBranch, sha} = yield* GitHubContext
    const branch = branchOverride ?? contextBranch

    const run =
      environment === 'preview'
        ? yield* createWorkersDeploymentPreview(branch, {...options, tag: sha})
        : yield* createWorkersDeploymentProduction({...options, tag: sha})
    const {deployment, stdout} = run
    assert.equal(deployment.environment, environment)

    setOutput('id', deployment.id)
    setOutput('url', deployment.url)
    setOutput('environment', deployment.environment)
    setOutput('alias', deployment.alias)
    setOutput('wrangler', stdout)

    yield* writeSummary(
      createWorkersDeploymentSummary({...run, branch, sha, repo}),
      WorkersDeploymentError.from
    )

    return {deployment, wranglerOutput: stdout}
  }
)
