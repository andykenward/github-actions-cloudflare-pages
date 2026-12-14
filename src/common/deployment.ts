import assert from 'node:assert/strict'

import {setOutput} from '@actions/core'
import * as Effect from 'effect/Effect'

import type {Repo} from './github/context.js'
import type {PayloadGithubDeploymentV2} from './github/deployment/types.js'

import {
  getPagesLogEndpoint,
  getWorkersLogEndpoint
} from './cloudflare/api/endpoints.js'
import {isWorkersCloudflare} from './github/deployment/types.js'
import {code, escapeHtml, githubUrl, headerRow, link} from './html.js'
import {writeSummary} from './summary.js'

/** Where a deployment lives on Cloudflare, as its payload records it. */
export type DeploymentCloudflare = PayloadGithubDeploymentV2['cloudflare']

/**
 * A finished Cloudflare deployment, whichever product it is on: what the pull
 * request comment and the GitHub Deployment record about it. Everything that
 * follows from the product comes from `cloudflareFacts(cloudflare)`.
 */
export type Deployment = {
  /** The URL that always points to this deployment. */
  url: string
  /** The URL that follows the branch, or `url` when there is none. */
  alias: string
  /** The Cloudflare environment: production or preview. */
  environment: string
  /** Recorded in the payload, for the delete action to find it by. */
  cloudflare: DeploymentCloudflare
}

/** What a deployment's product makes of it, for the comment and records. */
export type CloudflareFacts = {
  /** The Cloudflare product, as the comment and descriptions word it. */
  product: 'Cloudflare Pages' | 'Cloudflare Workers'
  /** What `name` is, as the comment words it. */
  nameLabel: 'Project' | 'Worker'
  name: string
  /** The deployment's page in the Cloudflare dashboard. */
  logUrl: string
  /**
   * Whether a URL that is also the branch URL is shown once, as `URL`. Pages
   * keeps its two labelled lines, which workflows may read from the comment.
   */
  sameUrlShownOnce: boolean
}

/** The one place that branches on which product a deployment is. */
export const cloudflareFacts = (
  cloudflare: DeploymentCloudflare
): CloudflareFacts => {
  assert.ok(cloudflare.id.length > 0)
  assert.ok(cloudflare.accountId.length > 0)
  const facts: CloudflareFacts = isWorkersCloudflare(cloudflare)
    ? {
        product: 'Cloudflare Workers',
        nameLabel: 'Worker',
        name: cloudflare.workerName,
        logUrl: getWorkersLogEndpoint(cloudflare),
        sameUrlShownOnce: true
      }
    : {
        product: 'Cloudflare Pages',
        nameLabel: 'Project',
        name: cloudflare.projectName,
        logUrl: getPagesLogEndpoint(cloudflare),
        sameUrlShownOnce: false
      }
  assert.ok(URL.canParse(facts.logUrl))
  return facts
}

/** The job summary's branch and commit rows, linked to GitHub. */
const summaryCommitRows = ({
  repo,
  branch,
  sha
}: {
  repo: Repo
  branch: string
  sha: string
}): Array<Array<string>> => {
  assert.ok(branch.length > 0)
  assert.ok(sha.length > 0)
  return [
    [
      'Branch:',
      link(githubUrl(repo.owner, repo.repo, 'tree', branch), code(branch))
    ],
    [
      'Commit Hash:',
      link(githubUrl(repo.owner, repo.repo, 'commit', sha), code(sha))
    ]
  ]
}

/**
 * The deployment's URLs as the comment and summary label them. When the URL
 * that follows the branch is the deployment's own (a Workers production
 * deploy), a Workers deployment shows it once; Pages labels it both ways, as
 * it always has (`sameUrlShownOnce`).
 */
export const deploymentUrls = ({
  url,
  alias,
  cloudflare
}: Pick<Deployment, 'url' | 'alias' | 'cloudflare'>): ReadonlyArray<
  readonly [label: string, url: string]
> => {
  assert.ok(url.length > 0)
  assert.ok(alias.length > 0)
  return url === alias && cloudflareFacts(cloudflare).sameUrlShownOnce
    ? [['URL', url]]
    : [
        ['Preview URL', url],
        ['Branch Preview URL', alias]
      ]
}

/** The job summary's URL and wrangler output rows. */
const summaryUrlRows = ({
  url,
  alias,
  cloudflare,
  stdout
}: Pick<Deployment, 'url' | 'alias' | 'cloudflare'> & {
  stdout: string
}): Array<Array<string>> => {
  const rows = deploymentUrls({url, alias, cloudflare}).map(([label, href]) => [
    `${label}:`,
    link(href, escapeHtml(href))
  ])
  assert.ok(rows.length > 0)
  return [...rows, ['Wrangler Output:', escapeHtml(stdout)]]
}

/** The deploy actions' outputs, the same for both products. */
const reportDeploymentOutputs = (
  {url, environment, alias, cloudflare}: Deployment,
  stdout: string
): void => {
  assert.ok(cloudflare.id.length > 0)
  assert.ok(url.length > 0)
  setOutput('id', cloudflare.id)
  setOutput('url', url)
  setOutput('environment', environment)
  setOutput('alias', alias)
  setOutput('wrangler', stdout)
}

/** A job summary row: a label and its cell, built with `src/common/html.ts`. */
export type SummaryRow = Array<string>

/**
 * Sets the outputs and writes the job summary, the same table for both
 * products: `leadingRows` go after the environment, `trailingRows` after the
 * commit. `branch` and `sha` are the ones Cloudflare deployed.
 */
export const reportDeployment = Effect.fn('reportDeployment')(function* <E>(
  {
    deployment,
    stdout,
    repo,
    branch,
    sha,
    leadingRows = [],
    trailingRows = []
  }: {
    deployment: Deployment
    stdout: string
    repo: Repo
    branch: string
    sha: string
    leadingRows?: ReadonlyArray<SummaryRow>
    trailingRows?: ReadonlyArray<SummaryRow>
  },
  mapError: (cause: unknown) => E
) {
  reportDeploymentOutputs(deployment, stdout)
  const {product} = cloudflareFacts(deployment.cloudflare)
  yield* writeSummary(
    summary =>
      summary
        .addHeading(`${product} Deployment`)
        .addBreak()
        .addTable([
          headerRow('Name', 'Result'),
          ['Environment:', escapeHtml(deployment.environment)],
          ...leadingRows,
          ...summaryCommitRows({repo, branch, sha}),
          ...trailingRows,
          ...summaryUrlRows({...deployment, stdout})
        ]),
    mapError
  )
})
