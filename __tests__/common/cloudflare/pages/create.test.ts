import {existsSync} from 'node:fs'
import path from 'node:path'

import {info, setOutput, summary} from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import {afterEach, beforeEach, describe, expect, vi} from 'vitest'

import type {PagesDeployment} from '@/common/cloudflare/types.js'
import type {MockApi} from '@/tests/helpers/api.js'
import type {ExecFileOptions} from '@/tests/helpers/wrangler.js'

import {createPagesDeployment} from '@/common/cloudflare/pages/create.js'
import {
  CLOUDFLARE_ACCOUNT_ID,
  CLOUDFLARE_API_TOKEN,
  WRANGLER_OUTPUT_FILE_PATH
} from '@/common/cloudflare/wrangler.js'
import {CommonLayer} from '@/common/layer.js'
import {execFileAsync} from '@/common/utils.js'
import RESPONSE_NOT_FOUND_DEPLOYMENTS from '@/responses/api.cloudflare.com/pages/deployments/deployments-not-found.response.json' with {type: 'json'}
import RESPONSE_DEPLOYMENTS_IDLE from '@/responses/api.cloudflare.com/pages/deployments/deployments.idle.response.json' with {type: 'json'}
import RESPONSE_DEPLOYMENTS from '@/responses/api.cloudflare.com/pages/deployments/deployments.response.json' with {type: 'json'}
import {
  MOCK_API_PATH_DEPLOYMENT,
  MOCK_API_PATH_DEPLOYMENTS,
  MOCK_DEPLOYMENT_ID,
  setMockApi
} from '@/tests/helpers/api.js'
import {NoPollDelay} from '@/tests/helpers/layers.js'
import {wranglerReporting} from '@/tests/helpers/wrangler.js'

const WRANGLER_VERSION = '4.0.0'

vi.mock(import('@/common/utils.js'))
vi.mock(import('@actions/core'))

/** The real services, polling without delay. */
const TestLayer = Layer.mergeAll(CommonLayer, NoPollDelay)

/**
 * `it.live`: the HTTP mocks reply on the real clock, so the polls do too.
 * `Effect.fn` returns an anonymous function, so the title is a string.
 */
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('createPagesDeployment', () => {
  describe('api calls', () => {
    let mockApi: MockApi

    beforeEach(() => {
      mockApi = setMockApi()
    })

    afterEach(async () => {
      mockApi.mockAgent.assertNoPendingInterceptors()
      await mockApi.mockAgent.close()
      vi.mocked(execFileAsync).mockReset()
    })

    it.live('handles thrown error from wrangler deploy', () =>
      Effect.gen(function* () {
        expect.assertions(7)

        vi.mocked(execFileAsync).mockRejectedValueOnce({
          stderr: 'Oh no!',
          stdout: ''
        })

        const error = yield* Effect.flip(
          createPagesDeployment({
            accountId: 'mock-cloudflare-account-id',
            projectName: 'mock-cloudflare-project-name',
            directory: 'mock-directory',
            wranglerVersion: WRANGLER_VERSION
          })
        )

        expect(error).toMatchObject({
          _tag: 'WranglerError',
          message: 'Oh no!'
        })

        expect(execFileAsync).toHaveBeenCalledTimes(1)
        expect(info).not.toHaveBeenCalled()
        // The credentials go to the wrangler child process only; this process's
        // environment must stay clean.
        expect(process.env[CLOUDFLARE_API_TOKEN]).toBeUndefined()
        expect(process.env[CLOUDFLARE_ACCOUNT_ID]).toBeUndefined()

        expect(setOutput).not.toHaveBeenCalled()
        expect(summary.addTable).not.toHaveBeenCalled()
      }).pipe(Effect.provide(TestLayer))
    )

    it.live('fails with the Cloudflare error when polling fails', () =>
      Effect.gen(function* () {
        expect.assertions(5)

        vi.mocked(execFileAsync).mockResolvedValueOnce({
          stdout: 'success',
          stderr: ''
        })

        mockApi.interceptCloudflare(
          MOCK_API_PATH_DEPLOYMENTS,
          RESPONSE_NOT_FOUND_DEPLOYMENTS,
          404
        )

        const error = yield* Effect.flip(
          createPagesDeployment({
            accountId: 'mock-cloudflare-account-id',
            projectName: 'mock-cloudflare-project-name',
            directory: 'mock-directory',
            wranglerVersion: WRANGLER_VERSION
          })
        )

        expect(error).toMatchObject({
          _tag: 'CloudflareApiError',
          message: `A request to the Cloudflare API (https://api.cloudflare.com/client/v4/accounts/mock-cloudflare-account-id/pages/projects/mock-cloudflare-project-name/deployments) failed. Project not found. The specified project name does not match any of your existing projects. [code: 8000007]`
        })
        expect(execFileAsync).toHaveBeenCalledTimes(1)
        expect(info).toHaveBeenCalledWith('success')
        expect(setOutput).not.toHaveBeenCalled()
        expect(summary.addTable).not.toHaveBeenCalled()
      }).pipe(Effect.provide(TestLayer))
    )

    it.live('handles success', () =>
      Effect.gen(function* () {
        expect.assertions(14)

        vi.mocked(execFileAsync).mockResolvedValueOnce({
          stdout: 'success',
          stderr: ''
        })

        mockApi
          .interceptCloudflare(
            MOCK_API_PATH_DEPLOYMENTS,
            RESPONSE_DEPLOYMENTS_IDLE,
            200
          )
          .times(2)

        mockApi.interceptCloudflare(
          MOCK_API_PATH_DEPLOYMENTS,
          RESPONSE_DEPLOYMENTS,
          200
        )

        const {deployment, wranglerOutput} = yield* createPagesDeployment({
          accountId: 'mock-cloudflare-account-id',
          projectName: 'mock-cloudflare-project-name',
          directory: 'mock-directory',
          wranglerVersion: WRANGLER_VERSION,
          workingDirectory: 'mock-working-directory'
        })

        expect(execFileAsync).toHaveBeenCalledWith(
          'npx',
          [
            `wrangler@${WRANGLER_VERSION}`,
            'pages',
            'deploy',
            'mock-directory',
            '--project-name=mock-cloudflare-project-name',
            '--branch=mock-github-head-ref',
            '--commit-dirty=true',
            '--commit-hash=ffac537e6cbbf934b08745a378932722df287a53'
          ],
          {
            // oxlint-disable-next-line typescript/no-unsafe-assignment
            env: expect.objectContaining({
              CLOUDFLARE_ACCOUNT_ID: 'mock-cloudflare-account-id',
              npm_config_ignore_scripts: 'true',
              CLOUDFLARE_API_TOKEN: 'mock-cloudflare-api-token'
            }),
            cwd: 'mock-working-directory',
            maxBuffer: 64 * 1024 * 1024,
            // oxlint-disable-next-line typescript/no-unsafe-assignment
            signal: expect.any(AbortSignal)
          }
        )

        expect(wranglerOutput).toMatchInlineSnapshot(`"success"`)
        expect(deployment).toStrictEqual({
          url: 'https://206e215c.cloudflare-pages-action-a5z.pages.dev',
          alias:
            RESPONSE_DEPLOYMENTS.result[0]?.aliases?.[0] ??
            RESPONSE_DEPLOYMENTS.result[0]?.url,
          environment: RESPONSE_DEPLOYMENTS.result[0]?.environment,
          cloudflare: {
            id: MOCK_DEPLOYMENT_ID,
            accountId: 'mock-cloudflare-account-id',
            projectName: 'cloudflare-pages-action'
          }
        })
        expect(info).toHaveBeenCalledWith('success')

        expect(setOutput).toHaveBeenCalledTimes(5)
        expect(setOutput).toHaveBeenNthCalledWith(
          1,
          'id',
          '206e215c-33b3-4ce4-adf4-7fc6c9b65483'
        )
        expect(setOutput).toHaveBeenNthCalledWith(
          2,
          'url',
          'https://206e215c.cloudflare-pages-action-a5z.pages.dev'
        )
        expect(setOutput).toHaveBeenNthCalledWith(
          3,
          'environment',
          'production'
        )
        expect(setOutput).toHaveBeenNthCalledWith(
          4,
          'alias',
          'https://unknown-branch.cloudflare-pages-action-a5z.pages.dev'
        )
        expect(setOutput).toHaveBeenNthCalledWith(5, 'wrangler', 'success')

        expect(summary.addHeading).toHaveBeenCalledWith(
          `Cloudflare Pages Deployment`
        )
        expect(summary.addBreak).toHaveBeenCalledTimes(1)

        expect(summary.addTable).toHaveBeenCalledTimes(1)
        expect(summary.addTable).toHaveBeenCalledWith([
          [
            {
              data: 'Name',
              header: true
            },
            {
              data: 'Result',
              header: true
            }
          ],
          ['Environment:', `production`],
          [
            'Branch:',
            `<a href='https://github.com/andykenward/github-actions-cloudflare-pages/tree/mock-github-head-ref'><code>mock-github-head-ref</code></a>`
          ],
          [
            'Commit Hash:',
            `<a href='https://github.com/andykenward/github-actions-cloudflare-pages/commit/ffac537e6cbbf934b08745a378932722df287a53'><code>ffac537e6cbbf934b08745a378932722df287a53</code></a>`
          ],
          ['Commit Message:', `chore(deps-dev): update eslint packages`],
          ['Status:', `<strong>SUCCESS</strong>`],
          [
            'Preview URL:',
            `<a href='https://206e215c.cloudflare-pages-action-a5z.pages.dev'>https://206e215c.cloudflare-pages-action-a5z.pages.dev</a>`
          ],
          [
            'Branch Preview URL:',
            `<a href='https://unknown-branch.cloudflare-pages-action-a5z.pages.dev'>https://unknown-branch.cloudflare-pages-action-a5z.pages.dev</a>`
          ],
          ['Wrangler Output:', `success`]
        ])
      }).pipe(Effect.provide(TestLayer))
    )

    it.live('handles branch override', () =>
      Effect.gen(function* () {
        expect.assertions(6)

        vi.mocked(execFileAsync).mockResolvedValueOnce({
          stdout: 'success',
          stderr: ''
        })

        mockApi
          .interceptCloudflare(
            MOCK_API_PATH_DEPLOYMENTS,
            RESPONSE_DEPLOYMENTS_IDLE,
            200
          )
          .times(2)

        mockApi.interceptCloudflare(
          MOCK_API_PATH_DEPLOYMENTS,
          RESPONSE_DEPLOYMENTS,
          200
        )

        yield* createPagesDeployment({
          accountId: 'mock-cloudflare-account-id',
          projectName: 'mock-cloudflare-project-name',
          directory: 'mock-directory',
          wranglerVersion: WRANGLER_VERSION,
          branch: 'pr-123'
        })

        expect(execFileAsync).toHaveBeenCalledWith(
          'npx',
          [
            `wrangler@${WRANGLER_VERSION}`,
            'pages',
            'deploy',
            'mock-directory',
            '--project-name=mock-cloudflare-project-name',
            '--branch=pr-123',
            '--commit-dirty=true',
            '--commit-hash=ffac537e6cbbf934b08745a378932722df287a53'
          ],
          {
            // oxlint-disable-next-line typescript/no-unsafe-assignment
            env: expect.objectContaining({
              CLOUDFLARE_ACCOUNT_ID: 'mock-cloudflare-account-id',
              npm_config_ignore_scripts: 'true',
              CLOUDFLARE_API_TOKEN: 'mock-cloudflare-api-token'
            }),
            cwd: '',
            maxBuffer: 64 * 1024 * 1024,
            // oxlint-disable-next-line typescript/no-unsafe-assignment
            signal: expect.any(AbortSignal)
          }
        )

        expect(execFileAsync).toHaveBeenCalledTimes(1)
        expect(info).toHaveBeenCalledWith('success')
        expect(summary.addTable).toHaveBeenCalledTimes(1)
        // The input names Cloudflare's branch, not one on GitHub, so the
        // link stays on the workflow's branch and the input gets its own row.
        const table = vi.mocked(summary.addTable).mock.calls[0]?.[0]
        expect(table).toContainEqual([
          'Branch:',
          "<a href='https://github.com/andykenward/github-actions-cloudflare-pages/tree/mock-github-head-ref'><code>mock-github-head-ref</code></a>"
        ])
        expect(table).toContainEqual([
          'Cloudflare Branch:',
          '<code>main</code>'
        ])
      }).pipe(Effect.provide(TestLayer))
    )

    it.live('escapes pull request controlled values in the summary', () => {
      vi.stubEnv('GITHUB_HEAD_REF', `y'><script>alert(1)</script>`)

      return Effect.gen(function* () {
        expect.assertions(4)

        vi.mocked(execFileAsync).mockResolvedValueOnce({
          stdout: '<b>wrangler</b>',
          stderr: ''
        })

        const [first, ...rest] = RESPONSE_DEPLOYMENTS.result

        mockApi
          .interceptCloudflare(
            MOCK_API_PATH_DEPLOYMENTS,
            RESPONSE_DEPLOYMENTS_IDLE,
            200
          )
          .times(2)

        mockApi.interceptCloudflare(
          MOCK_API_PATH_DEPLOYMENTS,
          {
            ...RESPONSE_DEPLOYMENTS,
            result: [
              {
                ...first,
                deployment_trigger: {
                  ...first?.deployment_trigger,
                  metadata: {
                    ...first?.deployment_trigger.metadata,
                    branch: `x'><script>alert(1)</script>`,
                    commit_message: '<img src=x onerror=alert(1)>'
                  }
                }
              },
              ...rest
            ]
          },
          200
        )

        yield* createPagesDeployment({
          accountId: 'mock-cloudflare-account-id',
          projectName: 'mock-cloudflare-project-name',
          directory: 'mock-directory',
          wranglerVersion: WRANGLER_VERSION,
          branch: 'x'
        })

        const table = vi.mocked(summary.addTable).mock.calls[0]?.[0]
        expect(table).toContainEqual([
          'Branch:',
          `<a href='https://github.com/andykenward/github-actions-cloudflare-pages/tree/y&#39;%3E%3Cscript%3Ealert(1)%3C/script%3E'><code>y&#39;&gt;&lt;script&gt;alert(1)&lt;/script&gt;</code></a>`
        ])
        expect(table).toContainEqual([
          'Cloudflare Branch:',
          '<code>x&#39;&gt;&lt;script&gt;alert(1)&lt;/script&gt;</code>'
        ])
        expect(table).toContainEqual([
          'Commit Message:',
          '&lt;img src=x onerror=alert(1)&gt;'
        ])
        expect(table).toContainEqual([
          'Wrangler Output:',
          '&lt;b&gt;wrangler&lt;/b&gt;'
        ])
      }).pipe(Effect.provide(TestLayer))
    })
  })
})

type LatestStage = PagesDeployment['latest_stage']

/** A single-deployment GET response whose `deploy` stage has `status`. */
const deploymentResponse = (
  status: LatestStage['status'],
  skipReason?: string
) => ({
  ...RESPONSE_DEPLOYMENTS,
  result: {
    ...RESPONSE_DEPLOYMENTS.result[0],
    ...(skipReason === undefined ? {} : {skip_reason: skipReason}),
    latest_stage: {name: 'deploy', status, started_on: null, ended_on: null}
  }
})

describe('createPagesDeployment with the deployment id wrangler reports', () => {
  let mockApi: MockApi

  beforeEach(() => {
    mockApi = setMockApi()
  })

  afterEach(async () => {
    mockApi.mockAgent.assertNoPendingInterceptors()
    await mockApi.mockAgent.close()
    vi.mocked(execFileAsync).mockReset()
  })

  it.live('polls that deployment, not the list', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerReporting(MOCK_DEPLOYMENT_ID, () => {}) as never
      )

      // No list interceptor: a list request would fail, as net connect is off.
      mockApi.interceptCloudflare(
        MOCK_API_PATH_DEPLOYMENT,
        deploymentResponse('success')
      )

      const {deployment} = yield* createPagesDeployment({
        accountId: 'mock-cloudflare-account-id',
        projectName: 'mock-cloudflare-project-name',
        directory: 'mock-directory',
        wranglerVersion: WRANGLER_VERSION
      })

      expect(deployment.cloudflare.id).toBe(RESPONSE_DEPLOYMENTS.result[0]?.id)
    }).pipe(Effect.provide(TestLayer))
  )

  it.live('removes the output file when wrangler fails', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      let outputFile = ''
      vi.mocked(execFileAsync).mockImplementationOnce(((
        _file: string,
        _args: ReadonlyArray<string>,
        {env}: ExecFileOptions
      ) => {
        outputFile = env[WRANGLER_OUTPUT_FILE_PATH] ?? ''
        return Promise.reject(new Error('Command failed'))
      }) as never)

      const error = yield* Effect.flip(
        createPagesDeployment({
          accountId: 'mock-cloudflare-account-id',
          projectName: 'mock-cloudflare-project-name',
          directory: 'mock-directory',
          wranglerVersion: WRANGLER_VERSION
        })
      )

      expect(error).toMatchObject({
        _tag: 'WranglerError',
        message: 'Command failed'
      })
      expect(existsSync(path.dirname(outputFile))).toBe(false)
    }).pipe(Effect.provide(TestLayer))
  )

  it.live(
    'fails after setting the outputs when the summary is not written',
    () =>
      Effect.gen(function* () {
        expect.assertions(2)

        const message =
          'Unable to find environment variable for $GITHUB_STEP_SUMMARY. Check if your runtime environment supports job summaries.'
        vi.mocked(summary.write).mockRejectedValueOnce(new Error(message))
        vi.mocked(execFileAsync).mockImplementationOnce(
          wranglerReporting(MOCK_DEPLOYMENT_ID, () => {}) as never
        )
        mockApi.interceptCloudflare(
          MOCK_API_PATH_DEPLOYMENT,
          deploymentResponse('success')
        )

        const error = yield* Effect.flip(
          createPagesDeployment({
            accountId: 'mock-cloudflare-account-id',
            projectName: 'mock-cloudflare-project-name',
            directory: 'mock-directory',
            wranglerVersion: WRANGLER_VERSION
          })
        )

        // Prefixed, so the annotation says which step failed.
        expect(error).toMatchObject({
          _tag: 'CreateDeploymentError',
          message: `Create Deployment: ${message}`
        })
        expect(setOutput).toHaveBeenCalledWith(
          'id',
          RESPONSE_DEPLOYMENTS.result[0]?.id
        )
      }).pipe(Effect.provide(TestLayer))
  )

  it.live.each([
    {status: 'failure', outcome: 'failed'},
    {status: 'canceled', outcome: 'was canceled'},
    {status: 'skipped', outcome: 'was skipped'},
    {
      status: 'skipped',
      skipReason: 'superseded_queued_build',
      outcome: 'was skipped (superseded_queued_build)'
    }
  ] satisfies {
    status: LatestStage['status']
    skipReason?: string
    outcome: string
  }[])(
    'fails after writing the outputs and summary when the build $outcome',
    ({status, skipReason, outcome}) =>
      Effect.gen(function* () {
        expect.assertions(4)

        vi.mocked(execFileAsync).mockImplementationOnce(
          wranglerReporting(MOCK_DEPLOYMENT_ID, () => {}) as never
        )
        mockApi.interceptCloudflare(
          MOCK_API_PATH_DEPLOYMENT,
          deploymentResponse(status, skipReason)
        )

        const error = yield* Effect.flip(
          createPagesDeployment({
            accountId: 'mock-cloudflare-account-id',
            projectName: 'mock-cloudflare-project-name',
            directory: 'mock-directory',
            wranglerVersion: WRANGLER_VERSION
          })
        )

        const id = RESPONSE_DEPLOYMENTS.result[0]?.id
        expect(error).toMatchObject({
          _tag: 'CreateDeploymentError',
          message: `Create Deployment: the Cloudflare Pages build ${outcome}. Build log: https://dash.cloudflare.com/mock-cloudflare-account-id/pages/view/mock-cloudflare-project-name/${id}`
        })
        // The outputs and summary still record the failed deployment.
        expect(setOutput).toHaveBeenCalledWith('id', id)
        expect(summary.addTable).toHaveBeenCalledTimes(1)
        expect(vi.mocked(summary.addTable).mock.calls[0]?.[0]).toContainEqual([
          'Status:',
          `<strong>${status.toUpperCase()}</strong>`
        ])
      }).pipe(Effect.provide(TestLayer))
  )
})
