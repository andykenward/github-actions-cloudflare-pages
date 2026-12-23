import {MockAgent, setGlobalDispatcher} from 'undici'

import type {FetchResult} from '@/common/cloudflare/types.js'
import type {
  GraphqlResponse,
  RequestParams,
  Variables
} from '@/common/github/api/client.js'

/**
 * The header `CloudflareApi`'s middleware sends, from the token
 * `vitest.setup.ts` stubs (`mock-<input name>`). Every Cloudflare interceptor
 * requires it, so a request without it matches none and fails.
 */
const CLOUDFLARE_HEADERS = {authorization: 'Bearer mock-cloudflare-api-token'}

/**
 * A deployments listing whose newest deployment was made on `branch`: without
 * a deployment id, the poll takes the commit's deployment on the `--branch`
 * value only.
 */
export const onBranch = <
  T extends {
    result: ReadonlyArray<{
      deployment_trigger: {metadata: Record<string, unknown>}
    }>
  }
>(
  response: T,
  branch: string
): T => {
  const [first, ...rest] = response.result
  return first === undefined
    ? response
    : {
        ...response,
        result: [
          {
            ...first,
            deployment_trigger: {
              ...first.deployment_trigger,
              metadata: {...first.deployment_trigger.metadata, branch}
            }
          },
          ...rest
        ]
      }
}

export const setMockApi = () => {
  return getMockApi()
}

export const getMockApi = () => {
  const mockAgent = new MockAgent()
  mockAgent.disableNetConnect() // prevent actual requests
  setGlobalDispatcher(mockAgent) // enabled the mock client to intercept requests
  const mockPoolCloudflare = mockAgent.get(`https://api.cloudflare.com`)
  const mockPoolGitHub = mockAgent.get(`https://api.github.com`)

  const interceptCloudflare = <T = unknown>(
    path: string,
    response: FetchResult<T>,
    statusCode?: number,
    method: 'GET' | 'POST' | 'DELETE' = 'GET'
  ) => {
    return mockPoolCloudflare
      .intercept({
        path,
        method,
        headers: CLOUDFLARE_HEADERS
      })
      .reply(statusCode || 200, response)
  }

  /**
   * For a reply `interceptCloudflare` can't give — an empty `204` body or a
   * network error: returns the interceptor for `.reply` / `.replyWithError`.
   */
  const interceptCloudflareRaw = (path: string, method: 'GET' | 'DELETE') =>
    mockPoolCloudflare.intercept({path, method, headers: CLOUDFLARE_HEADERS})

  /**
   * A GitHub REST `GET`, as `GitHubRestApi.paginate` sends. undici matches
   * `query` exactly. The reply is JSON plus any `responseHeaders` (e.g. the
   * `link` header the client follows to the next page).
   */
  const interceptGithubRest = (
    request: {
      path: string
      query?: Record<string, unknown>
      headers?: Record<string, string>
    },
    body: object,
    statusCode = 200,
    responseHeaders: Record<string, string> = {}
  ) => {
    mockPoolGitHub
      .intercept({...request, method: 'GET'})
      .reply(statusCode, body, {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          ...responseHeaders
        }
      })
  }

  const interceptGithub = <T = unknown, V extends Variables = Variables>(
    params: Omit<RequestParams<T, V>, 'options'>,
    response: GraphqlResponse<T>,
    statusCode?: number
  ) => {
    mockPoolGitHub
      .intercept({
        path: '/graphql',
        method: 'POST',
        body: JSON.stringify({
          query: params.query.toString(),
          variables: params.variables
        })
      })
      .reply(statusCode || 200, response)
  }

  return {
    mockAgent,
    interceptCloudflare,
    interceptCloudflareRaw,
    interceptGithub,
    interceptGithubRest
  }
}
export type MockApi = ReturnType<typeof getMockApi>

export const MOCK_ACCOUNT_ID = 'mock-cloudflare-account-id'
export const MOCK_PROJECT_NAME = 'mock-cloudflare-project-name'
/** The id of the fixture deployment, so a GET for it answers with itself. */
export const MOCK_DEPLOYMENT_ID = '206e215c-33b3-4ce4-adf4-7fc6c9b65483'

const MOCK_API_PATH_PROJECT = `/client/v4/accounts/${MOCK_ACCOUNT_ID}/pages/projects/${MOCK_PROJECT_NAME}`
export const MOCK_API_PATH_DEPLOYMENTS = `${MOCK_API_PATH_PROJECT}/deployments`
export const MOCK_API_PATH_DEPLOYMENT = `${MOCK_API_PATH_DEPLOYMENTS}/${MOCK_DEPLOYMENT_ID}`
export const MOCK_API_PATH_DEPLOYMENTS_DELETE = `${MOCK_API_PATH_PROJECT}/deployments/${MOCK_DEPLOYMENT_ID}?force=true`

export const MOCK_WORKER_NAME = 'worker'
export const MOCK_PREVIEW_ID = 'preview-id'
export const MOCK_WORKERS_DEPLOYMENT_ID = 'workers-deployment-id'
export const MOCK_API_PATH_WORKERS_PREVIEWS = `/client/v4/accounts/${MOCK_ACCOUNT_ID}/workers/workers/${MOCK_WORKER_NAME}/previews`
export const MOCK_API_PATH_WORKERS_PREVIEW = `${MOCK_API_PATH_WORKERS_PREVIEWS}/${MOCK_PREVIEW_ID}`
export const MOCK_API_PATH_WORKERS_PREVIEW_DEPLOYMENT = `${MOCK_API_PATH_WORKERS_PREVIEW}/deployments/${MOCK_WORKERS_DEPLOYMENT_ID}`

/** The GitHub REST path listing the test repository's deployments. */
export const MOCK_GITHUB_PATH_DEPLOYMENTS =
  '/repos/andykenward/github-actions-cloudflare-pages/deployments'
