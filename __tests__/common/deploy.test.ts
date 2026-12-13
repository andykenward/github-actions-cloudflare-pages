import {warning} from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {afterEach, beforeEach, describe, expect, vi} from 'vitest'

import type {Deployment} from '@/common/deployment.js'
import type {MockApi} from '@/tests/helpers/api.js'

import {runDeploy} from '@/common/deploy.js'
import {GitHubApiError} from '@/common/github/api/client.js'
import {addComment} from '@/common/github/comment.js'
import {createGitHubDeployment} from '@/common/github/deployment/create.js'
import {CommonLayer} from '@/common/layer.js'
import {GetEnvironmentAndRefDocument} from '@/gql/graphql.js'
import {MOCK_ACCOUNT_ID, setMockApi} from '@/tests/helpers/api.js'

vi.mock(import('@actions/core'))
vi.mock(import('@/common/github/deployment/create.js'))
vi.mock(import('@/common/github/comment.js'))

const REF_ID = 'MDg6Q2hlY2tSdW4xMjM0NTY3ODk='

const DEPLOYMENT: Deployment = {
  product: 'Cloudflare Workers',
  id: 'd-1',
  url: 'https://d-1.example.workers.dev',
  alias: 'https://branch.example.workers.dev',
  environment: 'preview',
  nameLabel: 'Worker',
  name: 'worker',
  logUrl: 'https://dash.cloudflare.com/',
  cloudflare: {
    id: 'd-1',
    accountId: MOCK_ACCOUNT_ID,
    workerName: 'worker',
    environment: 'preview',
    previewId: 'p-1'
  }
}

const OPTIONS = {
  gitHubEnvironment: 'mock-github-environment',
  pullRequestNumber: undefined,
  wranglerCommentOutput: true
}

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('runDeploy', () => {
  let mockApi: MockApi

  /** GitHub's answer for the environment: found, or not. */
  const interceptEnvironment = (found: boolean): void => {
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
      found
        ? {
            data: {
              repository: {
                environment: {name: 'preview', id: 'EN_1'},
                ref: {id: REF_ID}
              }
            }
          }
        : {
            data: {repository: {environment: null, ref: {id: REF_ID}}},
            errors: [
              {
                type: 'NOT_FOUND',
                path: ['repository', 'environment'],
                message: 'Could not resolve to an Environment.'
              }
            ]
          }
    )
  }

  beforeEach(() => {
    mockApi = setMockApi()
  })

  afterEach(async () => {
    mockApi.mockAgent.assertNoPendingInterceptors()
    await mockApi.mockAgent.close()
  })

  it.effect('comments, then records the deployment', () =>
    Effect.gen(function* () {
      expect.assertions(2)
      interceptEnvironment(true)

      yield* runDeploy({
        ...OPTIONS,
        deploy: Effect.succeed({deployment: DEPLOYMENT, wranglerOutput: 'out'})
      })

      expect(addComment).toHaveBeenCalledExactlyOnceWith(
        'mock-pull-request-id',
        DEPLOYMENT,
        'out'
      )
      expect(createGitHubDeployment).toHaveBeenCalledExactlyOnceWith({
        deployment: DEPLOYMENT,
        commentId: 'mock-comment-id',
        environment: {name: 'preview', id: 'EN_1', refId: REF_ID}
      })
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect('interrupts the deploy when the environment is missing', () =>
    Effect.gen(function* () {
      expect.assertions(3)
      interceptEnvironment(false)
      let interrupted = false

      const error = yield* Effect.flip(
        runDeploy({
          ...OPTIONS,
          deploy: Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interrupted = true
              })
            )
          )
        })
      )

      expect(error._tag).toBe('EnvironmentError')
      expect(interrupted).toBe(true)
      expect(createGitHubDeployment).not.toHaveBeenCalled()
    }).pipe(Effect.provide(CommonLayer))
  )

  it.effect(
    'records the deployment without a comment when commenting fails',
    () =>
      Effect.gen(function* () {
        expect.assertions(2)
        interceptEnvironment(true)
        vi.mocked(addComment).mockReturnValueOnce(
          Effect.fail(
            new GitHubApiError({message: 'rate limited', cause: undefined})
          )
        )

        yield* runDeploy({
          ...OPTIONS,
          wranglerCommentOutput: false,
          deploy: Effect.succeed({
            deployment: DEPLOYMENT,
            wranglerOutput: 'out'
          })
        })

        expect(warning).toHaveBeenCalledWith(
          'addComment - Posting the pull request comment failed; recording the deployment without one: rate limited'
        )
        expect(
          vi.mocked(createGitHubDeployment).mock.calls[0]?.[0]
        ).toMatchObject({commentId: undefined})
      }).pipe(Effect.provide(CommonLayer))
  )
})
