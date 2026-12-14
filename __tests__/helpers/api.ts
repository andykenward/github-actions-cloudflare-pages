import {MockAgent, setGlobalDispatcher} from 'undici'

import type {FetchResult} from '@/common/cloudflare/types.js'
import type {
  GraphqlResponse,
  RequestParams,
  Variables
} from '@/common/github/api/client.js'
import type {GetDeployTargetQuery} from '@/gql/graphql.js'

import {GetDeployTargetDocument} from '@/gql/graphql.js'

/**
 * The header `CloudflareApi`'s middleware sends, from the token
 * `vitest.setup.ts` stubs (`mock-<input name>`). Every Cloudflare interceptor
 * requires it, so a request without it matches none and fails.
 */
const CLOUDFLARE_HEADERS = {authorization: 'Bearer mock-cloudflare-api-token'}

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

/** The GitHub REST path listing the test repository's deployments. */
export const MOCK_GITHUB_PATH_DEPLOYMENTS =
  '/repos/andykenward/github-actions-cloudflare-pages/deployments'

/** The Worker, Preview and deployment of the `__fixtures__/wrangler/` files. */
export const MOCK_WORKER_NAME = 'gha-pages-spike'
export const MOCK_PREVIEW_ID = '08a85d437dc54c4cae54121c024faaac'
/** The URLs and production version of the `__fixtures__/wrangler/` files. */
export const MOCK_PREVIEW_DEPLOYMENT_URL =
  'https://7250a33c-gha-pages-spike.example.workers.dev'
export const MOCK_PREVIEW_URL =
  'https://feature-x-gha-pages-spike.example.workers.dev'
export const MOCK_WORKER_URL = 'https://gha-pages-spike.example.workers.dev'
export const MOCK_WORKER_VERSION_ID = '52be4293-2262-49cc-b721-9bbd4a663001'
/** The Worker's dashboard page, its deployments' log URL. */
export const MOCK_WORKER_LOG_URL = `https://dash.cloudflare.com/${MOCK_ACCOUNT_ID}/workers/services/view/${MOCK_WORKER_NAME}/production`
export const MOCK_PREVIEW_DEPLOYMENT_ID = '7250a33c-b495-4e38-9d67-e802f70ba787'

export const MOCK_API_PATH_PREVIEW_DELETE = `/client/v4/accounts/${MOCK_ACCOUNT_ID}/workers/workers/${MOCK_WORKER_NAME}/previews/${MOCK_PREVIEW_ID}`
/** Listing a Preview's deployments, as the delete action asks for them. */
export const MOCK_API_PATH_PREVIEW_DEPLOYMENTS_LIST = `${MOCK_API_PATH_PREVIEW_DELETE}/deployments?per_page=100`
export const MOCK_API_PATH_PREVIEW_DEPLOYMENT_DELETE = `${MOCK_API_PATH_PREVIEW_DELETE}/deployments/${MOCK_PREVIEW_DEPLOYMENT_ID}`

/** The node id of the pull request in the `pull_request` payload fixture. */
export const MOCK_PULL_REQUEST_NODE_ID = 'MDExOlB1bGxSZXF1ZXN0Mjc5MTQ3NDM3'

/** The ref id GitHub answers `GetDeployTarget` with in tests. */
export const MOCK_REF_ID = 'MDg6Q2hlY2tSdW4xMjM0NTY3ODk='

/** What GitHub returns for an environment that doesn't exist. */
export const MOCK_ENVIRONMENT_MISSING: {
  data: GetDeployTargetQuery
  errors: {type: string; path: string[]; message: string}[]
} = {
  // GitHub's GraphQL answers a missing environment with `null`.
  // oxlint-disable-next-line unicorn/no-null
  data: {repository: {environment: null, ref: {id: MOCK_REF_ID}}},
  errors: [
    {
      type: 'NOT_FOUND',
      path: ['repository', 'environment'],
      message:
        'Could not resolve to an Environment with the name mock-github-environment.'
    }
  ]
}

/**
 * GitHub's answer for the test environment and head ref: `environment`, or
 * `undefined` for one that was never created.
 */
export const interceptEnvironmentAndRef = (
  mockApi: MockApi,
  environment: {name: string; id: string} | undefined
): void => {
  mockApi.interceptGithub(
    {
      query: GetDeployTargetDocument,
      variables: {
        owner: 'andykenward',
        repo: 'github-actions-cloudflare-pages',
        environmentName: 'mock-github-environment',
        qualifiedName: 'mock-github-head-ref',
        // A `pull_request` event names its pull request, so none is looked up.
        byNumber: false,
        byBranch: false
      }
    },
    environment === undefined
      ? MOCK_ENVIRONMENT_MISSING
      : {data: {repository: {environment, ref: {id: MOCK_REF_ID}}}}
  )
}
