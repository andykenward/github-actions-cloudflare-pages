import type {CreateDeploymentStatusInput} from '@/gql/graphql.js'

/**
 * The status every action records on a GitHub Deployment: its Cloudflare URL
 * as the environment URL and the dashboard as the log URL. `autoInactive`
 * is off so one deployment's status never changes another's.
 */
export const deploymentStatusInput = ({
  deploymentId,
  environment,
  url,
  logUrl,
  state
}: {
  deploymentId: string
  environment: string
  url: string
  logUrl: string
  state: CreateDeploymentStatusInput['state']
}): CreateDeploymentStatusInput => ({
  deploymentId,
  environment,
  environmentUrl: url,
  logUrl,
  state,
  autoInactive: false
})
