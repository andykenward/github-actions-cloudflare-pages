import {info, notice} from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import {afterEach, beforeEach, describe, expect, vi} from 'vitest'

import type {PagesDeployment} from '@/common/cloudflare/types.js'
import type {MockApi} from '@/tests/helpers/api.js'

import {pagesDeployment} from '@/common/cloudflare/deployment/create.js'
import {GitHubApi} from '@/common/github/api/client.js'
import {addComment, pullRequestToComment} from '@/common/github/comment.js'
import {GitHubContext} from '@/common/github/context.js'
import {CommonInputs} from '@/common/inputs.js'
import {CommonLayer} from '@/common/layer.js'
import {
  AddPullRequestCommentDocument,
  GetBranchCommitDocument,
  GetOpenPullRequestsByBranchDocument,
  GetPullRequestIdDocument
} from '@/gql/graphql.js'
import RESPONSE_DEPLOYMENTS from '@/responses/api.cloudflare.com/pages/deployments/deployments.response.json' with {type: 'json'}
import {MOCK_ACCOUNT_ID, setMockApi} from '@/tests/helpers/api.js'

vi.mock(import('@actions/core'))

const OWN_REPOSITORY = {id: 1, node_id: 'repo_node_id'}

type Context = GitHubContext['Service']

/**
 * Resolves the pull request — from `pullRequestNumber` when given, else the event —
 * then comments on it, as the deploy does.
 */
const comment = (
  deployment: PagesDeployment,
  output: string | undefined,
  pullRequestNumber?: number
) =>
  pullRequestToComment(pullRequestNumber).pipe(
    Effect.flatMap(pullRequestId =>
      addComment(
        pullRequestId,
        pagesDeployment(deployment, MOCK_ACCOUNT_ID),
        output
      )
    )
  )

/**
 * The services `addComment` needs, with the GitHub context replaced — for
 * events and pull request lists the payload fixtures don't cover.
 */
const withContext = (context: Pick<Context, 'event'> & Partial<Context>) =>
  GitHubApi.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        CommonInputs.layer,
        Layer.succeed(
          GitHubContext,
          GitHubContext.of({
            repo: {
              owner: 'andykenward',
              repo: 'github-actions-cloudflare-pages',
              node_id: 'repo_node_id'
            },
            branch: 'master',
            tag: false,
            sha: 'ffac537e6cbbf934b08745a378932722df287a53',
            graphqlEndpoint: 'https://api.github.com/graphql',
            apiUrl: 'https://api.github.com',
            ref: 'master',
            ...context
          })
        )
      )
    )
  )

const HEAD_SHA = '3484a3fb816e0859fd6e1cea078d76385ff50625'

/** An entry of a `workflow_run`'s `pull_requests`, merging into `repo`. */
const listed = (
  number: number,
  ref: string,
  sha: string,
  repo: {id: number} = OWN_REPOSITORY
) => ({number, head: {ref, sha}, base: {repo}})

type WorkflowRun = Extract<
  Context['event'],
  {eventName: 'workflow_run'}
>['payload']['workflow_run']

/** A `workflow_run` of this repository's `master` at `HEAD_SHA`. */
const workflowRun = (
  run: Pick<WorkflowRun, 'pull_requests'> & Partial<WorkflowRun>
): Context['event'] => ({
  eventName: 'workflow_run',
  payload: {
    repository: OWN_REPOSITORY,
    workflow_run: {
      event: 'pull_request',
      head_repository: OWN_REPOSITORY,
      head_branch: 'master',
      head_sha: HEAD_SHA,
      ...run
    }
  }
})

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

    it.effect('should not comment on a closed pull request', () => {
      vi.stubEnv(
        'GITHUB_EVENT_PATH',
        '__generated__/payloads/api.github.com/pull_request/closed.payload.json'
      )

      return Effect.gen(function* () {
        expect.assertions(2)

        // No interceptors: any GitHub request would fail the test.
        expect(yield* comment(mockData, 'success')).toBeUndefined()
        expect(info).toHaveBeenCalledWith(
          'addComment - No Pull Request could be found to post comment.'
        )
      }).pipe(Effect.provide(CommonLayer))
    })
  })

  describe('eventName: workflow_run', () => {
    it.effect('should add comment', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        mockApi.interceptGithub(
          {
            query: GetPullRequestIdDocument,
            variables: {
              owner: 'andykenward',
              repo: 'github-actions-cloudflare-pages',
              number: 3
            }
          },
          {
            data: {
              repository: {
                pullRequest: {
                  id: 'MDExOlB1bGxSZXF1ZXN0Mjc5MTQ3NDM3'
                }
              }
            }
          }
        )

        mockApi.interceptGithub(
          {
            query: AddPullRequestCommentDocument,
            variables: {
              input: {
                subjectId: 'MDExOlB1bGxSZXF1ZXN0Mjc5MTQ3NDM3',
                body: '## Cloudflare Pages Deployment\n**Event Name:** workflow_run\n**Environment:** production\n**Project:** cloudflare-pages-action\n**Built with commit:** 3484a3fb816e0859fd6e1cea078d76385ff50625\n**Preview URL:** https://206e215c.cloudflare-pages-action-a5z.pages.dev\n**Branch Preview URL:** https://unknown-branch.cloudflare-pages-action-a5z.pages.dev\n\n### Wrangler Output\n```\nsuccess\n```'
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
      }).pipe(
        Effect.provide(
          withContext({
            event: workflowRun({
              // Only #3 matches both the head branch and sha; #4 and #5
              // each differ in one, so each condition must be checked.
              pull_requests: [
                listed(2, 'other-branch', 'different-sha'),
                listed(3, 'master', HEAD_SHA),
                // In someone's fork, which numbers it.
                listed(1, 'master', HEAD_SHA, {id: 2}),
                listed(4, 'master', 'different-sha'),
                listed(5, 'other-branch', HEAD_SHA)
              ]
            }),
            sha: HEAD_SHA
          })
        )
      )
    )

    it.effect(
      'should fail when no workflow_run pull request matches the head branch and sha',
      () =>
        Effect.gen(function* () {
          expect.assertions(1)

          const error = yield* Effect.flip(comment(mockData, 'success'))

          expect(error.message).toBe(
            'No pull request found in workflow_run event matching head branch and sha'
          )
        }).pipe(
          Effect.provide(
            withContext({
              event: workflowRun({
                pull_requests: []
              })
            })
          )
        )
    )

    it.effect(
      'should fail when a push started the workflow_run and its pull request moved on',
      () =>
        Effect.gen(function* () {
          expect.assertions(1)

          const error = yield* Effect.flip(comment(mockData, 'success'))

          expect(error.message).toBe(
            'No pull request found in workflow_run event matching head branch and sha'
          )
        }).pipe(
          Effect.provide(
            withContext({
              event: workflowRun({
                event: 'push',
                head_branch: 'dev',
                pull_requests: [listed(7, 'dev', 'a'.repeat(40))]
              })
            })
          )
        )
    )

    it.effect.each([
      {
        title: 'deploy without a comment when the branch is at its commit',
        ref: {id: 'REF_1', target: {id: 'C_1', oid: HEAD_SHA}},
        error: undefined
      },
      {
        title: 'deploy without a comment when a pushed tag started it',
        // oxlint-disable-next-line unicorn/no-null
        ref: null,
        error: undefined
      },
      {
        title: 'fail when its branch moved on',
        ref: {id: 'REF_1', target: {id: 'C_1', oid: 'a'.repeat(40)}},
        error: `This workflow_run is out of date: branch 'master' is no longer at commit ${HEAD_SHA}. Deploy the branch's newest commit instead.`
      }
    ])(
      'should, for a push without a pull request, $title',
      ({ref, error: expected}) =>
        Effect.gen(function* () {
          expect.assertions(1)

          mockApi.interceptGithub(
            {
              query: GetBranchCommitDocument,
              variables: {
                owner: 'andykenward',
                repo: 'github-actions-cloudflare-pages',
                qualifiedName: 'refs/heads/master'
              }
            },
            {data: {repository: {ref}}}
          )

          const error = yield* comment(mockData, 'success').pipe(
            Effect.match({
              onFailure: ({message}) => message,
              onSuccess: commentId => commentId
            })
          )

          expect(error).toBe(expected)
        }).pipe(
          Effect.provide(
            withContext({
              event: workflowRun({event: 'push', pull_requests: []}),
              branch: 'master',
              sha: HEAD_SHA
            })
          )
        )
    )

    it.effect(
      'should fail when workflow_run has multiple matching pull requests',
      () =>
        Effect.gen(function* () {
          expect.assertions(1)

          const error = yield* Effect.flip(comment(mockData, 'success'))

          expect(error.message).toBe(
            'Multiple pull requests found in workflow_run event matching head branch and sha'
          )
        }).pipe(
          Effect.provide(
            withContext({
              event: workflowRun({
                pull_requests: [
                  listed(2, 'master', HEAD_SHA),
                  listed(3, 'master', HEAD_SHA)
                ]
              })
            })
          )
        )
    )
  })

  describe('pr-number input', () => {
    it.effect('should use pr-number to resolve pull request node id', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        mockApi.interceptGithub(
          {
            query: GetPullRequestIdDocument,
            variables: {
              owner: 'andykenward',
              repo: 'github-actions-cloudflare-pages',
              number: 123
            }
          },
          {
            data: {
              repository: {
                pullRequest: {
                  id: 'MDExOlB1bGxSZXF1ZXN0Mjc5MTQ3NDM3'
                }
              }
            }
          }
        )

        mockApi.interceptGithub(
          {
            query: AddPullRequestCommentDocument,
            variables: {
              input: {
                subjectId: 'MDExOlB1bGxSZXF1ZXN0Mjc5MTQ3NDM3',
                body: '## Cloudflare Pages Deployment\n**Event Name:** workflow_dispatch\n**Environment:** production\n**Project:** cloudflare-pages-action\n**Built with commit:** ffac537e6cbbf934b08745a378932722df287a53\n**Preview URL:** https://206e215c.cloudflare-pages-action-a5z.pages.dev\n**Branch Preview URL:** https://unknown-branch.cloudflare-pages-action-a5z.pages.dev\n\n### Wrangler Output\n```\nsuccess\n```'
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

        // No branch lookup: the input wins over the event.
        expect(yield* comment(mockData, 'success', 123)).toBe('1')
      }).pipe(
        Effect.provide(
          withContext({
            event: {
              eventName: 'workflow_dispatch',
              payload: {}
            },
            ref: 'refs/heads/feature-branch'
          })
        )
      )
    )

    it.effect(
      'fails with the not-found message when pr-number does not exist',
      () =>
        Effect.gen(function* () {
          expect.assertions(2)

          mockApi.interceptGithub(
            {
              query: GetPullRequestIdDocument,
              variables: {
                owner: 'andykenward',
                repo: 'github-actions-cloudflare-pages',
                number: 999
              }
            },
            {
              data: {repository: {pullRequest: null}},
              errors: [
                {
                  type: 'NOT_FOUND',
                  path: ['repository', 'pullRequest'],
                  locations: [{line: 3, column: 5}],
                  message:
                    'Could not resolve to a PullRequest with the number of 999.'
                }
              ]
            }
          )

          const error = yield* Effect.flip(comment(mockData, 'success', 999))

          // README.md's Troubleshooting table quotes this message.
          expect(error._tag).toBe('CommentError')
          expect(error.message).toBe(
            'No pull request node id found for pr-number input: 999'
          )
        }).pipe(Effect.provide(CommonLayer))
    )

    it.effect('fails with any other GitHub error for pr-number as-is', () =>
      Effect.gen(function* () {
        expect.assertions(2)

        const errors = [
          {
            type: 'FORBIDDEN',
            path: ['repository', 'pullRequest'],
            message: 'Resource not accessible by integration'
          }
        ]
        mockApi.interceptGithub(
          {
            query: GetPullRequestIdDocument,
            variables: {
              owner: 'andykenward',
              repo: 'github-actions-cloudflare-pages',
              number: 999
            }
          },
          {data: {repository: {pullRequest: null}}, errors}
        )

        const error = yield* Effect.flip(comment(mockData, 'success', 999))

        expect(error._tag).toBe('GitHubApiError')
        expect(error.message).toBe(JSON.stringify(errors))
      }).pipe(Effect.provide(CommonLayer))
    )
  })

  describe('eventName: workflow_dispatch', () => {
    const WORKFLOW_DISPATCH = withContext({
      event: {
        eventName: 'workflow_dispatch',
        payload: {}
      },
      branch: 'feature-branch',
      ref: 'refs/heads/feature-branch'
    })

    it.effect('should add comment', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        mockApi.interceptGithub(
          {
            query: GetOpenPullRequestsByBranchDocument,
            variables: {
              owner: 'andykenward',
              repo: 'github-actions-cloudflare-pages',
              headRefName: 'feature-branch'
            }
          },
          {
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {id: 'PR_fork', isCrossRepository: true},
                    {
                      id: 'MDExOlB1bGxSZXF1ZXN0Mjc5MTQ3NDM3',
                      isCrossRepository: false
                    }
                  ]
                }
              }
            }
          }
        )

        mockApi.interceptGithub(
          {
            query: AddPullRequestCommentDocument,
            variables: {
              input: {
                subjectId: 'MDExOlB1bGxSZXF1ZXN0Mjc5MTQ3NDM3',
                body: '## Cloudflare Pages Deployment\n**Event Name:** workflow_dispatch\n**Environment:** production\n**Project:** cloudflare-pages-action\n**Built with commit:** ffac537e6cbbf934b08745a378932722df287a53\n**Preview URL:** https://206e215c.cloudflare-pages-action-a5z.pages.dev\n**Branch Preview URL:** https://unknown-branch.cloudflare-pages-action-a5z.pages.dev\n\n### Wrangler Output\n```\nsuccess\n```'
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
      }).pipe(Effect.provide(WORKFLOW_DISPATCH))
    )

    it.effect(
      'posts no comment, with a notice, when workflow_dispatch has no matching pull request',
      () =>
        Effect.gen(function* () {
          expect.assertions(2)

          mockApi.interceptGithub(
            {
              query: GetOpenPullRequestsByBranchDocument,
              variables: {
                owner: 'andykenward',
                repo: 'github-actions-cloudflare-pages',
                headRefName: 'feature-branch'
              }
            },
            {
              data: {
                repository: {
                  pullRequests: {
                    nodes: []
                  }
                }
              }
            }
          )

          // No AddPullRequestComment interceptor: posting would fail the test.
          expect(yield* comment(mockData, 'success')).toBeUndefined()
          expect(notice).toHaveBeenCalledExactlyOnceWith(
            "No open pull request from this repository's branch 'feature-branch' was found, so this workflow_dispatch deploy posts no comment. Set pr-number to comment on one."
          )
        }).pipe(Effect.provide(WORKFLOW_DISPATCH))
    )
  })

  describe('eventName: other', () => {
    // `push` is supported but has no pull request; `issues` stands in for the
    // events `runDeploy` rejects before the comment is resolved.
    it.effect.each([
      {eventName: 'push' as const},
      {eventName: 'issues' as const}
    ])('posts no comment for $eventName', ({eventName}) =>
      Effect.gen(function* () {
        expect.assertions(1)

        // No interceptors: any GitHub request would fail the test.
        expect(yield* comment(mockData, 'success')).toBeUndefined()
      }).pipe(
        Effect.provide(
          withContext({
            event: {
              eventName,
              payload: {}
            }
          })
        )
      )
    )
  })
})
