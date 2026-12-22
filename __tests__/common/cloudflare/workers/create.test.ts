import {setOutput, summary} from '@actions/core'
import {it} from '@effect/vitest'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'

import type {RecordedDeployment} from '@/common/deployment.js'
import type {MockApi} from '@/tests/helpers/api.js'

import {CreatedLookupInterval} from '@/common/cloudflare/created.js'
import {
  createWorkersDeployment,
  isPreviewName,
  targetUrl
} from '@/common/cloudflare/workers/create.js'
import {TrackDeployment} from '@/common/deployment.js'
import {errorMessage} from '@/common/errors.js'
import {CommonLayer} from '@/common/layer.js'
import {execFileAsync} from '@/common/utils.js'
import {
  DEPLOY_ENTRY,
  PREVIEW_ENTRY,
  PREVIEW_ENTRY_4_135_0,
  wranglerOutput
} from '@/fixtures/wrangler-workers.js'
import RESPONSE_PREVIEW_NOT_FOUND from '@/responses/api.cloudflare.com/workers/previews-preview-not-found.response.json' with {type: 'json'}
import {getMockApi, MOCK_ACCOUNT_ID} from '@/tests/helpers/api.js'
import {wranglerCancelled, wranglerWriting} from '@/tests/helpers/wrangler.js'

vi.mock(import('@actions/core'))
vi.mock(import('@/common/utils.js'))

const SHA = 'ffac537e6cbbf934b08745a378932722df287a53'
const DASHBOARD = `https://dash.cloudflare.com/${MOCK_ACCOUNT_ID}/workers/services/view/gha-pages-spike/production`

const OPTIONS = {
  accountId: MOCK_ACCOUNT_ID,
  workerName: undefined,
  workingDirectory: '.',
  wranglerVersion: '4.171.0',
  branch: undefined
}

/** The arguments wrangler was run with, after `wrangler@<version>`. */
const wranglerArguments = (): ReadonlyArray<string> =>
  vi.mocked(execFileAsync).mock.calls[0]?.[1]?.slice(1) ?? []

const deployed = (id: string, tag: string, created_on: string) => ({
  id,
  created_on,
  annotations: {'workers/tag': tag},
  urls: [`https://${id}.workers.dev`]
})

/** What an interrupted run finds; wrangler writes `output` as it stops. */
const interrupted = ({
  output = '',
  ...options
}: {
  workerName: string | undefined
  environment: 'preview' | 'production'
  output?: string
}) =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>()
    vi.mocked(execFileAsync).mockImplementationOnce(
      wranglerCancelled(output, started.resolve, () => {})
    )
    let tracked: Effect.Effect<RecordedDeployment | undefined, Error> =
      Effect.undefined
    const fiber = yield* Effect.forkChild(
      createWorkersDeployment({
        ...OPTIONS,
        branch: 'feature/x',
        ...options
      }).pipe(
        Effect.provideService(TrackDeployment, find => {
          tracked = find
        })
      )
    )
    yield* Effect.promise(() => started.promise)
    yield* Fiber.interrupt(fiber)
    return yield* tracked
  }).pipe(
    Effect.provide(CommonLayer),
    Effect.provide(Layer.succeed(CreatedLookupInterval, Duration.zero))
  )

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('createWorkersDeployment', () => {
  afterEach(() => {
    vi.mocked(execFileAsync).mockReset()
  })

  it.effect('deploys to the Preview named after the branch', () =>
    Effect.gen(function* () {
      expect.assertions(4)

      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerWriting(wranglerOutput(PREVIEW_ENTRY))
      )

      const {deployment, wranglerOutput: stdout} =
        yield* createWorkersDeployment({...OPTIONS, environment: 'preview'})

      expect(wranglerArguments()).toStrictEqual([
        'preview',
        '--name=changes',
        `--tag=${SHA}`
      ])
      expect(deployment).toStrictEqual({
        product: 'Cloudflare Workers',
        id: PREVIEW_ENTRY.deployment_id,
        url: PREVIEW_ENTRY.deployment_urls[0],
        alias: PREVIEW_ENTRY.preview_urls[0],
        environment: 'preview',
        name: 'gha-pages-spike',
        logUrl: DASHBOARD,
        cloudflare: {
          id: PREVIEW_ENTRY.deployment_id,
          accountId: MOCK_ACCOUNT_ID,
          workerName: 'gha-pages-spike',
          environment: 'preview',
          previewId: PREVIEW_ENTRY.preview_id
        }
      })
      expect(stdout).toBe('success')
      expect(setOutput).toHaveBeenCalledWith(
        'alias',
        PREVIEW_ENTRY.preview_urls[0]
      )
    }).pipe(Effect.provide(CommonLayer))
  )

  it.live.each([
    {
      title: 'a Preview at its URL',
      entry: PREVIEW_ENTRY,
      url: PREVIEW_ENTRY.deployment_urls[0]
    },
    {
      title: 'a Preview with no URL at the dashboard',
      entry: {...PREVIEW_ENTRY, deployment_urls: undefined},
      url: DASHBOARD
    },
    {
      title: 'a Preview with an empty list of URLs at the dashboard',
      entry: {...PREVIEW_ENTRY, deployment_urls: []},
      url: DASHBOARD
    }
  ])('when interrupted, reports $title', ({entry, url}) =>
    Effect.gen(function* () {
      expect.assertions(1)

      const started = Promise.withResolvers<void>()
      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerCancelled(wranglerOutput(entry), started.resolve, () => {})
      )
      let tracked: Effect.Effect<RecordedDeployment | undefined, Error> =
        Effect.undefined

      const fiber = yield* Effect.forkChild(
        createWorkersDeployment({...OPTIONS, environment: 'preview'}).pipe(
          Effect.provideService(TrackDeployment, find => {
            tracked = find
          })
        )
      )
      yield* Effect.promise(() => started.promise)
      yield* Fiber.interrupt(fiber)

      expect(yield* tracked).toMatchObject({
        id: PREVIEW_ENTRY.deployment_id,
        url
      })
    }).pipe(Effect.provide(CommonLayer))
  )

  describe('when interrupted before wrangler reports', () => {
    const PREVIEWS = `/client/v4/accounts/${MOCK_ACCOUNT_ID}/workers/workers/worker/previews`
    const LATER = '2999-01-01T00:00:00Z'
    const EARLIER = '2020-01-01T00:00:00Z'
    let mockApi: MockApi

    beforeEach(() => {
      mockApi = getMockApi()
    })

    afterEach(async () => {
      mockApi.mockAgent.assertNoPendingInterceptors()
      await mockApi.mockAgent.close()
    })

    it.live("finds this run's deployment by its Preview and tag", () =>
      Effect.gen(function* () {
        expect.assertions(1)

        mockApi.interceptCloudflare(`${PREVIEWS}/feature%2Fx`, {
          success: true,
          errors: null,
          result: {id: 'preview-id'}
        })
        mockApi.interceptCloudflare(`${PREVIEWS}/preview-id/deployments`, {
          success: true,
          errors: null,
          result: [
            deployed('other-commit', 'b'.repeat(40), LATER),
            deployed('mine', SHA, LATER)
          ]
        })

        expect(
          yield* interrupted({workerName: 'worker', environment: 'preview'})
        ).toMatchObject({
          product: 'Cloudflare Workers',
          id: 'mine',
          url: 'https://mine.workers.dev',
          cloudflare: {
            id: 'mine',
            accountId: MOCK_ACCOUNT_ID,
            workerName: 'worker',
            environment: 'preview',
            previewId: 'preview-id'
          }
        })
      })
    )

    it.live('finds nothing when only an earlier run deployed the commit', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        for (let index = 0; index < 3; index++) {
          mockApi.interceptCloudflare(`${PREVIEWS}/feature%2Fx`, {
            success: true,
            errors: null,
            result: {id: 'preview-id'}
          })
          mockApi.interceptCloudflare(`${PREVIEWS}/preview-id/deployments`, {
            success: true,
            errors: null,
            result: [deployed('earlier', SHA, EARLIER)]
          })
        }

        expect(
          yield* interrupted({workerName: 'worker', environment: 'preview'})
        ).toBeUndefined()
      })
    )

    it.live('finds nothing when the Preview does not exist yet', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        for (let index = 0; index < 3; index++) {
          mockApi.interceptCloudflare(
            `${PREVIEWS}/feature%2Fx`,
            RESPONSE_PREVIEW_NOT_FOUND,
            404
          )
        }

        expect(
          yield* interrupted({workerName: 'worker', environment: 'preview'})
        ).toBeUndefined()
      })
    )

    // No interceptor: a request would fail.
    it.live('asks Cloudflare nothing for production', () =>
      Effect.gen(function* () {
        expect.assertions(1)
        expect(
          yield* interrupted({workerName: 'worker', environment: 'production'})
        ).toBeUndefined()
      })
    )

    it.live.each([
      {
        title: 'wrangler reported nothing',
        output: '',
        message:
          "Workers Deployment: a Preview deployment can't be looked up without the Worker's name. Set cloudflare-worker-name."
      },
      {
        title: 'wrangler reported a Preview without it',
        output: wranglerOutput(PREVIEW_ENTRY_4_135_0),
        message:
          "Workers Deployment: wrangler didn't report the Worker's name. Set cloudflare-worker-name."
      }
    ])("says the Worker's name is missing when $title", ({output, message}) =>
      Effect.gen(function* () {
        expect.assertions(1)

        const error = yield* Effect.flip(
          interrupted({workerName: undefined, environment: 'preview', output})
        )

        expect(errorMessage(error)).toBe(message)
      })
    )
  })

  it.effect('names the Preview and the Worker from the inputs', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerWriting(wranglerOutput(PREVIEW_ENTRY_4_135_0))
      )

      const {deployment} = yield* createWorkersDeployment({
        ...OPTIONS,
        environment: 'preview',
        branch: 'feature/x',
        workerName: 'input-worker'
      })

      expect(wranglerArguments()).toStrictEqual([
        'preview',
        '--name=feature/x',
        `--tag=${SHA}`,
        '--worker-name=input-worker'
      ])
      // wrangler 4.135.0 doesn't report the Worker, so the input names it.
      expect(deployment.name).toBe('input-worker')
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('deploys to production, recorded at its first target', () =>
    Effect.gen(function* () {
      expect.assertions(4)

      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerWriting(wranglerOutput(DEPLOY_ENTRY))
      )

      const {deployment} = yield* createWorkersDeployment({
        ...OPTIONS,
        environment: 'production',
        workerName: 'gha-pages-spike'
      })

      expect(wranglerArguments()).toStrictEqual([
        'deploy',
        `--tag=${SHA}`,
        '--name=gha-pages-spike'
      ])
      expect(deployment.cloudflare).toStrictEqual({
        id: DEPLOY_ENTRY.version_id,
        accountId: MOCK_ACCOUNT_ID,
        workerName: 'gha-pages-spike',
        environment: 'production'
      })
      expect(deployment.url).toBe(DEPLOY_ENTRY.targets[0])
      expect(summary.addHeading).toHaveBeenCalledWith(
        'Cloudflare Workers Deployment'
      )
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('records production at the dashboard when no target is a URL', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerWriting(
          wranglerOutput({...DEPLOY_ENTRY, targets: ['*.example.com/*']})
        )
      )

      const {deployment} = yield* createWorkersDeployment({
        ...OPTIONS,
        environment: 'production'
      })

      expect(deployment.url).toBe(DASHBOARD)
      expect(deployment.alias).toBe(DASHBOARD)
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect.each([
    {
      title: 'the branch is no valid Preview name',
      branch: '@types/node',
      output: wranglerOutput(PREVIEW_ENTRY),
      message:
        "Workers Deployment: '@types/node' is not a valid Preview name: at most 256 letters, digits and - _ / . + =, starting and ending with a letter or digit. Set the branch input to a valid name."
    },
    {
      title: 'wrangler reports no deployment',
      branch: undefined,
      output: wranglerOutput(),
      message:
        'Workers Deployment: wrangler preview reported no deployment. Use wrangler-version 4.135.0 or newer.'
    },
    {
      title: 'the Preview has no URL',
      branch: undefined,
      output: wranglerOutput({...PREVIEW_ENTRY, deployment_urls: []}),
      message:
        'Workers Deployment: the Preview has no URL. Turn preview URLs on for the Worker: set preview_urls to true in the Wrangler config.'
    },
    {
      title: 'wrangler reports an empty deployment id',
      branch: undefined,
      output: wranglerOutput({...PREVIEW_ENTRY, deployment_id: ''}),
      message:
        'Workers Deployment: wrangler preview reported no deployment. Use wrangler-version 4.135.0 or newer.'
    },
    {
      title: 'wrangler reports an empty Preview id',
      branch: undefined,
      output: wranglerOutput({...PREVIEW_ENTRY, preview_id: ''}),
      message:
        'Workers Deployment: wrangler preview reported no deployment. Use wrangler-version 4.135.0 or newer.'
    },
    {
      title: 'wrangler reports an empty Worker name and the input names none',
      branch: undefined,
      output: wranglerOutput({...PREVIEW_ENTRY, worker_name: ''}),
      message:
        "Workers Deployment: wrangler didn't report the Worker's name. Set cloudflare-worker-name."
    },
    {
      title: 'neither wrangler nor the input names the Worker',
      branch: undefined,
      output: wranglerOutput(PREVIEW_ENTRY_4_135_0),
      message:
        "Workers Deployment: wrangler didn't report the Worker's name. Set cloudflare-worker-name."
    }
  ])('fails when $title', ({branch, output, message}) =>
    Effect.gen(function* () {
      expect.assertions(1)

      vi.mocked(execFileAsync).mockImplementationOnce(wranglerWriting(output))

      const error = yield* Effect.flip(
        createWorkersDeployment({...OPTIONS, environment: 'preview', branch})
      )

      expect(errorMessage(error)).toBe(message)
    }).pipe(Effect.provide(CommonLayer))
  )
})

describe(targetUrl, () => {
  test.each([
    {
      target: 'https://worker.example.workers.dev',
      expected: 'https://worker.example.workers.dev'
    },
    {target: 'example.com (custom domain)', expected: 'https://example.com'},
    {target: 'example.com/*', expected: 'https://example.com'},
    {target: '*.example.com/*', expected: undefined},
    {target: 'schedule: 0 0 * * *', expected: undefined},
    {target: '', expected: undefined}
  ])('reads $target as $expected', ({target, expected}) => {
    expect.assertions(1)

    expect(targetUrl(target)).toBe(expected)
  })
})

describe(isPreviewName, () => {
  test.each([
    {name: 'feature/x', expected: true},
    {name: 'a', expected: true},
    {name: 'x'.repeat(256), expected: true},
    {name: 'x'.repeat(257), expected: false},
    {name: '@types/node', expected: false},
    {name: 'feature/', expected: false},
    {name: '', expected: false}
  ])('accepts $name: $expected', ({name, expected}) => {
    expect.assertions(1)

    expect(isPreviewName(name)).toBe(expected)
  })
})
