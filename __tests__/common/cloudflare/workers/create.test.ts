import {setOutput, summary} from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {afterEach, describe, expect, test, vi} from 'vitest'

import {
  CLOUDFLARE_ACCOUNT_ID,
  CLOUDFLARE_API_TOKEN
} from '@/common/cloudflare/deployment/wrangler.js'
import {
  createWorkersDeployment,
  isPreviewName,
  productionDeployment,
  targetUrl
} from '@/common/cloudflare/workers/create.js'
import {CommonLayer} from '@/common/layer.js'
import {execFileAsync} from '@/common/utils.js'
import {
  MOCK_ACCOUNT_ID,
  MOCK_PREVIEW_DEPLOYMENT_ID,
  MOCK_PREVIEW_ID,
  MOCK_WORKER_LOG_URL,
  MOCK_WORKER_NAME
} from '@/tests/helpers/api.js'
import {wranglerWriting, wranglerFixture} from '@/tests/helpers/wrangler.js'

vi.mock(import('@/common/utils.js'))
vi.mock(import('@actions/core'))

const PREVIEW_OUTPUT = wranglerFixture('preview')
const DEPLOY_OUTPUT = wranglerFixture('deploy')

const SHA = 'ffac537e6cbbf934b08745a378932722df287a53'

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

describe(isPreviewName, () => {
  test.each(['feature/x', 'a', 'dependabot/npm_and_yarn/x-1.2.3', 'v1+b=c'])(
    'accepts %j',
    name => {
      expect(isPreviewName(name)).toBe(true)
    }
  )

  test.each(['', '-x', 'x-', 'feature x', 'émoji', 'a'.repeat(257)])(
    'rejects %j',
    name => {
      expect(isPreviewName(name)).toBe(false)
    }
  )
})

describe(targetUrl, () => {
  test.each([
    ['https://w.example.workers.dev', 'https://w.example.workers.dev'],
    ['example.com (custom domain)', 'https://example.com'],
    ['example.com/*', 'https://example.com'],
    ['example.com/blog/* (zone name: example.com)', 'https://example.com/blog'],
    ['*.example.com/*', undefined],
    ['*/*', undefined],
    ['schedule: @daily', undefined],
    ['schedule: 0 0 * * *', undefined],
    ['Producer for my-queue', undefined],
    ['', undefined]
  ])('reads %j as %j', (target, expected) => {
    expect(targetUrl(target)).toBe(expected)
  })
})

describe(productionDeployment, () => {
  const entry = {
    type: 'deploy' as const,
    worker_name: MOCK_WORKER_NAME,
    version_id: 'v1'
  }

  test('uses the first target that is a URL', () => {
    expect(
      productionDeployment(
        {...entry, targets: ['*.example.com/*', 'example.com (custom domain)']},
        MOCK_ACCOUNT_ID
      )
    ).toMatchObject({url: 'https://example.com', alias: 'https://example.com'})
  })

  test("falls back to the Worker's dashboard page without one", () => {
    const url = MOCK_WORKER_LOG_URL
    expect(productionDeployment(entry, MOCK_ACCOUNT_ID)).toMatchObject({
      url,
      alias: url,
      logUrl: url
    })
  })
})

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('createWorkersDeployment', () => {
  afterEach(() => {
    vi.mocked(execFileAsync).mockReset()
  })

  it.effect('deploys a Preview named after the branch', () =>
    Effect.gen(function* () {
      expect.assertions(5)
      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerWriting(PREVIEW_OUTPUT) as never
      )

      const {deployment, wranglerOutput} = yield* createWorkersDeployment({
        ...OPTIONS,
        environment: 'preview'
      })

      expect(wranglerArguments()).toStrictEqual([
        'preview',
        '--name=mock-github-head-ref',
        `--tag=${SHA}`
      ])
      expect(deployment).toStrictEqual({
        product: 'Cloudflare Workers',
        id: MOCK_PREVIEW_DEPLOYMENT_ID,
        url: 'https://7250a33c-gha-pages-spike.example.workers.dev',
        alias: 'https://feature-x-gha-pages-spike.example.workers.dev',
        environment: 'preview',
        nameLabel: 'Worker',
        name: MOCK_WORKER_NAME,
        logUrl: MOCK_WORKER_LOG_URL,
        cloudflare: {
          id: MOCK_PREVIEW_DEPLOYMENT_ID,
          accountId: MOCK_ACCOUNT_ID,
          workerName: MOCK_WORKER_NAME,
          environment: 'preview',
          previewId: MOCK_PREVIEW_ID
        }
      })
      expect(wranglerOutput).toBe('success')
      expect(setOutput).toHaveBeenCalledWith('environment', 'preview')
      expect(summary.addTable).toHaveBeenCalledOnce()
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('passes the branch input and Worker name to wrangler preview', () =>
    Effect.gen(function* () {
      expect.assertions(1)
      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerWriting(PREVIEW_OUTPUT) as never
      )

      yield* createWorkersDeployment({
        ...OPTIONS,
        environment: 'preview',
        branch: 'feature/x',
        workerName: MOCK_WORKER_NAME
      })

      expect(wranglerArguments()).toStrictEqual([
        'preview',
        '--name=feature/x',
        `--tag=${SHA}`,
        `--worker-name=${MOCK_WORKER_NAME}`
      ])
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('deploys to production with wrangler deploy', () =>
    Effect.gen(function* () {
      expect.assertions(3)
      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerWriting(DEPLOY_OUTPUT) as never
      )

      const {deployment} = yield* createWorkersDeployment({
        ...OPTIONS,
        environment: 'production',
        workerName: MOCK_WORKER_NAME
      })

      expect(wranglerArguments()).toStrictEqual([
        'deploy',
        `--tag=${SHA}`,
        `--name=${MOCK_WORKER_NAME}`
      ])
      expect(deployment).toMatchObject({
        id: '52be4293-2262-49cc-b721-9bbd4a663001',
        url: 'https://gha-pages-spike.example.workers.dev',
        environment: 'production',
        cloudflare: {
          id: '52be4293-2262-49cc-b721-9bbd4a663001',
          environment: 'production'
        }
      })
      expect(deployment.cloudflare).not.toHaveProperty('previewId')
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('scopes the credentials to the wrangler child process', () =>
    Effect.gen(function* () {
      expect.assertions(4)
      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerWriting(DEPLOY_OUTPUT) as never
      )

      yield* createWorkersDeployment({...OPTIONS, environment: 'production'})

      // The options `runWrangler` passes always carry `env`.
      const env = (vi.mocked(execFileAsync).mock.calls[0]?.[2]?.env ??
        {}) as NodeJS.ProcessEnv
      expect(env[CLOUDFLARE_API_TOKEN]).toBe('mock-cloudflare-api-token')
      expect(env[CLOUDFLARE_ACCOUNT_ID]).toBe(MOCK_ACCOUNT_ID)
      expect(process.env[CLOUDFLARE_API_TOKEN]).toBeUndefined()
      expect(process.env[CLOUDFLARE_ACCOUNT_ID]).toBeUndefined()
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('fails before running wrangler for an invalid Preview name', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      const error = yield* Effect.flip(
        createWorkersDeployment({
          ...OPTIONS,
          environment: 'preview',
          branch: 'feature x'
        })
      )

      expect(error.message).toMatch(
        /^Workers Deployment: 'feature x' is not a valid Preview name: .* Set the branch input to a valid name\.$/u
      )
      expect(execFileAsync).not.toHaveBeenCalled()
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect.each([
    {environment: 'preview' as const, command: 'preview', output: ''},
    {environment: 'production' as const, command: 'deploy', output: ''},
    // Wrangler 4.135.0 wrote no `worker_name` in its `preview` entry.
    {
      environment: 'preview' as const,
      command: 'preview',
      output: wranglerFixture('preview-4.135.0')
    }
  ])(
    'fails when wrangler $command reports no usable entry',
    ({environment, command, output}) =>
      Effect.gen(function* () {
        expect.assertions(2)
        vi.mocked(execFileAsync).mockImplementationOnce(
          wranglerWriting(output) as never
        )

        const error = yield* Effect.flip(
          createWorkersDeployment({...OPTIONS, environment})
        )

        expect(error.message).toBe(
          `Workers Deployment: wrangler ${command} reported no deployment. Use wrangler-version 4.136.0 or newer.`
        )
        expect(setOutput).not.toHaveBeenCalled()
      }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('names the Worker from the input when wrangler reports none', () =>
    Effect.gen(function* () {
      expect.assertions(2)
      const nameless = DEPLOY_OUTPUT.replace(
        `"worker_name":"${MOCK_WORKER_NAME}"`,
        '"worker_name":null'
      )
      expect(nameless).not.toBe(DEPLOY_OUTPUT)
      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerWriting(nameless) as never
      )

      const {deployment} = yield* createWorkersDeployment({
        ...OPTIONS,
        environment: 'production',
        workerName: 'from-input'
      })

      expect(deployment.name).toBe('from-input')
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('fails when neither wrangler nor the input names the Worker', () =>
    Effect.gen(function* () {
      expect.assertions(1)
      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerWriting(
          DEPLOY_OUTPUT.replace(
            `"worker_name":"${MOCK_WORKER_NAME}"`,
            '"worker_name":null'
          )
        ) as never
      )

      const error = yield* Effect.flip(
        createWorkersDeployment({...OPTIONS, environment: 'production'})
      )

      expect(error.message).toBe(
        "Workers Deployment: wrangler deploy didn't report the Worker's name. Set cloudflare-worker-name."
      )
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('fails when the Preview has no URL', () =>
    Effect.gen(function* () {
      expect.assertions(1)
      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerWriting(
          PREVIEW_OUTPUT.replaceAll(
            /"(preview|deployment)_urls":\[[^\]]*\]/gu,
            '"$1_urls":[]'
          )
        ) as never
      )

      const error = yield* Effect.flip(
        createWorkersDeployment({...OPTIONS, environment: 'preview'})
      )

      expect(error.message).toBe(
        'Workers Deployment: the Preview has no URL. Turn preview URLs on for the Worker: set preview_urls to true in the Wrangler config.'
      )
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('fails with wrangler’s error', () =>
    Effect.gen(function* () {
      expect.assertions(1)
      vi.mocked(execFileAsync).mockRejectedValueOnce({stderr: 'Oh no!'})

      const error = yield* Effect.flip(
        createWorkersDeployment({...OPTIONS, environment: 'production'})
      )

      expect(error.message).toBe('Workers Deployment: Oh no!')
    }).pipe(Effect.provide(CommonLayer))
  )
})
