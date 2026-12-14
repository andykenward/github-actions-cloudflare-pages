import {setOutput, summary, warning} from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {afterEach, describe, expect, test, vi} from 'vitest'

import {
  createWorkersDeployment,
  isWorkersWranglerVersion,
  isPreviewName,
  previewNameFromBranch,
  productionDeployment,
  targetUrl
} from '@/common/cloudflare/workers/create.js'
import {
  CLOUDFLARE_ACCOUNT_ID,
  CLOUDFLARE_API_TOKEN
} from '@/common/cloudflare/wrangler.js'
import {CommonLayer} from '@/common/layer.js'
import {execFileAsync} from '@/common/utils.js'
import {WORKERS_PREVIEW_CLOUDFLARE} from '@/fixtures/github-deployment.js'
import {
  MOCK_ACCOUNT_ID,
  MOCK_WORKER_LOG_URL,
  MOCK_WORKER_NAME,
  MOCK_PREVIEW_DEPLOYMENT_URL,
  MOCK_PREVIEW_URL,
  MOCK_WORKER_URL,
  MOCK_WORKER_VERSION_ID
} from '@/tests/helpers/api.js'
import {wranglerFixture, mockWrangler} from '@/tests/helpers/wrangler.js'

vi.mock(import('@/common/utils.js'))
vi.mock(import('@actions/core'))

const PREVIEW_OUTPUT = wranglerFixture('preview')
const DEPLOY_OUTPUT = wranglerFixture('deploy')
/** `DEPLOY_OUTPUT` with the null Worker name wrangler's type allows. */
const NAMELESS_DEPLOY_OUTPUT = DEPLOY_OUTPUT.replace(
  `"worker_name":"${MOCK_WORKER_NAME}"`,
  '"worker_name":null'
)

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
    // A route under a path serves only part of the site.
    ['example.com/blog/* (zone name: example.com)', undefined],
    ['example.com/api/*', undefined],
    // Not a valid port, so not a URL.
    ['example.com:abc', undefined],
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

describe(previewNameFromBranch, () => {
  test.each([
    ['feature/x', 'feature/x'],
    [
      'dependabot/npm_and_yarn/@cloudflare/workers-types-4.2',
      'dependabot/npm_and_yarn/-cloudflare/workers-types-4.2'
    ],
    ['feature/x-', 'feature/x'],
    ['_wip feature!', 'wip-feature'],
    ['@@', ''],
    ['a'.repeat(300) + '-b', 'a'.repeat(256)]
  ])('makes %j into %j', (branch, name) => {
    expect(previewNameFromBranch(branch)).toBe(name)
  })
})

describe(isWorkersWranglerVersion, () => {
  test.each([
    ['4.136.0', true],
    ['4.171.0', true],
    ['5.0.0', true],
    ['4.137.0-beta.1', true],
    // A pre-release comes before its release.
    ['4.136.0-beta.1', false],
    ['4.135.9', false],
    ['3.200.0', false]
  ])('is %j for %s', (version, expected) => {
    expect(isWorkersWranglerVersion(version)).toBe(expected)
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

  test.each([
    {
      targets: [
        MOCK_WORKER_URL,
        'example.com/*',
        'app.example.com (custom domain)'
      ],
      url: 'https://app.example.com'
    },
    {targets: [MOCK_WORKER_URL, 'example.com/*'], url: 'https://example.com'},
    {targets: [MOCK_WORKER_URL], url: MOCK_WORKER_URL}
  ])(
    'prefers a custom domain, then a route, to workers.dev: $url',
    ({targets, url}) => {
      expect(
        productionDeployment({...entry, targets}, MOCK_ACCOUNT_ID)
      ).toMatchObject({url})
    }
  )

  test("falls back to the Worker's dashboard page without one", () => {
    const url = MOCK_WORKER_LOG_URL
    expect(productionDeployment(entry, MOCK_ACCOUNT_ID)).toMatchObject({
      url,
      alias: url
    })
  })
})

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('createWorkersDeployment', () => {
  afterEach(() => {
    vi.mocked(execFileAsync).mockReset()
  })

  it.effect('makes the workflow branch into a valid Preview name', () => {
    vi.stubEnv('GITHUB_HEAD_REF', 'dependabot/npm_and_yarn/@types/node-22')

    return Effect.gen(function* () {
      expect.assertions(1)
      mockWrangler(PREVIEW_OUTPUT)

      yield* createWorkersDeployment({...OPTIONS, environment: 'preview'})

      expect(wranglerArguments()).toStrictEqual([
        'preview',
        '--name=dependabot/npm_and_yarn/-types/node-22',
        `--tag=${SHA}`
      ])
    }).pipe(Effect.provide(CommonLayer))
  })

  it.effect('fails when the workflow branch has no letter or digit', () => {
    vi.stubEnv('GITHUB_HEAD_REF', '@@')

    return Effect.gen(function* () {
      expect.assertions(2)

      const error = yield* Effect.flip(
        createWorkersDeployment({...OPTIONS, environment: 'preview'})
      )

      expect(error.message).toMatch(
        /^Workers Deployment: '@@' is not a valid Preview name: /u
      )
      expect(execFileAsync).not.toHaveBeenCalled()
    }).pipe(Effect.provide(CommonLayer))
  })

  it.effect('deploys a Preview named after the branch', () =>
    Effect.gen(function* () {
      expect.assertions(5)
      mockWrangler(PREVIEW_OUTPUT)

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
        url: MOCK_PREVIEW_DEPLOYMENT_URL,
        alias: MOCK_PREVIEW_URL,
        environment: 'preview',
        cloudflare: WORKERS_PREVIEW_CLOUDFLARE
      })
      expect(wranglerOutput).toBe('success')
      expect(setOutput).toHaveBeenCalledWith('environment', 'preview')
      expect(summary.addTable).toHaveBeenCalledOnce()
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('passes the branch input and Worker name to wrangler preview', () =>
    Effect.gen(function* () {
      expect.assertions(1)
      mockWrangler(PREVIEW_OUTPUT)

      yield* createWorkersDeployment({
        ...OPTIONS,
        environment: 'preview',
        branch: 'feature/x',
        workerName: MOCK_WORKER_NAME
      })

      expect(wranglerArguments()).toStrictEqual([
        'preview',
        '--name=feature/x',
        `--worker-name=${MOCK_WORKER_NAME}`,
        `--tag=${SHA}`
      ])
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect(
    'links the git branch in the summary, and names the Preview apart',
    () =>
      Effect.gen(function* () {
        expect.assertions(2)
        mockWrangler(PREVIEW_OUTPUT)

        yield* createWorkersDeployment({
          ...OPTIONS,
          environment: 'preview',
          branch: 'staging-preview'
        })

        const rows = vi.mocked(summary.addTable).mock.calls[0]?.[0]
        // The `branch` input names the Preview, not a branch on GitHub.
        expect(rows).toContainEqual([
          'Branch:',
          "<a href='https://github.com/andykenward/github-actions-cloudflare-pages/tree/mock-github-head-ref'><code>mock-github-head-ref</code></a>"
        ])
        expect(rows).toContainEqual([
          'Preview:',
          '<code>staging-preview</code>'
        ])
      }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('deploys to production with wrangler deploy', () =>
    Effect.gen(function* () {
      expect.assertions(3)
      mockWrangler(DEPLOY_OUTPUT)

      const {deployment} = yield* createWorkersDeployment({
        ...OPTIONS,
        environment: 'production',
        workerName: MOCK_WORKER_NAME
      })

      expect(wranglerArguments()).toStrictEqual([
        'deploy',
        `--name=${MOCK_WORKER_NAME}`,
        `--tag=${SHA}`
      ])
      expect(deployment).toMatchObject({
        url: MOCK_WORKER_URL,
        environment: 'production',
        cloudflare: {
          id: MOCK_WORKER_VERSION_ID,
          environment: 'production'
        }
      })
      expect(deployment.cloudflare).not.toHaveProperty('previewId')
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('scopes the credentials to the wrangler child process', () =>
    Effect.gen(function* () {
      expect.assertions(4)
      mockWrangler(DEPLOY_OUTPUT)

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
    {
      environment: 'preview' as const,
      command: 'preview',
      output: '',
      reason: 'reported no deployment. Use wrangler-version 4.136.0 or newer.'
    },
    {
      environment: 'production' as const,
      command: 'deploy',
      output: '',
      reason: 'reported no deployment. Use wrangler-version 4.136.0 or newer.'
    },
    // Wrangler 4.135.0 wrote no `worker_name` in its `preview` entry.
    {
      environment: 'preview' as const,
      command: 'preview',
      output: wranglerFixture('preview-4.135.0'),
      reason:
        "reported a deployment without worker_name, preview_id and deployment_id. Check wrangler's output above."
    },
    {
      environment: 'production' as const,
      command: 'deploy',
      output: DEPLOY_OUTPUT.replace(
        /"version_id":"[^"]*"/u,
        '"version_id":null'
      ),
      reason:
        "reported a deployment without version_id. Check wrangler's output above."
    }
  ])(
    'fails when wrangler $command reports no usable entry',
    ({environment, command, output, reason}) =>
      Effect.gen(function* () {
        expect.assertions(2)
        mockWrangler(output)

        const error = yield* Effect.flip(
          createWorkersDeployment({...OPTIONS, environment})
        )

        expect(error.message).toBe(
          `Workers Deployment: wrangler ${command} ${reason}`
        )
        expect(setOutput).not.toHaveBeenCalled()
      }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('names the Worker from the input when wrangler reports none', () =>
    Effect.gen(function* () {
      expect.assertions(2)
      expect(NAMELESS_DEPLOY_OUTPUT).not.toBe(DEPLOY_OUTPUT)
      mockWrangler(NAMELESS_DEPLOY_OUTPUT)

      const {deployment} = yield* createWorkersDeployment({
        ...OPTIONS,
        environment: 'production',
        workerName: 'from-input'
      })

      expect(deployment.cloudflare).toMatchObject({workerName: 'from-input'})
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('fails when neither wrangler nor the input names the Worker', () =>
    Effect.gen(function* () {
      expect.assertions(1)
      mockWrangler(NAMELESS_DEPLOY_OUTPUT)

      const error = yield* Effect.flip(
        createWorkersDeployment({...OPTIONS, environment: 'production'})
      )

      expect(error.message).toBe(
        "Workers Deployment: wrangler deploy didn't report the Worker's name. Set cloudflare-worker-name."
      )
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('fails before running wrangler older than 4.136.0', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      const error = yield* Effect.flip(
        createWorkersDeployment({
          ...OPTIONS,
          environment: 'production',
          wranglerVersion: '4.135.0'
        })
      )

      expect(error.message).toBe(
        'Workers Deployment: wrangler-version 4.135.0 is too old. Use 4.136.0 or newer.'
      )
      expect(execFileAsync).not.toHaveBeenCalled()
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('uses the deployment URL when the Preview URL is missing', () =>
    Effect.gen(function* () {
      expect.assertions(2)
      mockWrangler(
        PREVIEW_OUTPUT.replace(
          /"preview_urls":\[[^\]]*\]/u,
          '"preview_urls":[]'
        )
      )

      const {deployment} = yield* createWorkersDeployment({
        ...OPTIONS,
        environment: 'preview'
      })

      expect(deployment).toMatchObject({
        url: MOCK_PREVIEW_DEPLOYMENT_URL,
        alias: MOCK_PREVIEW_DEPLOYMENT_URL
      })
      expect(warning).not.toHaveBeenCalled()
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('records the dashboard when the Preview has no URL', () =>
    Effect.gen(function* () {
      expect.assertions(2)
      mockWrangler(
        PREVIEW_OUTPUT.replaceAll(
          /"(preview|deployment)_urls":\[[^\]]*\]/gu,
          '"$1_urls":[]'
        )
      )

      const {deployment} = yield* createWorkersDeployment({
        ...OPTIONS,
        environment: 'preview'
      })

      expect(deployment).toMatchObject({
        url: MOCK_WORKER_LOG_URL,
        alias: MOCK_WORKER_LOG_URL
      })
      expect(warning).toHaveBeenCalledWith(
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
