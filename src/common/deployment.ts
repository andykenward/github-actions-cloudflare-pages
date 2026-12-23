import type * as Effect from 'effect/Effect'

import {setOutput} from '@actions/core'
import * as Context from 'effect/Context'

import type {Repo} from './github/context.js'
import type {PayloadCloudflare} from './github/deployment/types.js'

import {code, githubUrl, link} from './html.js'

export type Deployment = {
  product: 'Cloudflare Pages' | 'Cloudflare Workers'
  id: string
  /** The URL that always points to this deployment. */
  url: string
  /** The URL that follows the branch, or `url` when there is none. */
  alias: string
  environment: string
  name: string
  logUrl: string
  /** Recorded in the payload, for the delete action to find it by. */
  cloudflare: PayloadCloudflare
}

export type RecordedDeployment = Pick<
  Deployment,
  'product' | 'id' | 'url' | 'logUrl' | 'cloudflare'
>

/**
 * Called by a deploy step with how to find the deployment it created, should
 * the run be cut short: before wrangler starts with a lookup on Cloudflare,
 * which gives `undefined` when there is none, and once wrangler has reported
 * the deployment, with that. The last call counts. `runDeploy` provides it.
 */
export const TrackDeployment = Context.Reference<
  (find: Effect.Effect<RecordedDeployment | undefined, Error>) => void
>('github-actions-cloudflare-pages/common/deployment/TrackDeployment', {
  defaultValue: () => () => {}
})

export const NAME_LABELS = {
  'Cloudflare Pages': 'Project',
  'Cloudflare Workers': 'Worker'
} as const satisfies Record<Deployment['product'], string>

export const setDeploymentOutputs = (
  deployment: Deployment,
  stdout: string
): void => {
  setOutput('id', deployment.id)
  setOutput('url', deployment.url)
  setOutput('environment', deployment.environment)
  setOutput('alias', deployment.alias)
  setOutput('wrangler', stdout)
}

export const deploymentSummaryGitRows = (
  repo: Repo,
  branch: string,
  sha: string
): Array<[string, string]> => [
  [
    'Branch:',
    link(githubUrl(repo.owner, repo.repo, 'tree', branch), code(branch))
  ],
  [
    'Commit Hash:',
    link(githubUrl(repo.owner, repo.repo, 'commit', sha), code(sha))
  ]
]
