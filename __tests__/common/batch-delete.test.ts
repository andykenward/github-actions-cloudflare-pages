import * as core from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import {afterEach, beforeEach, describe, expect, vi} from 'vitest'

import type {FetchResult} from '@/common/cloudflare/types.js'
import type {GitHubGraphQLError} from '@/common/github/api/client.js'

import {batchDelete} from '@/common/batch-delete.js'
import {PayloadV1Inputs} from '@/common/inputs.js'
import {CommonLayer} from '@/common/layer.js'
import {
  DEPLOYMENT,
  WORKERS_PREVIEW,
  WORKERS_PRODUCTION
} from '@/fixtures/github-deployment.js'
import {
  DeactivateAndDeleteGitHubDeploymentAndCommentDocument,
  DeactivateAndDeleteGitHubDeploymentDocument,
  DeploymentStatusState
} from '@/gql/graphql.js'
import RESPONSE_CLOUDFLARE_DEPLOYMENT_DELETE from '@/responses/api.cloudflare.com/pages/deployments/deployments-delete.response.json' with {type: 'json'}
import RESPONSE_CLOUDFLARE_PROJECT_NOT_FOUND from '@/responses/api.cloudflare.com/pages/projects/project-not-found.response.json' with {type: 'json'}
import RESPONSE_CLOUDFLARE_UNAUTHORIZED from '@/responses/api.cloudflare.com/unauthorized.response.json' with {type: 'json'}

import type {MockApi} from '../helpers/api.js'

import {
  MOCK_ACCOUNT_ID,
  MOCK_API_PATH_DEPLOYMENTS_DELETE,
  MOCK_API_PATH_WORKERS_PREVIEW_DEPLOYMENT,
  MOCK_DEPLOYMENT_ID,
  MOCK_PROJECT_NAME,
  setMockApi
} from '../helpers/api.js'

vi.mock(import('@actions/core'))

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

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('batchDelete', () => {
  let mockApi: MockApi

  /** The Pages DELETE, answered with `response`. */
  const interceptPagesDelete = (
    response: FetchResult<unknown> = RESPONSE_CLOUDFLARE_DEPLOYMENT_DELETE,
    status = 200
  ): void => {
    mockApi.interceptCloudflare(
      MOCK_API_PATH_DEPLOYMENTS_DELETE,
      response,
      status,
      'DELETE'
    )
  }

  /**
   * The one GitHub request that follows the Cloudflare DELETE — with the
   * comment deletion only when the deployment has a comment.
   */
  const interceptGitHubDelete = ({
    errors,
    withComment = true,
    withData = true,
    logUrl = `https://dash.cloudflare.com/mock-cloudflare-account-id/pages/view/mock-cloudflare-project-name/${MOCK_DEPLOYMENT_ID}`
  }: {
    errors?: GitHubGraphQLError[]
    withComment?: boolean
    /** `false` for a request GitHub rejected before running any mutation. */
    withData?: boolean
    logUrl?: string
  } = {}): void => {
    // Same key order as `batchDelete` sends: the body must match exactly.
    const variables = {
      status: {
        deploymentId: 'DE_kwDOJn0nrM5U35aT',
        environment: 'preview',
        environmentUrl: ENVIRONMENT_URL,
        logUrl,
        state: DeploymentStatusState.Inactive,
        autoInactive: false
      },
      deployment: {id: 'DE_kwDOJn0nrM5U35aT'}
    }
    // As GitHub answers: a field that errors is null.
    const answer = (field: string) =>
      errors?.some(({path}) => path?.[0] === field)
        ? null
        : {clientMutationId: null}
    const data = {
      createDeploymentStatus: answer('createDeploymentStatus'),
      deleteDeployment: answer('deleteDeployment')
    }

    if (withComment) {
      mockApi.interceptGithub(
        {
          query: DeactivateAndDeleteGitHubDeploymentAndCommentDocument,
          variables: {...variables, comment: {id: 'IC_kwDOJn0nrM55B77z'}}
        },
        withData
          ? {
              data: {...data, deleteIssueComment: answer('deleteIssueComment')},
              errors
            }
          : // GitHub omits `data` when it ran nothing.
            {errors}
      )
    } else {
      mockApi.interceptGithub(
        {query: DeactivateAndDeleteGitHubDeploymentDocument, variables},
        withData ? {data, errors} : {errors}
      )
    }
  }

  /** The Pages DELETE, then the GitHub request. */
  const interceptDeletes = (
    options?: Parameters<typeof interceptGitHubDelete>[0]
  ): void => {
    interceptPagesDelete()
    interceptGitHubDelete(options)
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

      expect(yield* batchDelete(DEPLOYMENT)).toStrictEqual({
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
        yield* batchDelete({
          ...DEPLOYMENT,
          payload: {
            cloudflare: {
              id: MOCK_DEPLOYMENT_ID,
              projectName: MOCK_PROJECT_NAME,
              accountId: MOCK_ACCOUNT_ID
            },
            url: ENVIRONMENT_URL
          }
        })
      ).toStrictEqual({...ROW, commentId: undefined, success: true})
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect(
    'fails the row when GitHub refuses the deletion, naming what is left',
    () =>
      Effect.gen(function* () {
        expect.assertions(2)

        const errors = [
          errorAt('createDeploymentStatus'),
          errorAt('deleteDeployment'),
          errorAt('deleteIssueComment')
        ]
        interceptDeletes({errors})

        expect(yield* batchDelete(DEPLOYMENT)).toStrictEqual({
          ...ROW,
          success: false,
          error: `Still on GitHub: the deployment and its comment: ${JSON.stringify(errors)}`
        })
        expect(core.warning).toHaveBeenCalledWith(
          `delete - GitHub reported errors deleting deployment ${ROW.deploymentId}: ${JSON.stringify(errors)}`
        )
      }).pipe(Effect.provide(TestLayer))
  )

  it.effect('succeeds with a warning when only the comment is left', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      const errors = [errorAt('deleteIssueComment')]
      interceptDeletes({errors})

      expect(yield* batchDelete(DEPLOYMENT)).toStrictEqual({
        ...ROW,
        success: true,
        warning: `Still on GitHub: the comment: ${JSON.stringify(errors)}`
      })
      expect(core.warning).toHaveBeenCalledWith(
        `delete - GitHub reported errors deleting deployment ${ROW.deploymentId}: ${JSON.stringify(errors)}`
      )
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("says so when GitHub can't find the comment", () =>
    Effect.gen(function* () {
      expect.assertions(1)

      const errors = [{...errorAt('deleteIssueComment'), type: 'NOT_FOUND'}]
      interceptDeletes({errors})

      expect(yield* batchDelete(DEPLOYMENT)).toStrictEqual({
        ...ROW,
        success: true,
        warning: `The comment is already gone, or github-token can't see it: ${JSON.stringify(errors)}`
      })
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect('fails the row when the whole GitHub request errors', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      // No `path`: GitHub ran none of the mutations.
      const errors = [
        {type: 'RATE_LIMITED', message: 'API rate limit exceeded'}
      ]
      interceptDeletes({errors, withData: false})

      expect(yield* batchDelete(DEPLOYMENT)).toStrictEqual({
        ...ROW,
        success: false,
        error: `Still on GitHub: the deployment and its comment: ${JSON.stringify(errors)}`
      })
      expect(core.warning).toHaveBeenCalledWith(
        `delete - GitHub reported errors deleting deployment ${ROW.deploymentId}: ${JSON.stringify(errors)}`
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

      expect(yield* batchDelete(DEPLOYMENT)).toStrictEqual({
        ...ROW,
        success: false,
        error: `Still on GitHub: the deployment and its comment: ${JSON.stringify(errors)}`
      })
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

        expect(yield* batchDelete(DEPLOYMENT)).toStrictEqual({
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

  it.effect('counts a deployment of a deleted Pages project as deleted', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      interceptPagesDelete(RESPONSE_CLOUDFLARE_PROJECT_NOT_FOUND, 404)
      interceptGitHubDelete()

      expect(yield* batchDelete(DEPLOYMENT)).toStrictEqual({
        ...ROW,
        success: true
      })
      expect(core.warning).toHaveBeenCalledWith(
        `Cloudflare Pages project ${MOCK_PROJECT_NAME} no longer exists, so neither does deployment ${MOCK_DEPLOYMENT_ID}`
      )
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect(
    'fails the row when the project a V1 payload takes from an input is gone',
    () =>
      Effect.gen(function* () {
        expect.assertions(1)

        // An input's project name may be a typo, which gives the same error.
        interceptPagesDelete(RESPONSE_CLOUDFLARE_PROJECT_NOT_FOUND, 404)

        expect(
          yield* batchDelete({
            ...DEPLOYMENT,
            payload: {
              url: ENVIRONMENT_URL,
              commentId: ROW.commentId,
              cloudflareId: MOCK_DEPLOYMENT_ID
            }
          })
        ).toStrictEqual({
          ...ROW,
          success: false,
          error: 'Deleting Cloudflare deployment failed'
        })
      }).pipe(Effect.provide(TestLayer))
  )

  it.effect('returns a failed row and warns with the deployment id', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      expect(
        yield* batchDelete({...DEPLOYMENT, payload: 'not json'})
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

  it.effect.each([
    {
      cloudflare: WORKERS_PREVIEW,
      deletePath: MOCK_API_PATH_WORKERS_PREVIEW_DEPLOYMENT
    },
    {cloudflare: WORKERS_PRODUCTION, deletePath: undefined}
  ])(
    'deletes a Workers $cloudflare.environment deployment with its own API',
    ({cloudflare, deletePath}) =>
      Effect.gen(function* () {
        expect.assertions(1)

        // Production is never deleted from Cloudflare: no interceptor.
        if (deletePath !== undefined) {
          mockApi.interceptCloudflare(
            deletePath,
            RESPONSE_CLOUDFLARE_DEPLOYMENT_DELETE,
            200,
            'DELETE'
          )
        }
        interceptGitHubDelete({
          withComment: false,
          logUrl: `https://dash.cloudflare.com/${MOCK_ACCOUNT_ID}/workers/services/view/worker/production`
        })

        expect(
          yield* batchDelete({
            ...DEPLOYMENT,
            payload: {cloudflare, url: ENVIRONMENT_URL}
          })
        ).toStrictEqual({...ROW, commentId: undefined, success: true})
      }).pipe(Effect.provide(TestLayer))
  )
})
