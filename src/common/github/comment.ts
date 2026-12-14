import assert from 'node:assert/strict'

import {info} from '@actions/core'
import * as Arr from 'effect/Array'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {Deployment} from '@/common/deployment.js'
import type {WorkflowEvent} from '@/common/github/workflow-event/types.js'
import type {GetDeployTargetQuery} from '@/gql/graphql.js'

import {cloudflareFacts, deploymentUrls} from '@/common/deployment.js'
import {AddPullRequestCommentDocument} from '@/gql/graphql.js'

import type {GitHubGraphQLError} from './api/client.js'

import {GitHubApi, GitHubApiError} from './api/client.js'
import {GitHubContext} from './context.js'

// oxlint-disable-next-line unicorn/throw-new-error
class CommentError extends Schema.TaggedError<
  CommentError,
  {readonly brand: unique symbol}
>()('CommentError', {
  message: Schema.String
}) {}

/**
 * How the pull request to comment on is found: by `number`, by its head
 * branch, or already `known` from the event (`undefined` when there is none).
 * `notFound` is the message when GitHub has no such pull request.
 */
export type PullRequestLookup =
  | {readonly by: 'number'; readonly number: number; readonly notFound: string}
  | {readonly by: 'branch'; readonly headRefName: string}
  | {readonly by: 'known'; readonly id: string | undefined}

type WorkflowRunPayload = Extract<
  WorkflowEvent,
  {eventName: 'workflow_run'}
>['payload']

/**
 * The number of the single pull request in the `workflow_run` payload whose
 * head matches the run's branch and sha.
 */
const pullRequestLookupWorkflowRun = Effect.fn('pullRequestLookupWorkflowRun')(
  function* (payload: WorkflowRunPayload) {
    const {head_branch, head_sha} = payload.workflow_run
    const [match, ...rest] = payload.workflow_run.pull_requests.filter(
      pullRequest =>
        pullRequest !== null &&
        pullRequest.head.ref === head_branch &&
        pullRequest.head.sha === head_sha
    )

    if (!match) {
      return yield* new CommentError({
        message:
          'No pull request found in workflow_run event matching head branch and sha'
      })
    }

    if (rest.length > 0) {
      return yield* new CommentError({
        message:
          'Multiple pull requests found in workflow_run event matching head branch and sha'
      })
    }

    return match.number
  }
)

/**
 * How to find the pull request to comment on: `pullRequestNumber` when the
 * input is set, else from the event. It does not depend on the deployment, so
 * the deploy looks it up while wrangler runs.
 */
export const pullRequestLookup = Effect.fn('pullRequestLookup')(function* (
  pullRequestNumber: number | undefined
): Effect.fn.Return<PullRequestLookup, CommentError, GitHubContext> {
  if (pullRequestNumber !== undefined) {
    return {
      by: 'number',
      number: pullRequestNumber,
      notFound: `No pull request node id found for pr-number input: ${pullRequestNumber}`
    }
  }

  const {event, branch} = yield* GitHubContext
  const {eventName, payload} = event

  switch (eventName) {
    case 'workflow_dispatch': {
      return {by: 'branch', headRefName: branch}
    }
    case 'workflow_run': {
      return {
        by: 'number',
        number: yield* pullRequestLookupWorkflowRun(payload),
        notFound: 'No pull request node id found for workflow_run event'
      }
    }
    case 'pull_request': {
      return {
        by: 'known',
        id:
          payload.action === 'closed' ? undefined : payload.pull_request.node_id
      }
    }
    default: {
      return {by: 'known', id: undefined}
    }
  }
})

/** Whether a GraphQL error is the pull request lookup's, by its path. */
export const isPullRequestError = ({path}: GitHubGraphQLError): boolean =>
  path?.[0] === 'repository' &&
  (path[1] === 'pullRequest' || path[1] === 'pullRequests')

/**
 * The pull request's node id from GitHub's answer to `lookup`. `errors` are
 * the answer's errors at the pull request's path (`isPullRequestError`).
 */
export const pullRequestFromResponse = Effect.fn('pullRequestFromResponse')(
  function* (
    lookup: PullRequestLookup,
    repository: GetDeployTargetQuery['repository'] | undefined,
    errors: ReadonlyArray<GitHubGraphQLError>
  ): Effect.fn.Return<string | undefined, CommentError | GitHubApiError> {
    if (lookup.by === 'known') {
      assert.equal(errors.length, 0)
      return lookup.id
    }
    // GitHub answers a pull request that doesn't exist with a NOT_FOUND error.
    // `[].every` is true, so an empty array must not read as not found.
    if (Arr.isReadonlyArrayNonEmpty(errors)) {
      return yield* lookup.by === 'number' &&
      errors.every(error => error.type === 'NOT_FOUND')
        ? new CommentError({message: lookup.notFound})
        : GitHubApiError.fromGraphqlErrors(errors)
    }

    const nodeId =
      lookup.by === 'number'
        ? repository?.pullRequest?.id
        : repository?.pullRequests?.nodes?.[0]?.id
    if (!nodeId) {
      return yield* new CommentError({
        message:
          lookup.by === 'number'
            ? lookup.notFound
            : 'No pull request node id found for workflow_dispatch event'
      })
    }
    return nodeId
  }
)

/** The shortest fence Markdown accepts. */
const FENCE_LENGTH_MIN = 3

/**
 * `text` in a Markdown code block. Only a fence at least as long as the
 * opening one closes the block, so this one is longer than any run of
 * backticks in `text`.
 */
const codeBlock = (text: string): string => {
  let fenceLength = FENCE_LENGTH_MIN
  for (const [run] of text.matchAll(/`+/g)) {
    fenceLength = Math.max(fenceLength, run.length + 1)
  }
  const fence = '`'.repeat(fenceLength)
  assert.ok(!text.includes(fence))
  return `${fence}\n${text}\n${fence}`
}

/**
 * Posts the deployment comment on `pullRequestId`, when there is one.
 * `wranglerOutput` is appended in its own section; pass `undefined` to leave
 * it out (the `wrangler-comment-output` input).
 */
export const addComment = Effect.fn('addComment')(function* (
  pullRequestId: string | undefined,
  deployment: Deployment,
  wranglerOutput: string | undefined
) {
  if (!pullRequestId) {
    info('addComment - No Pull Request could be found to post comment.')
    return
  }

  const {sha, event} = yield* GitHubContext
  const github = yield* GitHubApi
  const {product, nameLabel, name} = cloudflareFacts(deployment.cloudflare)

  // Wrangler's output goes in a code block, so nothing in it is read as
  // markdown.
  const rawBody = [
    `## ${product} Deployment`,
    `**Event Name:** ${event.eventName}`,
    `**Environment:** ${deployment.environment}`,
    `**${nameLabel}:** ${name}`,
    `**Built with commit:** ${sha}`,
    ...deploymentUrls(deployment).map(([label, url]) => `**${label}:** ${url}`),
    ...(wranglerOutput === undefined
      ? []
      : ['', '### Wrangler Output', codeBlock(wranglerOutput)])
  ].join('\n')

  const comment = yield* github.request({
    query: AddPullRequestCommentDocument,
    variables: {
      input: {subjectId: pullRequestId, body: rawBody}
    }
  })
  return comment.data?.addComment?.commentEdge?.node?.id
})
