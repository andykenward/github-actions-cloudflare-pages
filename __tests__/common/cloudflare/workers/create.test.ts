import {setOutput, summary} from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'

import type {MockApi} from '@/tests/helpers/api.js'

import {
  createWorkersDeployment,
  isPreviewName,
  targetUrl
} from '@/common/cloudflare/workers/create.js'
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
import {
  getMockApi,
  MOCK_ACCOUNT_ID,
  MOCK_API_PATH_WORKERS_PREVIEW,
  MOCK_API_PATH_WORKERS_PREVIEWS,
  MOCK_PREVIEW_ID,
  MOCK_WORKER_NAME
} from '@/tests/helpers/api.js'
import {NoLookupDelay} from '@/tests/helpers/layers.js'
import {interruptedDeploy, wranglerWriting} from '@/tests/helpers/wrangler.js'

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
  interruptedDeploy(
    createWorkersDeployment({...OPTIONS, branch: 'feature/x', ...options}),
    output
  ).pipe(Effect.provide(CommonLayer), Effect.provide(NoLookupDelay))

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

      expect(
        yield* interrupted({
          workerName: undefined,
          environment: 'preview',
          output: wranglerOutput(entry)
        })
      ).toMatchObject({id: PREVIEW_ENTRY.deployment_id, url})
    })
  )

  describe('when interrupted before wrangler reports', () => {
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

    const interceptPreview = (
      deployments: ReadonlyArray<ReturnType<typeof deployed>>
    ): void => {
      mockApi.interceptCloudflare(
        `${MOCK_API_PATH_WORKERS_PREVIEWS}/feature%2Fx`,
        {
          success: true,
          errors: null,
          result: {id: MOCK_PREVIEW_ID}
        }
      )
      mockApi.interceptCloudflare(
        `${MOCK_API_PATH_WORKERS_PREVIEW}/deployments`,
        {
          success: true,
          errors: null,
          result: deployments
        }
      )
    }

    it.live("finds this run's deployment by its Preview and tag", () =>
      Effect.gen(function* () {
        expect.assertions(1)

        interceptPreview([
          deployed('other-commit', 'b'.repeat(40), LATER),
          deployed('mine', SHA, LATER)
        ])

        expect(
          yield* interrupted({
            workerName: MOCK_WORKER_NAME,
            environment: 'preview'
          })
        ).toMatchObject({
          product: 'Cloudflare Workers',
          id: 'mine',
          url: 'https://mine.workers.dev',
          cloudflare: {
            id: 'mine',
            accountId: MOCK_ACCOUNT_ID,
            workerName: MOCK_WORKER_NAME,
            environment: 'preview',
            previewId: MOCK_PREVIEW_ID
          }
        })
      })
    )

    it.live('finds nothing when only an earlier run deployed the commit', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        for (let index = 0; index < 3; index++) {
          interceptPreview([deployed('earlier', SHA, EARLIER)])
        }

        expect(
          yield* interrupted({
            workerName: MOCK_WORKER_NAME,
            environment: 'preview'
          })
        ).toBeUndefined()
      })
    )

    it.live('finds nothing when the Preview does not exist yet', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        for (let index = 0; index < 3; index++) {
          mockApi.interceptCloudflare(
            `${MOCK_API_PATH_WORKERS_PREVIEWS}/feature%2Fx`,
            RESPONSE_PREVIEW_NOT_FOUND,
            404
          )
        }

        expect(
          yield* interrupted({
            workerName: MOCK_WORKER_NAME,
            environment: 'preview'
          })
        ).toBeUndefined()
      })
    )

    // No interceptor: a request would fail.
    it.live('asks Cloudflare nothing for production, and says so', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        const error = yield* Effect.flip(
          interrupted({
            workerName: MOCK_WORKER_NAME,
            environment: 'production'
          })
        )

        expect(errorMessage(error)).toBe(
          "Workers Deployment: wrangler hadn't reported a production deployment, and one isn't looked up. If it was made, the new version is live: check the Worker's deployments in Cloudflare."
        )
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

  it.effect(
    'reports the deployment URL as alias when the Preview URL is empty',
    () =>
      Effect.gen(function* () {
        expect.assertions(1)

        vi.mocked(execFileAsync).mockImplementationOnce(
          wranglerWriting(
            wranglerOutput({...PREVIEW_ENTRY, preview_urls: ['']})
          )
        )

        const {deployment} = yield* createWorkersDeployment({
          ...OPTIONS,
          environment: 'preview'
        })

        expect(deployment.alias).toBe(PREVIEW_ENTRY.deployment_urls[0])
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
        'Workers Deployment: the Preview has no URL. In the Wrangler config, set preview_urls to true, or previews_enabled to true on a custom domain, then run wrangler deploy.'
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
    {
      target: 'example.com (custom domain) [previews: enabled]',
      expected: 'https://example.com'
    },
    {
      target:
        'example.com (custom domain - zone name: example.com) [production: enabled, previews: disabled]',
      expected: 'https://example.com'
    },
    {
      target:
        'example.com (custom domain) [production: disabled, previews: enabled]',
      expected: undefined
    },
    {target: 'example.com/*', expected: 'https://example.com'},
    {target: '*.example.com/*', expected: undefined},
    {target: 'schedule: 0 0 * * *', expected: undefined},
    {target: 'schedule: @daily', expected: undefined},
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
