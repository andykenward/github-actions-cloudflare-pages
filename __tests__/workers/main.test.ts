import {readFileSync} from 'node:fs'

import {setOutput} from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {afterEach, beforeEach, describe, expect, vi} from 'vitest'

import type {MockApi} from '@/tests/helpers/api.js'

import {addComment} from '@/common/github/comment.js'
import {createGitHubDeployment} from '@/common/github/deployment/create.js'
import {execFileAsync} from '@/common/utils.js'
import {GetEnvironmentAndRefDocument} from '@/gql/graphql.js'
import {INPUT_KEY_CLOUDFLARE_ENVIRONMENT} from '@/input-keys'
import {
  MOCK_PREVIEW_DEPLOYMENT_ID,
  MOCK_PREVIEW_ID,
  setMockApi
} from '@/tests/helpers/api.js'
import {stubInputEnv} from '@/tests/helpers/inputs.js'
import {wranglerWriting} from '@/tests/helpers/wrangler.js'
import {run, WorkersLayer} from '@/workers/main.js'

vi.mock(import('@actions/core'))
vi.mock(import('@/common/utils.js'))
vi.mock(import('@/common/github/deployment/create.js'))
vi.mock(import('@/common/github/comment.js'))

const REF_ID = 'MDg6Q2hlY2tSdW4xMjM0NTY3ODk='

const ENVIRONMENT = {name: 'preview', id: 'EN_kwDOJn0nrM5D_l8n'}

const output = (name: string): string =>
  readFileSync(`__fixtures__/wrangler/${name}.output.jsonl`, 'utf8')

describe('workers', () => {
  let mockApi: MockApi

  beforeEach(() => {
    mockApi = setMockApi()
    mockApi.interceptGithub(
      {
        query: GetEnvironmentAndRefDocument,
        variables: {
          owner: 'andykenward',
          repo: 'github-actions-cloudflare-pages',
          environmentName: 'mock-github-environment',
          qualifiedName: 'mock-github-head-ref'
        }
      },
      {data: {repository: {environment: ENVIRONMENT, ref: {id: REF_ID}}}}
    )
  })

  afterEach(async () => {
    mockApi.mockAgent.assertNoPendingInterceptors()
    await mockApi.mockAgent.close()
    vi.mocked(execFileAsync).mockReset()
  })

  it.effect('deploys a Preview, comments and records it', () =>
    Effect.gen(function* () {
      expect.assertions(3)
      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerWriting(output('preview')) as never
      )

      yield* run

      expect(setOutput).toHaveBeenCalledWith('id', MOCK_PREVIEW_DEPLOYMENT_ID)
      expect(vi.mocked(addComment).mock.calls[0]?.[1]).toMatchObject({
        product: 'Cloudflare Workers',
        environment: 'preview'
      })
      expect(createGitHubDeployment).toHaveBeenCalledExactlyOnceWith({
        // oxlint-disable-next-line typescript/no-unsafe-assignment
        deployment: expect.objectContaining({
          id: MOCK_PREVIEW_DEPLOYMENT_ID,
          // oxlint-disable-next-line typescript/no-unsafe-assignment
          cloudflare: expect.objectContaining({previewId: MOCK_PREVIEW_ID})
        }),
        commentId: 'mock-comment-id',
        environment: {...ENVIRONMENT, refId: REF_ID}
      })
    }).pipe(Effect.provide(WorkersLayer))
  )

  it.effect('deploys to production when asked', () => {
    // Read when `WorkersLayer` is built, so stub before providing it.
    stubInputEnv(INPUT_KEY_CLOUDFLARE_ENVIRONMENT, 'production')

    return Effect.gen(function* () {
      expect.assertions(2)
      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerWriting(output('deploy')) as never
      )

      yield* run

      expect(vi.mocked(execFileAsync).mock.calls[0]?.[1]?.[1]).toBe('deploy')
      expect(setOutput).toHaveBeenCalledWith('environment', 'production')
    }).pipe(Effect.provide(WorkersLayer))
  })
})
