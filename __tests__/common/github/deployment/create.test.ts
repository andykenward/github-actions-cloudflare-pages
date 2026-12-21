import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import {afterEach, beforeEach, describe, expect, vi} from 'vitest'

import type {PagesDeployment} from '@/common/cloudflare/types.js'
import type {GraphqlResponse} from '@/common/github/api/client.js'
import type {Environment} from '@/common/github/environment.js'
import type {CreateGitHubDeploymentMutation} from '@/gql/graphql.js'
import type {MockApi} from '@/tests/helpers/api.js'

import {pagesDeployment} from '@/common/cloudflare/deployment/create.js'
import {createGitHubDeployment} from '@/common/github/deployment/create.js'
import {CommonLayer} from '@/common/layer.js'
import {WORKERS_PREVIEW} from '@/fixtures/github-deployment.js'
import {
  CreateGitHubDeploymentDocument,
  CreateGitHubDeploymentStatusDocument,
  DeploymentStatusState
} from '@/gql/graphql.js'
import RESPONSE_DEPLOYMENTS from '@/responses/api.cloudflare.com/pages/deployments/deployments.response.json' with {type: 'json'}
import {
  getMockApi,
  MOCK_ACCOUNT_ID,
  MOCK_WORKERS_DEPLOYMENT_ID
} from '@/tests/helpers/api.js'

vi.mock(import('@actions/core'))

const CLOUDFLARE_DEPLOYMENT = RESPONSE_DEPLOYMENTS
  .result[0] as unknown as PagesDeployment

const ENVIRONMENT: Environment = {
  id: 'EN_kwDOJn0nrM5D_l8n',
  name: 'preview',
  refId: 'REF_kwDOJn0nrK9yZWZzL2hlYWRzL21haW4'
}

const GITHUB_DEPLOYMENT_ID = 'DE_kwDOJn0nrM5U35aT'

const COMMENT_ID = 'IC_kwDOJn0nrM5vY7Xq'

/**
 * The JSON the delete action later decodes to find what to remove — written
 * through `PayloadV2`, so its keys come in the schema's order.
 */
const PAYLOAD = `{"url":"https://206e215c.cloudflare-pages-action-a5z.pages.dev","commentId":"${COMMENT_ID}","cloudflare":{"id":"206e215c-33b3-4ce4-adf4-7fc6c9b65483","accountId":"mock-cloudflare-account-id","projectName":"cloudflare-pages-action"}}`

const create = (commentId: string | undefined) =>
  createGitHubDeployment({
    deployment: pagesDeployment(CLOUDFLARE_DEPLOYMENT, MOCK_ACCOUNT_ID),
    commentId,
    environment: ENVIRONMENT
  })

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('createGitHubDeployment', () => {
  let mockApi: MockApi

  /** Expects the `createDeployment` mutation recording `payload`. */
  const interceptCreateDeployment = (
    payload: string,
    response: GraphqlResponse<CreateGitHubDeploymentMutation>
  ) =>
    mockApi.interceptGithub(
      {
        query: CreateGitHubDeploymentDocument,
        variables: {
          input: {
            // The repository of the default `pull_request` test payload.
            repositoryId: 'MDEwOlJlcG9zaXRvcnkxODY4NTMwMDI=',
            refId: ENVIRONMENT.refId,
            environment: 'preview',
            description:
              'Cloudflare Pages Deployment: 206e215c-33b3-4ce4-adf4-7fc6c9b65483',
            payload,
            autoMerge: false,
            requiredContexts: []
          }
        }
      },
      response
    )

  beforeEach(() => {
    mockApi = getMockApi()
  })

  afterEach(async () => {
    mockApi.mockAgent.assertNoPendingInterceptors()
    await mockApi.mockAgent.close()
  })

  it.effect.each([
    {commentId: COMMENT_ID, payload: PAYLOAD},
    {
      // A `push`, or a pull request that was closed: no comment was posted.
      commentId: undefined,
      payload:
        '{"url":"https://206e215c.cloudflare-pages-action-a5z.pages.dev","cloudflare":{"id":"206e215c-33b3-4ce4-adf4-7fc6c9b65483","accountId":"mock-cloudflare-account-id","projectName":"cloudflare-pages-action"}}'
    }
  ])(
    'records the deployment and marks it successful (commentId: $commentId)',
    ({commentId, payload}) =>
      Effect.gen(function* () {
        expect.assertions(1)

        // The interceptor matches the request body, so it pins the payload.
        interceptCreateDeployment(payload, {
          data: {createDeployment: {deployment: {id: GITHUB_DEPLOYMENT_ID}}}
        })
        mockApi.interceptGithub(
          {
            query: CreateGitHubDeploymentStatusDocument,
            variables: {
              input: {
                deploymentId: GITHUB_DEPLOYMENT_ID,
                environment: 'preview',
                environmentUrl:
                  'https://206e215c.cloudflare-pages-action-a5z.pages.dev',
                logUrl:
                  'https://dash.cloudflare.com/mock-cloudflare-account-id/pages/view/cloudflare-pages-action/206e215c-33b3-4ce4-adf4-7fc6c9b65483',
                state: DeploymentStatusState.Success,
                autoInactive: false
              }
            }
          },
          {data: {createDeploymentStatus: {clientMutationId: null}}}
        )

        expect(yield* create(commentId)).toBeUndefined()
      }).pipe(Effect.provide(CommonLayer))
  )

  it.effect.each([
    {response: 'no createDeployment', data: {createDeployment: null}},
    {response: 'no deployment', data: {createDeployment: {deployment: null}}}
  ])(
    'fails without setting a status when the response has $response',
    ({data}) =>
      Effect.gen(function* () {
        expect.assertions(2)

        // No status interceptor: had one been sent, the unmatched request
        // would fail with a `GitHubApiError` instead.
        interceptCreateDeployment(PAYLOAD, {data})

        const error = yield* Effect.flip(create(COMMENT_ID))

        expect(error._tag).toBe('GitHubDeploymentError')
        expect(error.message).toBe(
          'GitHub Deployment: GitHub deployment id is required'
        )
      }).pipe(Effect.provide(CommonLayer))
  )

  it.effect(
    'fails with the GraphQL error when the token may not create deployments',
    () =>
      Effect.gen(function* () {
        expect.assertions(2)

        interceptCreateDeployment(PAYLOAD, {
          data: {createDeployment: null},
          errors: [
            {
              type: 'FORBIDDEN',
              path: ['createDeployment'],
              message: 'Resource not accessible by integration'
            }
          ]
        })

        const error = yield* Effect.flip(create(COMMENT_ID))

        expect(error._tag).toBe('GitHubApiError')
        expect(error.message).toContain(
          'Resource not accessible by integration'
        )
      }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('records a Workers deployment with its own payload', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      const url = 'https://3bf3e78f-worker.example.workers.dev'
      const logUrl =
        'https://dash.cloudflare.com/mock-cloudflare-account-id/workers/services/view/worker/production'
      mockApi.interceptGithub(
        {
          query: CreateGitHubDeploymentDocument,
          variables: {
            input: {
              repositoryId: 'MDEwOlJlcG9zaXRvcnkxODY4NTMwMDI=',
              refId: ENVIRONMENT.refId,
              environment: 'preview',
              description:
                'Cloudflare Workers Deployment: workers-deployment-id',
              // No `projectName`: a delete action without Workers support
              // rejects it rather than calling the Pages API.
              payload: `{"url":"${url}","cloudflare":{"id":"workers-deployment-id","accountId":"mock-cloudflare-account-id","workerName":"worker","environment":"preview","previewId":"preview-id"}}`,
              autoMerge: false,
              requiredContexts: []
            }
          }
        },
        {data: {createDeployment: {deployment: {id: GITHUB_DEPLOYMENT_ID}}}}
      )
      mockApi.interceptGithub(
        {
          query: CreateGitHubDeploymentStatusDocument,
          variables: {
            input: {
              deploymentId: GITHUB_DEPLOYMENT_ID,
              environment: 'preview',
              environmentUrl: url,
              logUrl,
              state: DeploymentStatusState.Success,
              autoInactive: false
            }
          }
        },
        {data: {createDeploymentStatus: {clientMutationId: null}}}
      )

      expect(
        yield* createGitHubDeployment({
          deployment: {
            product: 'Cloudflare Workers',
            id: MOCK_WORKERS_DEPLOYMENT_ID,
            url,
            alias: 'https://feature-x-worker.example.workers.dev',
            environment: 'preview',
            name: 'worker',
            logUrl,
            cloudflare: WORKERS_PREVIEW
          },
          commentId: undefined,
          environment: ENVIRONMENT
        })
      ).toBeUndefined()
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect(
    'refuses a Workers deployment whose cloudflare has a projectName',
    () =>
      Effect.gen(function* () {
        expect.assertions(1)

        // No interceptor: the payload fails to encode before any request, so
        // it is never written as the Pages deployment its projectName fits.
        const cloudflare = {...WORKERS_PREVIEW, projectName: 'project'}
        const exit = yield* Effect.exit(
          createGitHubDeployment({
            deployment: {
              product: 'Cloudflare Workers',
              id: MOCK_WORKERS_DEPLOYMENT_ID,
              url: 'https://3bf3e78f-worker.example.workers.dev',
              alias: 'https://feature-x-worker.example.workers.dev',
              environment: 'preview',
              name: 'worker',
              logUrl: 'https://dash.cloudflare.com/mock-cloudflare-account-id',
              cloudflare
            },
            commentId: undefined,
            environment: ENVIRONMENT
          })
        )

        expect(Exit.hasDies(exit)).toBe(true)
      }).pipe(Effect.provide(CommonLayer))
  )
})
