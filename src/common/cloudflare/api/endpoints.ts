import {url} from '@/common/html.js'

export type CloudflareApiEndpoint = {
  accountId: string
  projectName: string
}

const DASHBOARD = 'https://dash.cloudflare.com'

/** The Pages deployment's page in the Cloudflare dashboard, with its build log. */
export const getCloudflareLogEndpoint = ({
  id,
  accountId,
  projectName
}: {
  id: string
} & CloudflareApiEndpoint): string =>
  url(DASHBOARD, accountId, 'pages', 'view', projectName, id)

/**
 * The Worker's page in the Cloudflare dashboard. The dashboard has no page
 * per Workers deployment.
 */
export const getWorkersLogEndpoint = ({
  accountId,
  workerName
}: {
  accountId: string
  workerName: string
}): string =>
  url(
    DASHBOARD,
    accountId,
    'workers',
    'services',
    'view',
    workerName,
    'production'
  )
