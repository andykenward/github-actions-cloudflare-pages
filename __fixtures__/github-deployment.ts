import type {GitHubDeployment} from '@/common/github/deployment/get.js'
import type {WorkersCloudflare} from '@/common/github/deployment/types.js'

import {
  MOCK_ACCOUNT_ID,
  MOCK_DEPLOYMENT_ID,
  MOCK_PREVIEW_ID,
  MOCK_PROJECT_NAME,
  MOCK_WORKER_NAME,
  MOCK_WORKERS_DEPLOYMENT_ID
} from '@/tests/helpers/api.js'

/** A listed deployment, as `getGitHubDeployments` decodes one. */
export const DEPLOYMENT: GitHubDeployment = {
  node_id: 'DE_kwDOJn0nrM5U35aT',
  environment: 'preview',
  payload: {
    cloudflare: {
      id: MOCK_DEPLOYMENT_ID,
      projectName: MOCK_PROJECT_NAME,
      accountId: MOCK_ACCOUNT_ID
    },
    url: 'https://4834e1f5.cloudflare-pages-action-a5z.pages.dev',
    commentId: 'IC_kwDOJn0nrM55B77z'
  }
}

/** The `cloudflare` payload of a Workers preview deployment. */
export const WORKERS_PREVIEW = {
  id: MOCK_WORKERS_DEPLOYMENT_ID,
  accountId: MOCK_ACCOUNT_ID,
  workerName: MOCK_WORKER_NAME,
  environment: 'preview',
  previewId: MOCK_PREVIEW_ID
} as const satisfies WorkersCloudflare

/** The `cloudflare` payload of a Workers production deployment. */
export const WORKERS_PRODUCTION = {
  id: 'workers-version-id',
  accountId: MOCK_ACCOUNT_ID,
  workerName: MOCK_WORKER_NAME,
  environment: 'production'
} as const satisfies WorkersCloudflare
