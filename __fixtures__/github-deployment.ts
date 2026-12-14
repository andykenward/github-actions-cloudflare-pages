import type {GitHubDeployment} from '@/common/github/deployment/get.js'
import type {WorkersCloudflare} from '@/common/github/deployment/types.js'

import {
  MOCK_ACCOUNT_ID,
  MOCK_DEPLOYMENT_ID,
  MOCK_PREVIEW_DEPLOYMENT_ID,
  MOCK_PREVIEW_ID,
  MOCK_PROJECT_NAME,
  MOCK_WORKER_NAME,
  MOCK_PREVIEW_DEPLOYMENT_URL,
  MOCK_WORKER_URL,
  MOCK_WORKER_VERSION_ID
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

/** Where the Workers preview deployment below lives. */
export const WORKERS_PREVIEW_CLOUDFLARE: WorkersCloudflare = {
  id: MOCK_PREVIEW_DEPLOYMENT_ID,
  accountId: MOCK_ACCOUNT_ID,
  workerName: MOCK_WORKER_NAME,
  environment: 'preview',
  previewId: MOCK_PREVIEW_ID
}

/** A listed Workers preview deployment, as the Workers action records it. */
export const WORKERS_PREVIEW_DEPLOYMENT: GitHubDeployment = {
  node_id: 'DE_kwDOJn0nrM5WorkersPreview',
  environment: 'preview',
  payload: {
    url: MOCK_PREVIEW_DEPLOYMENT_URL,
    commentId: 'IC_kwDOJn0nrM5WorkersComment',
    cloudflare: WORKERS_PREVIEW_CLOUDFLARE
  }
}

/** A listed Workers production deploy: no Preview, and no comment. */
export const WORKERS_PRODUCTION_DEPLOYMENT: GitHubDeployment = {
  node_id: 'DE_kwDOJn0nrM5WorkersProduction',
  environment: 'production',
  payload: JSON.stringify({
    url: MOCK_WORKER_URL,
    cloudflare: {
      id: MOCK_WORKER_VERSION_ID,
      accountId: MOCK_ACCOUNT_ID,
      workerName: MOCK_WORKER_NAME,
      environment: 'production'
    }
  })
}
