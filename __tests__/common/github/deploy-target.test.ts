import {setFailed} from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import {afterEach, beforeEach, describe, expect, vi} from 'vitest'

import type {GitHubGraphQLError} from '@/common/github/api/client.js'
import type {GetDeployTargetQuery} from '@/gql/graphql.js'
import type {MockApi} from '@/tests/helpers/api.js'

import {GitHubApi} from '@/common/github/api/client.js'
import {GitHubContext} from '@/common/github/context.js'
import {getDeployTarget} from '@/common/github/deploy-target.js'
import {CommonInputs} from '@/common/inputs.js'
import {CommonLayer} from '@/common/layer.js'
import {GetDeployTargetDocument} from '@/gql/graphql.js'
import {MOCK_PULL_REQUEST_NODE_ID, setMockApi} from '@/tests/helpers/api.js'

vi.mock(import('@actions/core'))

type Context = GitHubContext['Service']

const ENVIRONMENT_NAME = 'mock-github-environment'
const ENVIRONMENT = {name: 'unlike-dev (Preview)', id: 'EN_kwDOJn0nrM5D_l8n'}
const REF = {id: 'MDg6Q2hlY2tSdW4xMjM0NTY3ODk='}
const PULL_REQUEST_ID = 'PR_kwDOJn0nrM5RbMPN'

/**
 * The services `getDeployTarget` needs, with the GitHub context replaced —
 * for events and pull request lists the payload fixtures don't cover.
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
            branch: 'feature-branch',
            sha: 'ffac537e6cbbf934b08745a378932722df287a53',
            graphqlEndpoint: 'https://api.github.com/graphql',
            apiUrl: 'https://api.github.com',
            ref: 'refs/heads/feature-branch',
            ...context
          })
        )
      )
    )
  )

const WORKFLOW_DISPATCH = withContext({
  event: {eventName: 'workflow_dispatch', payload: {}}
})

/** A `workflow_run` whose pull requests are `pullRequests`. */
const workflowRun = (
  pullRequests: ReadonlyArray<{
    number: number
    head: {ref: string; sha: string}
  }>
) =>
  withContext({
    event: {
      eventName: 'workflow_run',
      payload: {
        workflow_run: {
          head_branch: 'feature-branch',
          head_sha: '3484a3fb816e0859fd6e1cea078d76385ff50625',
          pull_requests: [...pullRequests]
        }
      }
    }
  })

/** The lookup for the test environment, with `pullRequestNumber` as the input. */
const deployTarget = (pullRequestNumber?: number) =>
  getDeployTarget(ENVIRONMENT_NAME, pullRequestNumber)

const HEAD = {
  ref: 'feature-branch',
  sha: '3484a3fb816e0859fd6e1cea078d76385ff50625'
}

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('getDeployTarget', () => {
  let mockApi: MockApi

  /**
   * GitHub's answer to the one lookup. `qualifiedName` is the context's ref;
   * `lookup` is what the event asks for the pull request with.
   */
  const intercept = (
    {
      qualifiedName = 'refs/heads/feature-branch',
      lookup = {byNumber: false, byBranch: false}
    }: {
      qualifiedName?: string
      lookup?: {
        byNumber: boolean
        number?: number
        byBranch: boolean
        headRefName?: string
      }
    },
    data: GetDeployTargetQuery,
    errors?: GitHubGraphQLError[]
  ): void => {
    mockApi.interceptGithub(
      {
        query: GetDeployTargetDocument,
        variables: {
          owner: 'andykenward',
          repo: 'github-actions-cloudflare-pages',
          environmentName: ENVIRONMENT_NAME,
          qualifiedName,
          ...lookup
        }
      },
      {data, errors}
    )
  }

  beforeEach(() => {
    mockApi = setMockApi()
  })

  afterEach(async () => {
    mockApi.mockAgent.assertNoPendingInterceptors()
    await mockApi.mockAgent.close()
  })

  describe('environment', () => {
    it.effect('finds the environment and the ref', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        intercept(
          {qualifiedName: 'mock-github-head-ref'},
          {repository: {environment: ENVIRONMENT, ref: REF}}
        )

        // A `pull_request` event names its own pull request.
        expect(yield* deployTarget()).toStrictEqual({
          environment: {...ENVIRONMENT, refId: REF.id},
          pullRequestId: MOCK_PULL_REQUEST_NODE_ID
        })
      }).pipe(Effect.provide(CommonLayer))
    )

    // What GitHub returns when the token lacks a permission — README.md's
    // Troubleshooting table quotes the message.
    const FORBIDDEN_ERRORS: GitHubGraphQLError[] = [
      {
        type: 'FORBIDDEN',
        path: ['repository', 'environment'],
        message: 'Resource not accessible by integration'
      }
    ]

    it.effect.each([
      {
        title: 'GraphQL errors',
        // oxlint-disable-next-line unicorn/no-null
        data: {repository: {environment: null, ref: REF}},
        errors: FORBIDDEN_ERRORS,
        expected: `GitHub Environment: Errors - ${JSON.stringify(FORBIDDEN_ERRORS)}`
      },
      {
        // What GitHub returns: `environment: null` and a NOT_FOUND error.
        title: 'a missing environment',
        // oxlint-disable-next-line unicorn/no-null
        data: {repository: {environment: null, ref: REF}},
        errors: [
          {
            type: 'NOT_FOUND',
            path: ['repository', 'environment'],
            message: `Could not resolve to an Environment with the name ${ENVIRONMENT_NAME}.`
          }
        ],
        expected: `GitHub Environment: Not created for ${ENVIRONMENT_NAME}`
      },
      {
        title: 'a missing ref',
        // oxlint-disable-next-line unicorn/no-null
        data: {repository: {environment: ENVIRONMENT, ref: null}},
        errors: undefined,
        expected: `GitHub Environment: No ref id ${ENVIRONMENT_NAME}`
      }
    ] satisfies Array<{
      title: string
      data: GetDeployTargetQuery
      errors: GitHubGraphQLError[] | undefined
      expected: string
    }>)(
      'fails on $title without calling setFailed',
      ({data, errors, expected}) =>
        Effect.gen(function* () {
          expect.assertions(2)

          intercept({qualifiedName: 'mock-github-head-ref'}, data, errors)

          const failure = yield* Effect.flip(deployTarget())

          expect(failure.message).toBe(expected)
          // The entry point's `reportFailure` fails the step once; calling it
          // here too produced a duplicate error annotation.
          expect(setFailed).not.toHaveBeenCalled()
        }).pipe(Effect.provide(CommonLayer))
    )
  })

  describe('pull request', () => {
    const FOUND = {
      repository: {
        environment: ENVIRONMENT,
        ref: REF,
        pullRequest: {id: PULL_REQUEST_ID}
      }
    }

    it.effect('resolves the pr-number input, over the event', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        // No branch lookup: the input wins over the event.
        intercept(
          {lookup: {byNumber: true, number: 123, byBranch: false}},
          FOUND
        )

        const {pullRequestId} = yield* deployTarget(123)
        expect(pullRequestId).toBe(PULL_REQUEST_ID)
      }).pipe(Effect.provide(WORKFLOW_DISPATCH))
    )

    it.effect(
      'fails with the not-found message when pr-number does not exist',
      () =>
        Effect.gen(function* () {
          expect.assertions(2)

          intercept(
            {lookup: {byNumber: true, number: 999, byBranch: false}},
            // oxlint-disable-next-line unicorn/no-null
            {repository: {...FOUND.repository, pullRequest: null}},
            [
              {
                type: 'NOT_FOUND',
                path: ['repository', 'pullRequest'],
                locations: [{line: 3, column: 5}],
                message:
                  'Could not resolve to a PullRequest with the number of 999.'
              }
            ]
          )

          const error = yield* Effect.flip(deployTarget(999))

          // README.md's Troubleshooting table quotes this message.
          expect(error._tag).toBe('CommentError')
          expect(error.message).toBe(
            'No pull request node id found for pr-number input: 999'
          )
        }).pipe(Effect.provide(WORKFLOW_DISPATCH))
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
        intercept(
          {lookup: {byNumber: true, number: 999, byBranch: false}},
          // oxlint-disable-next-line unicorn/no-null
          {repository: {...FOUND.repository, pullRequest: null}},
          errors
        )

        const error = yield* Effect.flip(deployTarget(999))

        expect(error._tag).toBe('GitHubApiError')
        expect(error.message).toBe(JSON.stringify(errors))
      }).pipe(Effect.provide(WORKFLOW_DISPATCH))
    )

    it.effect('resolves the workflow_run pull request matching its head', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        intercept({lookup: {byNumber: true, number: 3, byBranch: false}}, FOUND)

        const {pullRequestId} = yield* deployTarget()
        expect(pullRequestId).toBe(PULL_REQUEST_ID)
      }).pipe(
        // Only #3 matches both the head branch and sha; #4 and #5 each differ
        // in one, so each condition must be checked.
        Effect.provide(
          workflowRun([
            {number: 2, head: {ref: 'other-branch', sha: 'different-sha'}},
            {number: 3, head: HEAD},
            {number: 4, head: {...HEAD, sha: 'different-sha'}},
            {number: 5, head: {...HEAD, ref: 'other-branch'}}
          ])
        )
      )
    )

    it.effect.each([
      {
        title: 'no workflow_run pull request matches the head',
        pullRequests: [],
        message:
          'No pull request found in workflow_run event matching head branch and sha'
      },
      {
        title: 'several workflow_run pull requests match the head',
        pullRequests: [
          {number: 2, head: HEAD},
          {number: 3, head: HEAD}
        ],
        message:
          'Multiple pull requests found in workflow_run event matching head branch and sha'
      }
    ])('fails before asking GitHub when $title', ({pullRequests, message}) =>
      Effect.gen(function* () {
        expect.assertions(1)

        // No interceptors: any GitHub request would fail the test.
        const error = yield* Effect.flip(deployTarget())
        expect(error.message).toBe(message)
      }).pipe(Effect.provide(workflowRun(pullRequests)))
    )

    it.effect(
      'resolves the open pull request of the workflow_dispatch branch',
      () =>
        Effect.gen(function* () {
          expect.assertions(1)

          intercept(
            {
              lookup: {
                byNumber: false,
                byBranch: true,
                headRefName: 'feature-branch'
              }
            },
            {
              repository: {
                environment: ENVIRONMENT,
                ref: REF,
                pullRequests: {nodes: [{id: PULL_REQUEST_ID}]}
              }
            }
          )

          const {pullRequestId} = yield* deployTarget()
          expect(pullRequestId).toBe(PULL_REQUEST_ID)
        }).pipe(Effect.provide(WORKFLOW_DISPATCH))
    )

    it.effect(
      'fails when the workflow_dispatch branch has no open pull request',
      () =>
        Effect.gen(function* () {
          expect.assertions(1)

          intercept(
            {
              lookup: {
                byNumber: false,
                byBranch: true,
                headRefName: 'feature-branch'
              }
            },
            {
              repository: {
                environment: ENVIRONMENT,
                ref: REF,
                pullRequests: {nodes: []}
              }
            }
          )

          const error = yield* Effect.flip(deployTarget())
          expect(error.message).toBe(
            'No pull request node id found for workflow_dispatch event'
          )
        }).pipe(Effect.provide(WORKFLOW_DISPATCH))
    )

    it.effect(
      'fails with a GitHub error on the workflow_dispatch lookup as-is',
      () =>
        Effect.gen(function* () {
          expect.assertions(2)

          const errors = [
            {
              type: 'FORBIDDEN',
              path: ['repository', 'pullRequests'],
              message: 'Resource not accessible by integration'
            }
          ]
          intercept(
            {
              lookup: {
                byNumber: false,
                byBranch: true,
                headRefName: 'feature-branch'
              }
            },
            {repository: {environment: ENVIRONMENT, ref: REF}},
            errors
          )

          const error = yield* Effect.flip(deployTarget())
          expect(error._tag).toBe('GitHubApiError')
          expect(error.message).toBe(JSON.stringify(errors))
        }).pipe(Effect.provide(WORKFLOW_DISPATCH))
    )

    it.effect('has no pull request for a closed one', () => {
      vi.stubEnv(
        'GITHUB_EVENT_PATH',
        '__generated__/payloads/api.github.com/pull_request/closed.payload.json'
      )

      return Effect.gen(function* () {
        expect.assertions(1)

        intercept(
          {qualifiedName: 'mock-github-head-ref'},
          {repository: {environment: ENVIRONMENT, ref: REF}}
        )

        const {pullRequestId} = yield* deployTarget()
        expect(pullRequestId).toBeUndefined()
      }).pipe(Effect.provide(CommonLayer))
    })

    // `push` is supported but has no pull request; `issues` stands in for the
    // events `runDeploy` rejects before looking anything up.
    it.effect.each([
      {eventName: 'push' as const},
      {eventName: 'issues' as const}
    ])('has no pull request for $eventName', ({eventName}) =>
      Effect.gen(function* () {
        expect.assertions(1)

        intercept({}, {repository: {environment: ENVIRONMENT, ref: REF}})

        const {pullRequestId} = yield* deployTarget()
        expect(pullRequestId).toBeUndefined()
      }).pipe(Effect.provide(withContext({event: {eventName, payload: {}}})))
    )
  })
})
