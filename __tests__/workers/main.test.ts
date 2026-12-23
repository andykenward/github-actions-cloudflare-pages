import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {afterEach, beforeEach, describe, expect, vi} from 'vitest'

import type {MockApi} from '@/tests/helpers/api.js'

import {addComment} from '@/common/github/comment.js'
import {createGitHubDeployment} from '@/common/github/deployment/create.js'
import {execFileAsync} from '@/common/utils.js'
import {PREVIEW_ENTRY, wranglerOutput} from '@/fixtures/wrangler-workers.js'
import {
  DeploymentStatusState,
  GetEnvironmentAndRefDocument
} from '@/gql/graphql.js'
import {INPUT_KEY_CLOUDFLARE_ENVIRONMENT} from '@/input-keys'
import {setMockApi} from '@/tests/helpers/api.js'
import {stubInputEnv} from '@/tests/helpers/inputs.js'
import {wranglerWriting} from '@/tests/helpers/wrangler.js'
import {run, WorkersLayer} from '@/workers/main.js'

vi.mock(import('@actions/core'))
vi.mock(import('@/common/utils.js'))
vi.mock(import('@/common/github/deployment/create.js'))
vi.mock(import('@/common/github/comment.js'))

const REF_ID = 'MDg6Q2hlY2tSdW4xMjM0NTY3ODk='

describe('workers', () => {
  let mockApi: MockApi

  beforeEach(() => {
    mockApi = setMockApi()
  })

  afterEach(async () => {
    mockApi.mockAgent.assertNoPendingInterceptors()
    await mockApi.mockAgent.close()
    vi.mocked(execFileAsync).mockReset()
  })

  it.effect('deploys a Preview, comments and records the deployment', () => {
    stubInputEnv(INPUT_KEY_CLOUDFLARE_ENVIRONMENT, 'preview')

    return Effect.gen(function* () {
      expect.assertions(2)

      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerWriting(wranglerOutput(PREVIEW_ENTRY))
      )
      mockApi.interceptGithub(
        {
          query: GetEnvironmentAndRefDocument,
          variables: {
            owner: 'andykenward',
            repo: 'github-actions-cloudflare-pages',
            environmentName: 'mock-github-environment',
            qualifiedName: 'changes'
          }
        },
        {
          data: {
            repository: {
              environment: {name: 'preview', id: 'EN_kwDOJn0nrM5D_l8n'},
              ref: {id: REF_ID}
            }
          }
        }
      )

      yield* run

      expect(vi.mocked(addComment).mock.calls[0]?.[0]).toBe(
        'mock-pull-request-id'
      )
      expect(createGitHubDeployment).toHaveBeenCalledExactlyOnceWith({
        // oxlint-disable-next-line typescript/no-unsafe-assignment
        deployment: expect.objectContaining({
          product: 'Cloudflare Workers',
          id: PREVIEW_ENTRY.deployment_id
        }),
        commentId: 'mock-comment-id',
        environment: {
          name: 'preview',
          id: 'EN_kwDOJn0nrM5D_l8n',
          refId: REF_ID
        },
        state: DeploymentStatusState.Success
      })
    }).pipe(Effect.provide(WorkersLayer))
  })
})
