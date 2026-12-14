import {info} from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {afterEach, beforeEach, describe, expect, vi} from 'vitest'

import type {PagesDeployment} from '@/common/cloudflare/types.js'
import type {MockApi} from '@/tests/helpers/api.js'

import {pagesDeployment} from '@/common/cloudflare/pages/create.js'
import {workersDeployment} from '@/common/cloudflare/workers/create.js'
import {addComment} from '@/common/github/comment.js'
import {CommonLayer} from '@/common/layer.js'
import {AddPullRequestCommentDocument} from '@/gql/graphql.js'
import RESPONSE_DEPLOYMENTS from '@/responses/api.cloudflare.com/pages/deployments/deployments.response.json' with {type: 'json'}
import {
  MOCK_ACCOUNT_ID,
  MOCK_PULL_REQUEST_NODE_ID,
  setMockApi,
  MOCK_WORKER_NAME,
  MOCK_WORKER_URL,
  MOCK_WORKER_VERSION_ID
} from '@/tests/helpers/api.js'

vi.mock(import('@actions/core'))

/** Comments on the fixture's pull request, as the deploy does. */
const comment = (deployment: PagesDeployment, output: string | undefined) =>
  addComment(
    MOCK_PULL_REQUEST_NODE_ID,
    pagesDeployment(deployment, MOCK_ACCOUNT_ID),
    output
  )

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('addComment', () => {
  const mockData = RESPONSE_DEPLOYMENTS.result[0] as unknown as PagesDeployment
  let mockApi: MockApi

  beforeEach(() => {
    mockApi = setMockApi()
  })

  afterEach(async () => {
    mockApi.mockAgent.assertNoPendingInterceptors()
    await mockApi.mockAgent.close()
  })

  describe('eventName: pull_request', () => {
    it.effect('should add comment', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        mockApi.interceptGithub(
          {
            query: AddPullRequestCommentDocument,
            variables: {
              input: {
                subjectId: 'MDExOlB1bGxSZXF1ZXN0Mjc5MTQ3NDM3',
                body: '## Cloudflare Pages Deployment\n**Event Name:** pull_request\n**Environment:** production\n**Project:** cloudflare-pages-action\n**Built with commit:** ffac537e6cbbf934b08745a378932722df287a53\n**Preview URL:** https://206e215c.cloudflare-pages-action-a5z.pages.dev\n**Branch Preview URL:** https://unknown-branch.cloudflare-pages-action-a5z.pages.dev\n\n### Wrangler Output\n```\nsuccess\n```'
              }
            }
          },
          {
            data: {
              addComment: {
                commentEdge: {
                  node: {
                    id: '1'
                  }
                }
              }
            }
          }
        )

        expect(yield* comment(mockData, 'success')).toBe('1')
      }).pipe(Effect.provide(CommonLayer))
    )

    it.effect('shows a URL once when it is also the branch URL', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        mockApi.interceptGithub(
          {
            query: AddPullRequestCommentDocument,
            variables: {
              input: {
                subjectId: 'PR_1',
                body: `## Cloudflare Workers Deployment\n**Event Name:** pull_request\n**Environment:** production\n**Worker:** ${MOCK_WORKER_NAME}\n**Built with commit:** ffac537e6cbbf934b08745a378932722df287a53\n**URL:** ${MOCK_WORKER_URL}`
              }
            }
          },
          {data: {addComment: {commentEdge: {node: {id: '2'}}}}}
        )
        const deployment = workersDeployment({
          url: MOCK_WORKER_URL,
          alias: MOCK_WORKER_URL,
          cloudflare: {
            id: MOCK_WORKER_VERSION_ID,
            accountId: MOCK_ACCOUNT_ID,
            workerName: MOCK_WORKER_NAME,
            environment: 'production'
          }
        })

        // No wrangler output: the `wrangler-comment-output: false` case.
        // oxlint-disable-next-line unicorn/no-useless-undefined
        expect(yield* addComment('PR_1', deployment, undefined)).toBe('2')
      }).pipe(Effect.provide(CommonLayer))
    )

    it.effect.each([
      {output: 'before\n```\n@everyone', fence: '````'},
      {output: 'before\n`````\nafter ```', fence: '``````'},
      {output: 'run `npx wrangler`', fence: '```'}
    ])(
      'fences the Wrangler output with $fence so it cannot close the block',
      ({output, fence}) =>
        Effect.gen(function* () {
          expect.assertions(1)

          // The interceptor matches the request body, so it pins the fence.
          mockApi.interceptGithub(
            {
              query: AddPullRequestCommentDocument,
              variables: {
                input: {
                  subjectId: 'MDExOlB1bGxSZXF1ZXN0Mjc5MTQ3NDM3',
                  body: `## Cloudflare Pages Deployment\n**Event Name:** pull_request\n**Environment:** production\n**Project:** cloudflare-pages-action\n**Built with commit:** ffac537e6cbbf934b08745a378932722df287a53\n**Preview URL:** https://206e215c.cloudflare-pages-action-a5z.pages.dev\n**Branch Preview URL:** https://unknown-branch.cloudflare-pages-action-a5z.pages.dev\n\n### Wrangler Output\n${fence}\n${output}\n${fence}`
                }
              }
            },
            {data: {addComment: {commentEdge: {node: {id: '1'}}}}}
          )

          expect(yield* comment(mockData, output)).toBe('1')
        }).pipe(Effect.provide(CommonLayer))
    )

    it.effect('leaves the Wrangler Output section out when given none', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        mockApi.interceptGithub(
          {
            query: AddPullRequestCommentDocument,
            variables: {
              input: {
                subjectId: 'MDExOlB1bGxSZXF1ZXN0Mjc5MTQ3NDM3',
                body: '## Cloudflare Pages Deployment\n**Event Name:** pull_request\n**Environment:** production\n**Project:** cloudflare-pages-action\n**Built with commit:** ffac537e6cbbf934b08745a378932722df287a53\n**Preview URL:** https://206e215c.cloudflare-pages-action-a5z.pages.dev\n**Branch Preview URL:** https://unknown-branch.cloudflare-pages-action-a5z.pages.dev'
              }
            }
          },
          {
            data: {
              addComment: {
                commentEdge: {
                  node: {
                    id: '1'
                  }
                }
              }
            }
          }
        )

        // oxlint-disable-next-line unicorn/no-useless-undefined
        expect(yield* comment(mockData, undefined)).toBe('1')
      }).pipe(Effect.provide(CommonLayer))
    )

    it.effect('posts nothing without a pull request', () =>
      Effect.gen(function* () {
        expect.assertions(2)

        // No interceptors: any GitHub request would fail the test.
        expect(
          yield* addComment(
            undefined,
            pagesDeployment(mockData, MOCK_ACCOUNT_ID),
            'success'
          )
        ).toBeUndefined()
        expect(info).toHaveBeenCalledWith(
          'addComment - No Pull Request could be found to post comment.'
        )
      }).pipe(Effect.provide(CommonLayer))
    )
  })
})
