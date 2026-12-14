import assert from 'node:assert/strict'

import {info, warning} from '@actions/core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {Deployment} from '@/common/deployment.js'
import type {Repo} from '@/common/github/context.js'
import type {WorkersCloudflare} from '@/common/github/deployment/types.js'
import type {Summary} from '@/common/summary.js'

import {getWorkersLogEndpoint} from '@/common/cloudflare/api/endpoints.js'
import {
  setDeploymentOutputs,
  summaryCommitRows,
  summaryUrlRows
} from '@/common/deployment.js'
import {errorMessage} from '@/common/errors.js'
import {GitHubContext} from '@/common/github/context.js'
import {escapeHtml, headerRow} from '@/common/html.js'
import {CommonInputs} from '@/common/inputs.js'
import {writeSummary} from '@/common/summary.js'
import {logVerbatim} from '@/common/utils.js'

import type {
  DeployEntry,
  PreviewEntry,
  WorkersWranglerOptions
} from './wrangler.js'

import {wranglerDeploy, wranglerPreview} from './wrangler.js'

const PREFIX = `Workers Deployment:`

/** The first wrangler that names the Worker in its `preview` entry. */
const WORKERS_WRANGLER_VERSION_MIN = '4.136.0'

/** Cloudflare's limit on a Preview name, in characters. */
const PREVIEW_NAME_LENGTH_MAX = 256

/** Cloudflare's rule for a Preview name; `feature/x` is valid. */
const PREVIEW_NAME_PATTERN = /^[\dA-Za-z](?:[\w+./=-]*[\dA-Za-z])?$/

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

  /** `wrangler-version` is older than the first that reports the Worker. */
  static readonly versionTooOld = (version: string): WorkersDeploymentError =>
    new WorkersDeploymentError({
      message: `${PREFIX} wrangler-version ${version} is too old. Use ${WORKERS_WRANGLER_VERSION_MIN} or newer.`
    })

  /** Wrangler ran but reported nothing to record. */
  static readonly noEntry = (command: string): WorkersDeploymentError =>
    new WorkersDeploymentError({
      message: `${PREFIX} wrangler ${command} reported no deployment. Use wrangler-version ${WORKERS_WRANGLER_VERSION_MIN} or newer.`
    })
}

/** Whether Cloudflare accepts `name` as a Preview name. */
export const isPreviewName = (name: string): boolean =>
  name.length <= PREVIEW_NAME_LENGTH_MAX && PREVIEW_NAME_PATTERN.test(name)

/** A run of characters a Preview name can't have. */
const PREVIEW_NAME_INVALID = /[^\w+./=-]+/gu

/** Characters a Preview name can't start or end with. */
const PREVIEW_NAME_ENDS = /^[^\dA-Za-z]+|[^\dA-Za-z]+$/gu

/**
 * `branch` as a valid Preview name: each run of characters Cloudflare doesn't
 * allow becomes `-`, and the ends are trimmed to a letter or digit. So
 * `dependabot/npm_and_yarn/@types/node-22` gives
 * `dependabot/npm_and_yarn/-types/node-22`. Empty when nothing is left.
 */
export const previewNameFromBranch = (branch: string): string => {
  assert.ok(branch.length > 0, 'The branch has a name')
  const name = branch
    .replaceAll(PREVIEW_NAME_INVALID, '-')
    .replaceAll(PREVIEW_NAME_ENDS, '')
    .slice(0, PREVIEW_NAME_LENGTH_MAX)
    .replaceAll(PREVIEW_NAME_ENDS, '')
  assert.ok(name === '' || isPreviewName(name))
  return name
}

/** The path of a route with no scheme: what follows its host, or `''`. */
const routePath = (route: string): string => {
  const host = route.replace(/^https?:\/\//u, '')
  const slash = host.indexOf('/')
  return slash === -1 ? '' : host.slice(slash).replace(/\/$/u, '')
}

/**
 * A `wrangler deploy` target as a URL, or `undefined` when it names no page
 * the Worker serves at its root: `example.com (custom domain)` and
 * `example.com/*` give `https://example.com`; a wildcard host, a path route
 * such as `example.com/api/*` (a prefix, not a page) and non-route targets
 * give nothing.
 */
export const targetUrl = (target: string): string | undefined => {
  const route = target
    .replace(/ \(.*\)$/u, '')
    .replace(/\/\*$/u, '')
    .trim()
  // Wildcards, and non-route targets such as `schedule: @daily`, aren't pages.
  if (route === '' || /[\s*@]/u.test(route) || routePath(route) !== '') {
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
  assert.ok(cloudflare.workerName.length > 0)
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

/**
 * The Preview deployment's record, from wrangler's `preview` entry. With
 * preview URLs turned off it has none, and the Worker's dashboard page stands
 * in: the deployment is live either way, and recorded so the delete action
 * can find it.
 */
const previewDeployment = (
  entry: PreviewEntry,
  accountId: string
): Deployment => {
  const dashboard = getWorkersLogEndpoint({
    accountId,
    workerName: entry.worker_name
  })
  const url = entry.deployment_urls?.[0]
  const alias = entry.preview_urls?.[0]
  if (url === undefined || alias === undefined) {
    warning(
      `${PREFIX} the Preview has no URL. Turn preview URLs on for the Worker: set preview_urls to true in the Wrangler config.`
    )
  }
  return workersDeployment({
    url: url ?? dashboard,
    alias: alias ?? url ?? dashboard,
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
  entry: DeployEntry & {worker_name: string},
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

/** What the action passes in: the wrangler options less the tag and token. */
type WorkersRunOptions = Omit<WorkersWranglerOptions, 'tag' | 'apiToken'>

/** A version's `MAJOR.MINOR.PATCH`: the parts versions compare by. */
const VERSION_PARTS = 3

/** The numbers of `version`'s `MAJOR.MINOR.PATCH`, less any pre-release. */
const versionParts = (version: string): ReadonlyArray<number> =>
  version.split(/[.-]/u, VERSION_PARTS).map(Number)

/**
 * Whether `version` (an exact `MAJOR.MINOR.PATCH`, with an optional
 * pre-release suffix) is at least `WORKERS_WRANGLER_VERSION_MIN`. A
 * pre-release comes before its release, so one of the minimum is too old.
 */
export const isWorkersWranglerVersion = (version: string): boolean => {
  const have = versionParts(version)
  const need = versionParts(WORKERS_WRANGLER_VERSION_MIN)
  assert.equal(need.length, VERSION_PARTS)
  assert.ok(
    have.every(part => Number.isInteger(part)),
    `Not a version: ${version}`
  )
  const index = have.findIndex((part, at) => part !== need[at])
  if (index === -1) {
    return !version.includes('-')
  }
  return (have[index] ?? 0) > (need[index] ?? 0)
}

/**
 * The Preview name for this run. A `branch` input is used as given, so a
 * name that isn't valid fails; the workflow's own branch is made valid, so
 * branches like Dependabot's still deploy.
 */
const createWorkersDeploymentPreviewName = (
  branchInput: string | undefined,
  contextBranch: string
): Effect.Effect<string, WorkersDeploymentError> => {
  const name = branchInput ?? previewNameFromBranch(contextBranch)
  if (!isPreviewName(name)) {
    return Effect.fail(
      new WorkersDeploymentError({
        message: `${PREFIX} '${branchInput ?? contextBranch}' is not a valid Preview name: at most ${PREVIEW_NAME_LENGTH_MAX} letters, digits and - _ / . + =, starting and ending with a letter or digit. Set the branch input to a valid name.`
      })
    )
  }
  if (name !== (branchInput ?? contextBranch)) {
    info(`${PREFIX} Preview name for branch '${contextBranch}': ${name}`)
  }
  return Effect.succeed(name)
}

/** Runs `wrangler preview` for `previewName` and checks what it reported. */
const createWorkersDeploymentPreview = Effect.fn(
  'createWorkersDeploymentPreview'
)(function* (
  previewName: string,
  options: WorkersWranglerOptions
): Effect.fn.Return<WorkersRun, WorkersDeploymentError> {
  assert.ok(isPreviewName(previewName))
  const {stdout, entry} = yield* wranglerPreview({
    ...options,
    previewName
  }).pipe(Effect.mapError(WorkersDeploymentError.from))

  if (entry === undefined) {
    return yield* WorkersDeploymentError.noEntry('preview')
  }
  return {deployment: previewDeployment(entry, options.accountId), stdout}
})

/** Runs `wrangler deploy` and checks what it reported. */
const createWorkersDeploymentProduction = Effect.fn(
  'createWorkersDeploymentProduction'
)(function* (
  options: WorkersWranglerOptions
): Effect.fn.Return<WorkersRun, WorkersDeploymentError> {
  const {stdout, entry} = yield* wranglerDeploy(options).pipe(
    Effect.mapError(WorkersDeploymentError.from)
  )

  if (entry === undefined) {
    return yield* WorkersDeploymentError.noEntry('deploy')
  }
  // Wrangler's entry allows a null name; the input is the one other source.
  const workerName = entry.worker_name ?? options.workerName
  if (workerName === undefined) {
    return yield* new WorkersDeploymentError({
      message: `${PREFIX} wrangler deploy didn't report the Worker's name. Set cloudflare-worker-name.`
    })
  }
  return {
    deployment: productionDeployment(
      {...entry, worker_name: workerName},
      options.accountId
    ),
    stdout
  }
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
        ...summaryCommitRows({repo, branch, sha}),
        ...summaryUrlRows({...deployment, stdout})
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
  }: WorkersRunOptions & {
    environment: WorkersCloudflare['environment']
    branch: string | undefined
  }) {
    // Checked first: an older wrangler deploys, then reports nothing to record.
    if (!isWorkersWranglerVersion(options.wranglerVersion)) {
      return yield* WorkersDeploymentError.versionTooOld(
        options.wranglerVersion
      )
    }
    const {cloudflareApiToken} = yield* CommonInputs
    const {repo, branch: contextBranch, sha} = yield* GitHubContext
    const branch = branchOverride ?? contextBranch
    const runOptions = {...options, tag: sha, apiToken: cloudflareApiToken}

    const run =
      environment === 'preview'
        ? yield* createWorkersDeploymentPreview(
            yield* createWorkersDeploymentPreviewName(
              branchOverride,
              contextBranch
            ),
            runOptions
          )
        : yield* createWorkersDeploymentProduction(runOptions)
    const {deployment, stdout} = run
    logVerbatim(stdout)
    assert.equal(deployment.environment, environment)

    setDeploymentOutputs(deployment, stdout)

    yield* writeSummary(
      createWorkersDeploymentSummary({...run, branch, sha, repo}),
      WorkersDeploymentError.from
    )

    return {deployment, wranglerOutput: stdout}
  }
)
