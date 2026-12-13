import type {PayloadGithubDeploymentV2} from './github/deployment/types.js'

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
