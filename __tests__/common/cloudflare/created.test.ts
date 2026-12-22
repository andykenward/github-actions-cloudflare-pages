import {it} from '@effect/vitest'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import {TestClock} from 'effect/testing'
import {afterEach, beforeEach, describe, expect, vi} from 'vitest'

import type {RecordedDeployment} from '@/common/deployment.js'
import type {MockApi} from '@/tests/helpers/api.js'

import {
  CreatedLookupInterval,
  trackCreatedDeployment
} from '@/common/cloudflare/created.js'
import {createCloudflareDeployment} from '@/common/cloudflare/deployment/create.js'
import {CommonLayer} from '@/common/layer.js'
import RESPONSE_DEPLOYMENTS from '@/responses/api.cloudflare.com/pages/deployments/deployments.response.json' with {type: 'json'}
import RESPONSE_UNAUTHORIZED from '@/responses/api.cloudflare.com/unauthorized.response.json' with {type: 'json'}
import {
  getMockApi,
  MOCK_ACCOUNT_ID,
  MOCK_API_PATH_DEPLOYMENTS,
  MOCK_DEPLOYMENT_ID,
  MOCK_PROJECT_NAME
} from '@/tests/helpers/api.js'
import {interruptedDeploy, tracking} from '@/tests/helpers/wrangler.js'

vi.mock(import('@actions/core'))
vi.mock(import('@/common/utils.js'))

const DEPLOYMENT: RecordedDeployment = {
  product: 'Cloudflare Pages',
  id: 'id',
  url: 'https://id.pages.dev',
  logUrl: 'https://dash.cloudflare.com/account',
  cloudflare: {id: 'id', accountId: 'account', projectName: 'project'}
}

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('trackCreatedDeployment', () => {
  it.effect('asks again when Cloudflare lists the deployment late', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      yield* TestClock.adjust('1 day')
      const createdOn = new Date(Date.UTC(1970, 0, 2)).toISOString()
      const answers = [
        undefined,
        {createdOn: '1970-01-01T23:59:59.999Z', deployment: DEPLOYMENT},
        {createdOn, deployment: DEPLOYMENT}
      ]
      const {find} = yield* tracking(
        trackCreatedDeployment(Effect.sync(() => answers.shift()))
      )
      const fiber = yield* Effect.forkChild(find)
      yield* TestClock.adjust('2 seconds')

      expect(yield* Fiber.join(fiber)).toStrictEqual(DEPLOYMENT)
      expect(answers).toHaveLength(0)
    })
  )

  it.effect('fails when Cloudflare does not answer in 4 seconds', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      yield* TestClock.adjust('1 day')
      const {find} = yield* tracking(trackCreatedDeployment(Effect.never))
      const fiber = yield* Effect.forkChild(Effect.flip(find))
      yield* TestClock.adjust(Duration.seconds(4))

      expect((yield* Fiber.join(fiber)).message).toBe(
        'Cloudflare gave no answer within 4 seconds.'
      )
    })
  )
})

/** What an interrupted run finds; wrangler writes `contents` as it stops. */
const interrupted = (contents?: string) =>
  interruptedDeploy(
    createCloudflareDeployment({
      accountId: MOCK_ACCOUNT_ID,
      projectName: MOCK_PROJECT_NAME,
      directory: 'dist',
      branch:
        RESPONSE_DEPLOYMENTS.result[0]?.deployment_trigger.metadata.branch ??
        '',
      wranglerVersion: '4.173.1'
    }),
    contents
  ).pipe(
    Effect.provide(CommonLayer),
    Effect.provideService(CreatedLookupInterval, Duration.zero)
  )

// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('createCloudflareDeployment, interrupted', () => {
  let mockApi: MockApi

  beforeEach(() => {
    mockApi = getMockApi()
  })

  afterEach(async () => {
    mockApi.mockAgent.assertNoPendingInterceptors()
    await mockApi.mockAgent.close()
  })

  // No interceptor: asking Cloudflare would fail.
  it.live.each([
    {title: 'its URL', url: 'https://1a2b.project.pages.dev'},
    {title: 'the dashboard when it has no URL', url: undefined}
  ])('reports the deployment wrangler wrote with $title', ({url}) =>
    Effect.gen(function* () {
      expect.assertions(1)

      const logUrl = `https://dash.cloudflare.com/${MOCK_ACCOUNT_ID}/pages/view/${MOCK_PROJECT_NAME}/${MOCK_DEPLOYMENT_ID}`
      const entry = {
        type: 'pages-deploy-detailed',
        deployment_id: MOCK_DEPLOYMENT_ID,
        url
      }

      expect(yield* interrupted(`${JSON.stringify(entry)}\n`)).toStrictEqual({
        product: 'Cloudflare Pages',
        id: MOCK_DEPLOYMENT_ID,
        url: url ?? logUrl,
        logUrl,
        cloudflare: {
          id: MOCK_DEPLOYMENT_ID,
          accountId: MOCK_ACCOUNT_ID,
          projectName: MOCK_PROJECT_NAME
        }
      })
    })
  )

  it.live("finds this run's deployment on Cloudflare", () =>
    Effect.gen(function* () {
      expect.assertions(1)

      const [first, ...rest] = RESPONSE_DEPLOYMENTS.result
      mockApi.interceptCloudflare(MOCK_API_PATH_DEPLOYMENTS, {
        ...RESPONSE_DEPLOYMENTS,
        result: [{...first, created_on: '2999-01-01T00:00:00Z'}, ...rest]
      })

      expect(yield* interrupted()).toMatchObject({
        id: first?.id,
        url: first?.url
      })
    })
  )

  it.live('fails with the reason when Cloudflare refuses the request', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      for (let index = 0; index < 3; index++) {
        mockApi.interceptCloudflare(
          MOCK_API_PATH_DEPLOYMENTS,
          RESPONSE_UNAUTHORIZED,
          403
        )
      }

      expect(yield* Effect.flip(interrupted())).toMatchObject({
        _tag: 'CloudflareApiError'
      })
    })
  )
})
