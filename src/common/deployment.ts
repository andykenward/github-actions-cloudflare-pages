import assert from 'node:assert/strict'

import {setOutput} from '@actions/core'

import type {Repo} from './github/context.js'
import type {PayloadGithubDeploymentV2} from './github/deployment/types.js'

import {code, escapeHtml, githubUrl, link} from './html.js'

/**
 * A finished Cloudflare deployment, whichever product it is on: what the pull
 * request comment and the GitHub Deployment record about it.
 */
export type Deployment = {
  /** The Cloudflare product, as the comment and descriptions word it. */
  product: 'Cloudflare Pages' | 'Cloudflare Workers'
  id: string
  /** The URL that always points to this deployment. */
  url: string
  /** The URL that follows the branch, or `url` when there is none. */
  alias: string
  /** The Cloudflare environment: production or preview. */
  environment: string
  /** What `name` is, as the comment words it. */
  nameLabel: 'Project' | 'Worker'
  name: string
  /** The deployment's page in the Cloudflare dashboard. */
  logUrl: string
  /** Recorded in the payload, for the delete action to find it by. */
  cloudflare: PayloadGithubDeploymentV2['cloudflare']
}

/** The deploy actions' outputs, the same for both products. */
export const setDeploymentOutputs = (
  {
    id,
    url,
    environment,
    alias
  }: Pick<Deployment, 'id' | 'url' | 'environment' | 'alias'>,
  stdout: string
): void => {
  assert.ok(id.length > 0)
  assert.ok(url.length > 0)
  setOutput('id', id)
  setOutput('url', url)
  setOutput('environment', environment)
  setOutput('alias', alias)
  setOutput('wrangler', stdout)
}

/** The job summary's branch and commit rows, linked to GitHub. */
export const summaryCommitRows = ({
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
 * deploy, or a Pages deployment with no alias), it is shown once.
 */
export const deploymentUrls = ({
  url,
  alias
}: Pick<Deployment, 'url' | 'alias'>): ReadonlyArray<
  readonly [label: string, url: string]
> => {
  assert.ok(url.length > 0)
  assert.ok(alias.length > 0)
  return url === alias
    ? [['URL', url]]
    : [
        ['Preview URL', url],
        ['Branch Preview URL', alias]
      ]
}

/** The job summary's URL and wrangler output rows. */
export const summaryUrlRows = ({
  url,
  alias,
  stdout
}: {
  url: string
  alias: string
  stdout: string
}): Array<Array<string>> => {
  const rows = deploymentUrls({url, alias}).map(([label, href]) => [
    `${label}:`,
    link(href, escapeHtml(href))
  ])
  assert.ok(rows.length > 0)
  return [...rows, ['Wrangler Output:', escapeHtml(stdout)]]
}
