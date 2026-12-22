import {notice} from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {afterEach, beforeEach, describe, expect, vi} from 'vitest'

import type {MockApi} from '@/tests/helpers/api.js'

import {createGitHubDeployment} from '@/common/github/deployment/create.js'
import {execFileAsync} from '@/common/utils.js'
import {DEPLOY_ENTRY, wranglerOutput} from '@/fixtures/wrangler-workers.js'
import {
  DeploymentStatusState,
  GetEnvironmentAndRefDocument,
  GetOpenPullRequestsByBranchDocument
} from '@/gql/graphql.js'
import {INPUT_KEY_CLOUDFLARE_ENVIRONMENT} from '@/input-keys'
import {setMockApi} from '@/tests/helpers/api.js'
import {stubTestEnvVars} from '@/tests/helpers/env.js'
import {stubInputEnv} from '@/tests/helpers/inputs.js'
import {wranglerWriting} from '@/tests/helpers/wrangler.js'
import {run, WorkersLayer} from '@/workers/main.js'

// Unlike `main.test.ts`, the comment module is real: what's under test is
// that the pull request lookup doesn't stop the deploy.
vi.mock(import('@actions/core'))
vi.mock(import('@/common/utils.js'))
vi.mock(import('@/common/github/deployment/create.js'))

const REF_ID = 'MDg6Q2hlY2tSdW4xMjM0NTY3ODk='

describe('workers on workflow_dispatch', () => {
  let mockApi: MockApi

  beforeEach(() => {
    mockApi = setMockApi()
    // A dispatch on the default branch: no head ref, the payload's ref is
    // `refs/heads/master`.
    stubTestEnvVars('workflow_dispatch')
    vi.stubEnv('GITHUB_HEAD_REF', '')
    vi.stubEnv('GITHUB_REF', 'refs/heads/master')
    vi.stubEnv('GITHUB_REF_NAME', 'master')
  })

  afterEach(async () => {
    mockApi.mockAgent.assertNoPendingInterceptors()
    await mockApi.mockAgent.close()
    vi.mocked(execFileAsync).mockReset()
  })

  it.effect(
    'deploys to production and records the deployment when no pull request is open',
    () => {
      stubInputEnv(INPUT_KEY_CLOUDFLARE_ENVIRONMENT, 'production')

      return Effect.gen(function* () {
        expect.assertions(3)

        vi.mocked(execFileAsync).mockImplementationOnce(
          wranglerWriting(wranglerOutput(DEPLOY_ENTRY))
        )
        mockApi.interceptGithub(
          {
            query: GetEnvironmentAndRefDocument,
            variables: {
              owner: 'andykenward',
              repo: 'github-actions-cloudflare-pages',
              environmentName: 'mock-github-environment',
              qualifiedName: 'refs/heads/master'
            }
          },
          {
            data: {
              repository: {
                environment: {name: 'production', id: 'EN_kwDOJn0nrM5D_l8n'},
                ref: {id: REF_ID}
              }
            }
          }
        )
        mockApi.interceptGithub(
          {
            query: GetOpenPullRequestsByBranchDocument,
            variables: {
              owner: 'andykenward',
              repo: 'github-actions-cloudflare-pages',
              headRefName: 'master'
            }
          },
          {data: {repository: {pullRequests: {nodes: []}}}}
        )

        // No AddPullRequestComment interceptor: posting would fail the test.
        yield* run

        expect(execFileAsync).toHaveBeenCalledTimes(1)
        expect(notice).toHaveBeenCalledExactlyOnceWith(
          "No open pull request from this repository's branch 'master' was found, so this workflow_dispatch deploy posts no comment. Set pr-number to comment on one."
        )
        expect(createGitHubDeployment).toHaveBeenCalledExactlyOnceWith({
          // oxlint-disable-next-line typescript/no-unsafe-assignment
          deployment: expect.objectContaining({
            product: 'Cloudflare Workers',
            environment: 'production',
            id: DEPLOY_ENTRY.version_id
          }),
          commentId: undefined,
          environment: {
            name: 'production',
            id: 'EN_kwDOJn0nrM5D_l8n',
            refId: REF_ID
          },
          state: DeploymentStatusState.Success
        })
      }).pipe(Effect.provide(WorkersLayer))
    }
  )
})
