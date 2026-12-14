import {info, warning} from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {afterEach, beforeEach, describe, expect, vi} from 'vitest'

import type {FetchResult} from '@/common/cloudflare/types.js'
import type {
  WorkersPreview,
  WorkersPreviewPlan
} from '@/common/cloudflare/workers/delete.js'
import type {MockApi} from '@/tests/helpers/api.js'

import {
  deleteWorkersDeployment,
  planWorkersPreviews,
  workersPreviewKey
} from '@/common/cloudflare/workers/delete.js'
import {WORKERS_PREVIEW_CLOUDFLARE} from '@/fixtures/github-deployment.js'
import RESPONSE_UNAUTHORIZED from '@/responses/api.cloudflare.com/unauthorized.response.json' with {type: 'json'}
import RESPONSE_ACTIVE from '@/responses/api.cloudflare.com/workers/previews/deployment-active.response.json' with {type: 'json'}
import RESPONSE_DELETE from '@/responses/api.cloudflare.com/workers/previews/deployment-delete.response.json' with {type: 'json'}
import RESPONSE_NOT_FOUND from '@/responses/api.cloudflare.com/workers/previews/deployment-not-found.response.json' with {type: 'json'}
// Shaped from Cloudflare's OpenAPI schema; not recorded live.
import RESPONSE_LIST from '@/responses/api.cloudflare.com/workers/previews/deployments-list.response.json' with {type: 'json'}
import RESPONSE_PREVIEW_DELETE from '@/responses/api.cloudflare.com/workers/previews/preview-delete.response.json' with {type: 'json'}
import RESPONSE_PREVIEW_NOT_FOUND from '@/responses/api.cloudflare.com/workers/previews/preview-not-found.response.json' with {type: 'json'}
import RESPONSE_WORKER_NOT_FOUND from '@/responses/api.cloudflare.com/workers/previews/worker-not-found.response.json' with {type: 'json'}
import {
  getMockApi,
  MOCK_ACCOUNT_ID,
  MOCK_API_PATH_PREVIEW_DELETE,
  MOCK_API_PATH_PREVIEW_DEPLOYMENT_DELETE,
  MOCK_API_PATH_PREVIEW_DEPLOYMENTS_LIST,
  MOCK_PREVIEW_DEPLOYMENT_ID,
  MOCK_PREVIEW_ID,
  MOCK_WORKER_NAME
} from '@/tests/helpers/api.js'
import {CloudflareApiTestLayer} from '@/tests/helpers/layers.js'

vi.mock(import('@actions/core'))

/** The run deletes only the fixture's preview deployment. */
const DELETING: ReadonlySet<string> = new Set([MOCK_PREVIEW_DEPLOYMENT_ID])

/** No Preview planned before the row. */
const NO_PLAN: WorkersPreviewPlan = new Map()

/** The fixture deployment's Preview. */
const PREVIEW: WorkersPreview = {
  accountId: MOCK_ACCOUNT_ID,
  workerName: MOCK_WORKER_NAME,
  previewId: MOCK_PREVIEW_ID
}

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('deleteWorkersDeployment', () => {
  let mockApi: MockApi

  /** The Preview's deployments, as Cloudflare lists them. */
  const interceptList = (response: FetchResult): void => {
    mockApi.interceptCloudflare(
      MOCK_API_PATH_PREVIEW_DEPLOYMENTS_LIST,
      response,
      200
    )
  }

  beforeEach(() => {
    mockApi = getMockApi()
  })

  afterEach(async () => {
    mockApi.mockAgent.assertNoPendingInterceptors()
    await mockApi.mockAgent.close()
  })

  it.effect('leaves a production version on Cloudflare', () =>
    Effect.gen(function* () {
      expect.assertions(3)

      // No interceptor: any request would fail.
      const outcome = yield* deleteWorkersDeployment(
        {
          id: 'v1',
          accountId: MOCK_ACCOUNT_ID,
          workerName: MOCK_WORKER_NAME,
          environment: 'production'
        },
        DELETING,
        NO_PLAN
      )

      expect(outcome).toBe('delete-record')

      expect(info).toHaveBeenCalledWith(
        'Cloudflare Workers production version kept: v1'
      )
      expect(warning).not.toHaveBeenCalled()
    }).pipe(Effect.provide(CloudflareApiTestLayer))
  )

  it.effect('deletes a preview deployment', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      mockApi.interceptCloudflare(
        MOCK_API_PATH_PREVIEW_DEPLOYMENT_DELETE,
        RESPONSE_DELETE,
        200,
        'DELETE'
      )

      yield* deleteWorkersDeployment(
        WORKERS_PREVIEW_CLOUDFLARE,
        DELETING,
        NO_PLAN
      )

      expect(info).toHaveBeenCalledWith(
        `Cloudflare Workers preview deployment deleted: ${MOCK_PREVIEW_DEPLOYMENT_ID}`
      )
    }).pipe(Effect.provide(CloudflareApiTestLayer))
  )

  it.effect(
    "deletes the Preview when it is the Preview's latest deployment",
    () =>
      Effect.gen(function* () {
        expect.assertions(2)

        mockApi.interceptCloudflare(
          MOCK_API_PATH_PREVIEW_DEPLOYMENT_DELETE,
          RESPONSE_ACTIVE,
          409,
          'DELETE'
        )
        interceptList(RESPONSE_LIST)
        // Not forced: a Preview another Worker still references stays.
        mockApi.interceptCloudflare(
          MOCK_API_PATH_PREVIEW_DELETE,
          RESPONSE_PREVIEW_DELETE,
          200,
          'DELETE'
        )

        expect(
          yield* deleteWorkersDeployment(
            WORKERS_PREVIEW_CLOUDFLARE,
            DELETING,
            NO_PLAN
          )
        ).toBe('delete-record')
        expect(info).toHaveBeenCalledWith(
          `Cloudflare Workers Preview deleted, with every deployment in it: ${MOCK_PREVIEW_ID}`
        )
      }).pipe(Effect.provide(CloudflareApiTestLayer))
  )

  it.effect.each([
    {
      holds: 'a deployment this run does not delete',
      logged: `Cloudflare Workers Preview kept, as it holds deployments this run doesn't delete: ${MOCK_PREVIEW_ID} (another-branch)`,
      result: [{id: MOCK_PREVIEW_DEPLOYMENT_ID}, {id: 'another-branch'}]
    },
    {
      // One listing's worth: there may be more than it shows.
      holds: 'as many deployments as one listing returns',
      logged: `Cloudflare Workers Preview kept, as it holds 100 or more deployments, more than one listing can check: ${MOCK_PREVIEW_ID}`,
      result: Array.from({length: 100}, () => ({
        id: MOCK_PREVIEW_DEPLOYMENT_ID
      }))
    },
    {
      // Cloudflare ignoring `per_page` keeps it too, rather than failing.
      holds: 'more deployments than one listing should return',
      logged: `Cloudflare Workers Preview kept, as it holds 100 or more deployments, more than one listing can check: ${MOCK_PREVIEW_ID}`,
      result: Array.from({length: 101}, () => ({
        id: MOCK_PREVIEW_DEPLOYMENT_ID
      }))
    }
  ])(
    'keeps the Preview, and the record, when it holds $holds',
    ({result, logged}) =>
      Effect.gen(function* () {
        expect.assertions(2)

        mockApi.interceptCloudflare(
          MOCK_API_PATH_PREVIEW_DEPLOYMENT_DELETE,
          RESPONSE_ACTIVE,
          409,
          'DELETE'
        )
        // No Preview DELETE interceptor: deleting it would fail the test.
        interceptList({...RESPONSE_LIST, result})

        expect(
          yield* deleteWorkersDeployment(
            WORKERS_PREVIEW_CLOUDFLARE,
            DELETING,
            NO_PLAN
          )
        ).toBe('keep-record')
        expect(info).toHaveBeenCalledWith(logged)
      }).pipe(Effect.provide(CloudflareApiTestLayer))
  )

  it.effect.each<{gone: string; response: FetchResult}>([
    {gone: 'deployment', response: RESPONSE_NOT_FOUND},
    {gone: 'Preview', response: RESPONSE_PREVIEW_NOT_FOUND},
    {gone: 'Worker', response: RESPONSE_WORKER_NOT_FOUND}
  ])('counts a deployment whose $gone is gone as deleted', ({gone, response}) =>
    Effect.gen(function* () {
      expect.assertions(1)

      mockApi.interceptCloudflare(
        MOCK_API_PATH_PREVIEW_DEPLOYMENT_DELETE,
        response,
        404,
        'DELETE'
      )

      yield* deleteWorkersDeployment(
        WORKERS_PREVIEW_CLOUDFLARE,
        DELETING,
        NO_PLAN
      )

      expect(warning).toHaveBeenCalledWith(
        `Cloudflare Workers ${gone} no longer exists, so neither does deployment ${MOCK_PREVIEW_DEPLOYMENT_ID}`
      )
    }).pipe(Effect.provide(CloudflareApiTestLayer))
  )

  it.effect('counts a Preview deleted meanwhile as deleted', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      mockApi.interceptCloudflare(
        MOCK_API_PATH_PREVIEW_DEPLOYMENT_DELETE,
        RESPONSE_ACTIVE,
        409,
        'DELETE'
      )
      interceptList(RESPONSE_LIST)
      mockApi.interceptCloudflare(
        MOCK_API_PATH_PREVIEW_DELETE,
        RESPONSE_PREVIEW_NOT_FOUND,
        404,
        'DELETE'
      )

      yield* deleteWorkersDeployment(
        WORKERS_PREVIEW_CLOUDFLARE,
        DELETING,
        NO_PLAN
      )

      expect(warning).toHaveBeenCalledOnce()
    }).pipe(Effect.provide(CloudflareApiTestLayer))
  )

  it.effect('makes no request for a Preview the run deleted whole', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      // No interceptor: any request would fail.
      expect(
        yield* deleteWorkersDeployment(
          WORKERS_PREVIEW_CLOUDFLARE,
          DELETING,
          new Map([[workersPreviewKey(PREVIEW), 'delete-record']])
        )
      ).toBe('delete-record')
      expect(info).toHaveBeenCalledWith(
        `Cloudflare Workers preview deployment deleted with its Preview: ${MOCK_PREVIEW_DEPLOYMENT_ID}`
      )
    }).pipe(Effect.provide(CloudflareApiTestLayer))
  )

  it.effect('keeps the latest deployment of a Preview the run kept', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      mockApi.interceptCloudflare(
        MOCK_API_PATH_PREVIEW_DEPLOYMENT_DELETE,
        RESPONSE_ACTIVE,
        409,
        'DELETE'
      )
      // No listing interceptor: the plan already decided.

      expect(
        yield* deleteWorkersDeployment(
          WORKERS_PREVIEW_CLOUDFLARE,
          DELETING,
          new Map([[workersPreviewKey(PREVIEW), 'keep-record']])
        )
      ).toBe('keep-record')
    }).pipe(Effect.provide(CloudflareApiTestLayer))
  )

  it.effect('fails on an error without Cloudflare codes, such as a 502', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      // An HTML 502 from the edge: no envelope, so no code to read.
      mockApi.interceptCloudflare(
        MOCK_API_PATH_PREVIEW_DEPLOYMENT_DELETE,
        '<html>Bad gateway</html>' as unknown as FetchResult,
        502,
        'DELETE'
      )

      const failure = yield* Effect.flip(
        deleteWorkersDeployment(WORKERS_PREVIEW_CLOUDFLARE, DELETING, NO_PLAN)
      )

      expect(failure.reason._tag).toBe('HttpError')
    }).pipe(Effect.provide(CloudflareApiTestLayer))
  )

  it.effect('fails on any other error, such as a missing permission', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      mockApi.interceptCloudflare(
        MOCK_API_PATH_PREVIEW_DEPLOYMENT_DELETE,
        RESPONSE_UNAUTHORIZED,
        403,
        'DELETE'
      )

      const failure = yield* Effect.flip(
        deleteWorkersDeployment(WORKERS_PREVIEW_CLOUDFLARE, DELETING, NO_PLAN)
      )

      expect(failure._tag).toBe('CloudflareApiError')
      expect(warning).not.toHaveBeenCalled()
    }).pipe(Effect.provide(CloudflareApiTestLayer))
  )
})

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('planWorkersPreviews', () => {
  let mockApi: MockApi

  beforeEach(() => {
    mockApi = getMockApi()
  })

  afterEach(async () => {
    mockApi.mockAgent.assertNoPendingInterceptors()
    await mockApi.mockAgent.close()
  })

  it.effect.each<{gone: string; response: FetchResult}>([
    {gone: 'Preview', response: RESPONSE_PREVIEW_NOT_FOUND},
    {gone: 'Worker', response: RESPONSE_WORKER_NOT_FOUND}
  ])('counts a Preview whose $gone is gone as deleted', ({response}) =>
    Effect.gen(function* () {
      expect.assertions(2)

      mockApi.interceptCloudflare(
        MOCK_API_PATH_PREVIEW_DEPLOYMENTS_LIST,
        response,
        404
      )

      expect(yield* planWorkersPreviews([PREVIEW], DELETING)).toStrictEqual(
        new Map([[workersPreviewKey(PREVIEW), 'delete-record']])
      )
      expect(warning).toHaveBeenCalledWith(
        `Cloudflare Workers Preview no longer exists, so neither do its deployments: ${MOCK_PREVIEW_ID}`
      )
    }).pipe(Effect.provide(CloudflareApiTestLayer))
  )

  it.effect('leaves a Preview it could not check out of the plan', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      mockApi.interceptCloudflare(
        MOCK_API_PATH_PREVIEW_DEPLOYMENTS_LIST,
        RESPONSE_UNAUTHORIZED,
        403
      )

      expect(yield* planWorkersPreviews([PREVIEW], DELETING)).toStrictEqual(
        new Map()
      )
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining(
          `Cloudflare Workers Preview ${MOCK_PREVIEW_ID} could not be checked, so its deployments are deleted one by one: `
        )
      )
    }).pipe(Effect.provide(CloudflareApiTestLayer))
  )
})
