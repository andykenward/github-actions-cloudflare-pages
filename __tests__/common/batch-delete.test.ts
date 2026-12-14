import * as core from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import {afterEach, beforeEach, describe, expect, vi} from 'vitest'

import type {FetchResult} from '@/common/cloudflare/types.js'
import type {GitHubGraphQLError} from '@/common/github/api/client.js'
import type {GitHubDeployment} from '@/common/github/deployment/types.js'

import {batchDelete, batchDeletePlan} from '@/common/batch-delete.js'
import {workersPreviewKey} from '@/common/cloudflare/workers/delete.js'
import {classifyDeployment} from '@/common/github/deployment/payload.js'
import {PayloadV1Inputs} from '@/common/inputs.js'
import {CommonLayer} from '@/common/layer.js'
import {
  DEPLOYMENT,
  WORKERS_PREVIEW_DEPLOYMENT,
  WORKERS_PRODUCTION_DEPLOYMENT
} from '@/fixtures/github-deployment.js'
import {
  DeactivateAndDeleteGitHubDeploymentAndCommentDocument,
  DeactivateAndDeleteGitHubDeploymentDocument,
  DeploymentStatusState
} from '@/gql/graphql.js'
import RESPONSE_CLOUDFLARE_DEPLOYMENT_DELETE from '@/responses/api.cloudflare.com/pages/deployments/deployments-delete.response.json' with {type: 'json'}
import RESPONSE_PROJECT_NOT_FOUND from '@/responses/api.cloudflare.com/pages/projects/project-not-found.response.json' with {type: 'json'}
import RESPONSE_CLOUDFLARE_UNAUTHORIZED from '@/responses/api.cloudflare.com/unauthorized.response.json' with {type: 'json'}
import RESPONSE_WORKERS_ACTIVE from '@/responses/api.cloudflare.com/workers/previews/deployment-active.response.json' with {type: 'json'}
import RESPONSE_WORKERS_DELETE from '@/responses/api.cloudflare.com/workers/previews/deployment-delete.response.json' with {type: 'json'}
import RESPONSE_WORKERS_LIST from '@/responses/api.cloudflare.com/workers/previews/deployments-list.response.json' with {type: 'json'}
import RESPONSE_WORKERS_PREVIEW_DELETE from '@/responses/api.cloudflare.com/workers/previews/preview-delete.response.json' with {type: 'json'}
import {
  MOCK_PREVIEW_DEPLOYMENT_ID,
  MOCK_PREVIEW_DEPLOYMENT_URL,
  MOCK_PREVIEW_ID,
  MOCK_WORKER_NAME,
  MOCK_WORKER_URL,
  MOCK_WORKER_VERSION_ID
} from '@/tests/helpers/api.js'

import type {MockApi} from '../helpers/api.js'

import {
  MOCK_ACCOUNT_ID,
  MOCK_API_PATH_DEPLOYMENTS_DELETE,
  MOCK_API_PATH_PREVIEW_DELETE,
  MOCK_API_PATH_PREVIEW_DEPLOYMENT_DELETE,
  MOCK_API_PATH_PREVIEW_DEPLOYMENTS_LIST,
  MOCK_DEPLOYMENT_ID,
  MOCK_PROJECT_NAME,
  MOCK_WORKER_LOG_URL,
  setMockApi
} from '../helpers/api.js'

vi.mock(import('@actions/core'))

/** The Workers deployments the run deletes: the fixture's preview. */
const DELETING: ReadonlySet<string> = new Set([MOCK_PREVIEW_DEPLOYMENT_ID])

const TestLayer = Layer.mergeAll(CommonLayer, PayloadV1Inputs.layer)

const ENVIRONMENT_URL = 'https://4834e1f5.cloudflare-pages-action-a5z.pages.dev'

const ROW = {
  commentId: 'IC_kwDOJn0nrM55B77z',
  deploymentId: 'DE_kwDOJn0nrM5U35aT',
  environment: 'preview',
  environmentUrl: ENVIRONMENT_URL
}

const errorAt = (field: string): GitHubGraphQLError => ({
  type: 'FORBIDDEN',
  path: [field],
  message: `${field} failed`
})

/** Deletes `deployment` as `run` does, with its payload classified first. */
const deleteOne = (
  deployment: GitHubDeployment,
  deleting: ReadonlySet<string>
) =>
  batchDelete(classifyDeployment(deployment), {
    workersDeleting: deleting,
    previews: new Map()
  })

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('batchDelete', () => {
  let mockApi: MockApi

  /**
   * The one GitHub request `batchDelete` sends after the Cloudflare delete —
   * with the comment deletion only when the deployment has a comment. Same key
   * order as `batchDelete` sends: the body must match exactly.
   */
  const interceptGitHubDelete = ({
    deploymentId,
    environment,
    environmentUrl,
    logUrl,
    commentId,
    errors,
    withData = true
  }: {
    deploymentId: string
    environment: string
    environmentUrl: string
    logUrl: string
    commentId?: string
    errors?: GitHubGraphQLError[]
    /** `false` for a request GitHub rejected before running any mutation. */
    withData?: boolean
  }): void => {
    const variables = {
      status: {
        deploymentId,
        environment,
        environmentUrl,
        logUrl,
        state: DeploymentStatusState.Inactive,
        autoInactive: false
      },
      deployment: {id: deploymentId}
    }
    const data = {
      createDeploymentStatus: {clientMutationId: null},
      deleteDeployment: {clientMutationId: null}
    }
    if (commentId === undefined) {
      mockApi.interceptGithub(
        {query: DeactivateAndDeleteGitHubDeploymentDocument, variables},
        withData ? {data, errors} : {errors}
      )
      return
    }
    mockApi.interceptGithub(
      {
        query: DeactivateAndDeleteGitHubDeploymentAndCommentDocument,
        variables: {...variables, comment: {id: commentId}}
      },
      withData
        ? {
            data: {...data, deleteIssueComment: {clientMutationId: null}},
            errors
          }
        : // GitHub omits `data` when it ran nothing.
          {errors}
    )
  }

  /** The Pages deployment's Cloudflare DELETE, then its GitHub request. */
  const interceptDeletes = ({
    errors,
    withComment = true,
    withData = true,
    cloudflare = {response: RESPONSE_CLOUDFLARE_DEPLOYMENT_DELETE, status: 200}
  }: {
    errors?: GitHubGraphQLError[]
    withComment?: boolean
    withData?: boolean
    /** What Cloudflare answers the DELETE with. */
    cloudflare?: {response: FetchResult<unknown>; status: number}
  } = {}): void => {
    mockApi.interceptCloudflare(
      MOCK_API_PATH_DEPLOYMENTS_DELETE,
      cloudflare.response,
      cloudflare.status,
      'DELETE'
    )
    interceptGitHubDelete({
      deploymentId: 'DE_kwDOJn0nrM5U35aT',
      environment: 'preview',
      environmentUrl: ENVIRONMENT_URL,
      logUrl: `https://dash.cloudflare.com/mock-cloudflare-account-id/pages/view/mock-cloudflare-project-name/${MOCK_DEPLOYMENT_ID}`,
      ...(withComment && {commentId: 'IC_kwDOJn0nrM55B77z'}),
      errors,
      withData
    })
  }

  beforeEach(() => {
    mockApi = setMockApi()
  })

  afterEach(async () => {
    mockApi.mockAgent.assertNoPendingInterceptors()
    await mockApi.mockAgent.close()
  })

  it.effect('deletes from Cloudflare, then GitHub in one request', () =>
    Effect.gen(function* () {
      expect.assertions(3)

      interceptDeletes()

      expect(yield* deleteOne(DEPLOYMENT, DELETING)).toStrictEqual({
        ...ROW,
        success: true
      })

      expect(core.warning).not.toHaveBeenCalled()

      expect(core.info).toHaveBeenLastCalledWith(
        `delete - GitHub Deployment Deleted: DE_kwDOJn0nrM5U35aT`
      )
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect('leaves comments alone for a deployment without one', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      interceptDeletes({withComment: false})

      expect(
        yield* deleteOne(
          {
            ...DEPLOYMENT,
            payload: {
              cloudflare: {
                id: MOCK_DEPLOYMENT_ID,
                projectName: MOCK_PROJECT_NAME,
                accountId: MOCK_ACCOUNT_ID
              },
              url: ENVIRONMENT_URL
            }
          },
          DELETING
        )
      ).toStrictEqual({...ROW, commentId: undefined, success: true})
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect('fails the row when the status update errors', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      const errors = [
        errorAt('createDeploymentStatus'),
        errorAt('deleteDeployment')
      ]
      interceptDeletes({errors})

      expect(yield* deleteOne(DEPLOYMENT, DELETING)).toStrictEqual({
        ...ROW,
        success: false,
        error: 'Updating GitHub deployment status failed'
      })
      expect(core.warning).toHaveBeenCalledWith(
        `delete - Error updating GitHub deployment status: ${JSON.stringify(errors)}`
      )
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect('succeeds with a warning when a later field errors', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      const errors = [errorAt('deleteIssueComment')]
      interceptDeletes({errors})

      expect(yield* deleteOne(DEPLOYMENT, DELETING)).toStrictEqual({
        ...ROW,
        success: true,
        warning: `Deleting the GitHub deployment or its comment failed: ${JSON.stringify(errors)}`
      })
      expect(core.warning).toHaveBeenCalledWith(
        `delete - Error deleting GitHub deployment or its comment: ${JSON.stringify(errors)}`
      )
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect('fails the row when the whole GitHub request errors', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      // No `path`: GitHub ran none of the mutations.
      const errors = [
        {type: 'RATE_LIMITED', message: 'API rate limit exceeded'}
      ]
      interceptDeletes({errors})

      expect(yield* deleteOne(DEPLOYMENT, DELETING)).toStrictEqual({
        ...ROW,
        success: false,
        error: 'Deleting GitHub deployment failed'
      })
      expect(core.warning).toHaveBeenCalledWith(
        `delete - GitHub ran none of the deployment mutations: ${JSON.stringify(errors)}`
      )
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect('fails the row when GitHub rejects the request as invalid', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      // A static validation error (e.g. a field GitHub removed): no `data`,
      // no `type`, and a `path` that starts with the operation.
      const errors = [
        {
          path: [
            'mutation DeactivateAndDeleteGitHubDeploymentAndComment',
            'deleteDeployment',
            'noSuchField'
          ],
          extensions: {code: 'undefinedField'},
          message:
            "Field 'noSuchField' doesn't exist on type 'DeleteDeploymentPayload'"
        }
      ]
      interceptDeletes({errors, withData: false})

      expect(yield* deleteOne(DEPLOYMENT, DELETING)).toStrictEqual({
        ...ROW,
        success: false,
        error: 'Deleting GitHub deployment failed'
      })
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect('fails the row when GitHub returns neither data nor errors', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      interceptDeletes({withData: false})

      expect(yield* deleteOne(DEPLOYMENT, DELETING)).toStrictEqual({
        ...ROW,
        success: false,
        error: 'Deleting GitHub deployment failed'
      })
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringMatching(
          /^delete - GitHub ran none of the deployment mutations: /u
        )
      )
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect(
    'keeps the GitHub deployment when the Cloudflare delete fails',
    () =>
      Effect.gen(function* () {
        expect.assertions(2)

        // No GitHub intercept: net connect is disabled, so a GitHub request
        // would fail the row with a different error.
        mockApi.interceptCloudflare(
          MOCK_API_PATH_DEPLOYMENTS_DELETE,
          RESPONSE_CLOUDFLARE_UNAUTHORIZED,
          403,
          'DELETE'
        )

        expect(yield* deleteOne(DEPLOYMENT, DELETING)).toStrictEqual({
          ...ROW,
          success: false,
          error: 'Deleting Cloudflare deployment failed'
        })
        // The reason Cloudflare gave.
        expect(core.error).toHaveBeenCalledWith(
          expect.stringContaining('Authentication error [code: 10000]')
        )
      }).pipe(Effect.provide(TestLayer))
  )

  it.effect('returns a failed row and warns with the deployment id', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      expect(
        yield* deleteOne({...DEPLOYMENT, payload: 'not json'}, DELETING)
      ).toStrictEqual({
        success: false,
        error: 'Payload is not valid',
        environment: 'preview',
        deploymentId: 'DE_kwDOJn0nrM5U35aT'
      })

      expect(core.warning).toHaveBeenCalledWith(
        `delete - Error deleting deployment DE_kwDOJn0nrM5U35aT: Payload is not valid`
      )
    }).pipe(Effect.provide(TestLayer))
  )

  describe('workers deployments', () => {
    it.effect('deletes a preview deployment, then its GitHub record', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        mockApi.interceptCloudflare(
          MOCK_API_PATH_PREVIEW_DEPLOYMENT_DELETE,
          RESPONSE_WORKERS_DELETE,
          200,
          'DELETE'
        )
        const url = MOCK_PREVIEW_DEPLOYMENT_URL
        interceptGitHubDelete({
          logUrl: MOCK_WORKER_LOG_URL,
          deploymentId: WORKERS_PREVIEW_DEPLOYMENT.node_id,
          environment: 'preview',
          environmentUrl: url,
          commentId: 'IC_kwDOJn0nrM5WorkersComment'
        })

        expect(
          yield* deleteOne(WORKERS_PREVIEW_DEPLOYMENT, DELETING)
        ).toStrictEqual({
          deploymentId: WORKERS_PREVIEW_DEPLOYMENT.node_id,
          environment: 'preview',
          environmentUrl: url,
          commentId: 'IC_kwDOJn0nrM5WorkersComment',
          success: true
        })
      }).pipe(Effect.provide(TestLayer))
    )

    it.effect(
      'keeps the GitHub record when its Preview holds other deployments',
      () =>
        Effect.gen(function* () {
          expect.assertions(1)

          mockApi.interceptCloudflare(
            MOCK_API_PATH_PREVIEW_DEPLOYMENT_DELETE,
            RESPONSE_WORKERS_ACTIVE,
            409,
            'DELETE'
          )
          // The Preview holds a deployment this run doesn't delete. No GitHub
          // interceptor: deleting the record would fail the test.
          mockApi.interceptCloudflare(
            MOCK_API_PATH_PREVIEW_DEPLOYMENTS_LIST,
            {success: true, errors: [], messages: [], result: [{id: 'other'}]},
            200
          )

          expect(
            yield* deleteOne(WORKERS_PREVIEW_DEPLOYMENT, DELETING)
          ).toStrictEqual({
            deploymentId: WORKERS_PREVIEW_DEPLOYMENT.node_id,
            environment: 'preview',
            environmentUrl: MOCK_PREVIEW_DEPLOYMENT_URL,
            commentId: 'IC_kwDOJn0nrM5WorkersComment',
            success: true,
            warning:
              'Kept: its Preview holds deployments this run does not delete, or too many to check'
          })
        }).pipe(Effect.provide(TestLayer))
    )

    it.effect('deletes only the GitHub record of a production deploy', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        const url = MOCK_WORKER_URL
        // No Cloudflare interceptor: a Cloudflare request would fail the row.
        interceptGitHubDelete({
          logUrl: MOCK_WORKER_LOG_URL,
          deploymentId: WORKERS_PRODUCTION_DEPLOYMENT.node_id,
          environment: 'production',
          environmentUrl: url
        })

        expect(
          yield* deleteOne(WORKERS_PRODUCTION_DEPLOYMENT, DELETING)
        ).toStrictEqual({
          deploymentId: WORKERS_PRODUCTION_DEPLOYMENT.node_id,
          environment: 'production',
          environmentUrl: url,
          commentId: undefined,
          success: true
        })
      }).pipe(Effect.provide(TestLayer))
    )
  })

  describe('a deleted Pages project', () => {
    it.effect('counts the deployment deleted when its payload names it', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        interceptDeletes({
          cloudflare: {response: RESPONSE_PROJECT_NOT_FOUND, status: 404}
        })

        expect((yield* deleteOne(DEPLOYMENT, DELETING)).success).toBe(true)
      }).pipe(Effect.provide(TestLayer))
    )

    it.effect('fails the row when an input names it (a V1 payload)', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        mockApi.interceptCloudflare(
          MOCK_API_PATH_DEPLOYMENTS_DELETE,
          RESPONSE_PROJECT_NOT_FOUND,
          404,
          'DELETE'
        )

        expect(
          yield* deleteOne(
            {
              ...DEPLOYMENT,
              payload: {
                url: ENVIRONMENT_URL,
                commentId: 'IC_kwDOJn0nrM55B77z',
                cloudflareId: MOCK_DEPLOYMENT_ID
              }
            },
            DELETING
          )
        ).toMatchObject({
          success: false,
          error: 'Deleting Cloudflare deployment failed'
        })
      }).pipe(Effect.provide(TestLayer))
    )
  })
})

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('batchDeletePlan', () => {
  let mockApi: MockApi

  beforeEach(() => {
    mockApi = setMockApi()
  })

  afterEach(async () => {
    mockApi.mockAgent.assertNoPendingInterceptors()
    await mockApi.mockAgent.close()
  })

  it.effect('plans no Preview for Pages and production rows', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      // No interceptor: any Cloudflare request would fail.
      const plan = yield* batchDeletePlan(
        [DEPLOYMENT, WORKERS_PRODUCTION_DEPLOYMENT].map(deployment =>
          classifyDeployment(deployment)
        )
      )

      expect(plan).toStrictEqual({
        workersDeleting: new Set([MOCK_WORKER_VERSION_ID]),
        previews: new Map()
      })
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect('lists and deletes a Preview shared by several rows once', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      // One interceptor each: a second listing or DELETE would fail.
      mockApi.interceptCloudflare(
        MOCK_API_PATH_PREVIEW_DEPLOYMENTS_LIST,
        {
          ...RESPONSE_WORKERS_LIST,
          result: [{id: MOCK_PREVIEW_DEPLOYMENT_ID}]
        },
        200
      )
      mockApi.interceptCloudflare(
        MOCK_API_PATH_PREVIEW_DELETE,
        RESPONSE_WORKERS_PREVIEW_DELETE,
        200,
        'DELETE'
      )

      const plan = yield* batchDeletePlan(
        [
          WORKERS_PREVIEW_DEPLOYMENT,
          {...WORKERS_PREVIEW_DEPLOYMENT, node_id: 'DE_second_row'}
        ].map(deployment => classifyDeployment(deployment))
      )

      expect(plan.previews).toStrictEqual(
        new Map([
          [
            workersPreviewKey({
              accountId: MOCK_ACCOUNT_ID,
              workerName: MOCK_WORKER_NAME,
              previewId: MOCK_PREVIEW_ID
            }),
            'delete-record'
          ]
        ])
      )
      expect(core.warning).not.toHaveBeenCalled()
    }).pipe(Effect.provide(TestLayer))
  )
})
