import {info, warning} from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import {afterEach, beforeEach, describe, expect, vi} from 'vitest'

import type {FetchResult} from '@/common/cloudflare/types.js'
import type {MockApi} from '@/tests/helpers/api.js'

import {
  DeletingDeploymentIds,
  DeleteWholePreviews,
  deleteWorkersDeployment
} from '@/common/cloudflare/workers/delete.js'
import {
  WORKERS_PREVIEW,
  WORKERS_PRODUCTION
} from '@/fixtures/github-deployment.js'
import RESPONSE_UNAUTHORIZED from '@/responses/api.cloudflare.com/unauthorized.response.json' with {type: 'json'}
import RESPONSE_DELETE from '@/responses/api.cloudflare.com/workers/previews-delete.response.json' with {type: 'json'}
import RESPONSE_DEPLOYMENT_NOT_FOUND from '@/responses/api.cloudflare.com/workers/previews-deployment-not-found.response.json' with {type: 'json'}
import RESPONSE_ACTIVE from '@/responses/api.cloudflare.com/workers/previews-deployments-delete-active.response.json' with {type: 'json'}
import RESPONSE_PREVIEW_NOT_FOUND from '@/responses/api.cloudflare.com/workers/previews-preview-not-found.response.json' with {type: 'json'}
import RESPONSE_WORKER_NOT_FOUND from '@/responses/api.cloudflare.com/workers/previews-worker-not-found.response.json' with {type: 'json'}
import {
  getMockApi,
  MOCK_API_PATH_WORKERS_PREVIEW,
  MOCK_API_PATH_WORKERS_PREVIEW_DEPLOYMENT,
  MOCK_WORKERS_DEPLOYMENT_ID
} from '@/tests/helpers/api.js'
import {CloudflareApiTestLayer} from '@/tests/helpers/layers.js'

vi.mock(import('@actions/core'))

/** This run deletes `ids`. */
const deleting = (ids: ReadonlyArray<string>) =>
  Layer.succeed(DeletingDeploymentIds, new Set(ids))

/** At `keep-latest: 0`, this run deletes `ids`. */
const deletingAll = (ids: ReadonlyArray<string>) =>
  Layer.merge(deleting(ids), Layer.succeed(DeleteWholePreviews, true))

/** A full page of Preview deployment ids. */
const FULL_PAGE = Array.from(
  {length: 100},
  (_unused, index) => `deployment-${index}`
)

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('deleteWorkersDeployment', () => {
  let mockApi: MockApi

  beforeEach(() => {
    mockApi = getMockApi()
  })

  afterEach(async () => {
    mockApi.mockAgent.assertNoPendingInterceptors()
    await mockApi.mockAgent.close()
  })

  /**
   * The deployment DELETE answered "actively deployed", then the Preview's
   * deployments listed as `ids`.
   */
  const interceptActive = (ids: ReadonlyArray<string>): void => {
    mockApi.interceptCloudflare(
      MOCK_API_PATH_WORKERS_PREVIEW_DEPLOYMENT,
      RESPONSE_ACTIVE,
      409,
      'DELETE'
    )
    mockApi.interceptCloudflare(
      `${MOCK_API_PATH_WORKERS_PREVIEW}/deployments?per_page=100`,
      // As the live API answers: `errors` and `messages` are null.
      {success: true, errors: null, result: ids.map(id => ({id}))},
      200,
      'GET'
    )
  }

  it.effect('deletes a preview deployment', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      mockApi.interceptCloudflare(
        MOCK_API_PATH_WORKERS_PREVIEW_DEPLOYMENT,
        RESPONSE_DELETE,
        200,
        'DELETE'
      )

      expect(yield* deleteWorkersDeployment(WORKERS_PREVIEW)).toBeUndefined()
      expect(info).toHaveBeenCalledWith(
        'Cloudflare Workers preview deployment deleted: workers-deployment-id'
      )
    }).pipe(Effect.provide(CloudflareApiTestLayer))
  )

  it.effect.each([
    {
      name: "the run deletes all of the Preview's deployments",
      listed: [MOCK_WORKERS_DEPLOYMENT_ID, 'older-deployment-id'],
      layer: deleting([MOCK_WORKERS_DEPLOYMENT_ID, 'older-deployment-id'])
    },
    {
      name: 'the run deletes a full page of them, which is all a Preview holds',
      listed: FULL_PAGE,
      layer: deleting(FULL_PAGE)
    },
    {
      name: 'keep-latest is 0, even with deployments the run does not delete',
      listed: [
        MOCK_WORKERS_DEPLOYMENT_ID,
        'untracked-deployment-id',
        'other-branch-deployment-id'
      ],
      layer: deletingAll([MOCK_WORKERS_DEPLOYMENT_ID])
    }
  ])(
    'deletes the whole Preview for its latest, when $name',
    ({listed, layer}) =>
      Effect.gen(function* () {
        expect.assertions(2)

        interceptActive(listed)
        // The path carries `?force=true`, so an unforced delete would not match.
        mockApi.interceptCloudflare(
          `${MOCK_API_PATH_WORKERS_PREVIEW}?force=true`,
          RESPONSE_DELETE,
          200,
          'DELETE'
        )

        expect(yield* deleteWorkersDeployment(WORKERS_PREVIEW)).toBeUndefined()
        expect(info).toHaveBeenCalledWith(
          'Cloudflare Workers Preview deleted, with its deployments: preview-id'
        )
      }).pipe(Effect.provide(Layer.merge(CloudflareApiTestLayer, layer)))
  )

  it.effect.each([
    {
      name: 'has a deployment the run does not delete',
      listed: [MOCK_WORKERS_DEPLOYMENT_ID, 'other-branch-deployment-id'],
      layer: deleting([MOCK_WORKERS_DEPLOYMENT_ID])
    },
    {
      name: 'is checked outside the delete action',
      listed: [MOCK_WORKERS_DEPLOYMENT_ID],
      layer: Layer.empty
    }
  ])('keeps the Preview when it $name', ({listed, layer}) =>
    Effect.gen(function* () {
      expect.assertions(3)

      // No Preview DELETE interceptor: deleting it would fail the test.
      interceptActive(listed)

      expect(yield* deleteWorkersDeployment(WORKERS_PREVIEW)).toBeUndefined()
      expect(warning).toHaveBeenCalledWith(
        "Cloudflare Workers Preview preview-id kept: it has deployments this run doesn't delete, so its latest, workers-deployment-id, stays on Cloudflare"
      )
      expect(info).not.toHaveBeenCalledWith(expect.stringContaining('deleted'))
    }).pipe(Effect.provide(Layer.merge(CloudflareApiTestLayer, layer)))
  )

  it.effect('leaves a production version alone', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      // No interceptor: any request would fail.
      expect(yield* deleteWorkersDeployment(WORKERS_PRODUCTION)).toBeUndefined()
      expect(info).toHaveBeenCalledWith(
        'Cloudflare Workers production version kept: workers-version-id'
      )
    }).pipe(Effect.provide(CloudflareApiTestLayer))
  )

  it.effect.each<{
    gone: string
    response: FetchResult
    previewDeleted: boolean
  }>([
    {
      gone: 'deployment',
      response: RESPONSE_DEPLOYMENT_NOT_FOUND,
      previewDeleted: false
    },
    {
      gone: 'Preview',
      response: RESPONSE_PREVIEW_NOT_FOUND,
      previewDeleted: false
    },
    {
      gone: 'Worker',
      response: RESPONSE_WORKER_NOT_FOUND,
      previewDeleted: false
    },
    // Another row of the run deleted the Preview between the two requests.
    {
      gone: 'Preview',
      response: RESPONSE_PREVIEW_NOT_FOUND,
      previewDeleted: true
    }
  ])(
    'counts it as deleted when the $gone no longer exists (Preview delete: $previewDeleted)',
    ({gone, response, previewDeleted}) =>
      Effect.gen(function* () {
        expect.assertions(2)

        if (previewDeleted) {
          interceptActive([MOCK_WORKERS_DEPLOYMENT_ID])
        }
        mockApi.interceptCloudflare(
          previewDeleted
            ? `${MOCK_API_PATH_WORKERS_PREVIEW}?force=true`
            : MOCK_API_PATH_WORKERS_PREVIEW_DEPLOYMENT,
          response,
          404,
          'DELETE'
        )

        expect(yield* deleteWorkersDeployment(WORKERS_PREVIEW)).toBeUndefined()
        expect(warning).toHaveBeenCalledWith(
          `Cloudflare Workers ${gone} no longer exists, so neither does deployment workers-deployment-id`
        )
      }).pipe(
        Effect.provide(
          Layer.merge(
            CloudflareApiTestLayer,
            deleting([MOCK_WORKERS_DEPLOYMENT_ID])
          )
        )
      )
  )

  it.effect('fails with any other Cloudflare error', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      mockApi.interceptCloudflare(
        MOCK_API_PATH_WORKERS_PREVIEW_DEPLOYMENT,
        RESPONSE_UNAUTHORIZED,
        403,
        'DELETE'
      )

      const failure = yield* Effect.flip(
        deleteWorkersDeployment(WORKERS_PREVIEW)
      )

      expect(failure._tag).toBe('CloudflareApiError')
      expect(warning).not.toHaveBeenCalled()
    }).pipe(Effect.provide(CloudflareApiTestLayer))
  )
})
