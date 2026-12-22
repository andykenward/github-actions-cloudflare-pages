import {info, notice} from '@actions/core'
import * as Arr from 'effect/Array'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {Deployment} from '@/common/deployment.js'
import type {WorkflowEvent} from '@/common/github/workflow-event/types.js'

import {NAME_LABELS} from '@/common/deployment.js'
import {
  AddPullRequestCommentDocument,
  GetBranchCommitDocument,
  GetOpenPullRequestsByBranchDocument,
  GetPullRequestIdDocument
} from '@/gql/graphql.js'

import {GitHubApi, GitHubApiError} from './api/client.js'
import {GitHubContext} from './context.js'

// oxlint-disable-next-line unicorn/throw-new-error
class CommentError extends Schema.TaggedError<
  CommentError,
  {readonly brand: unique symbol}
>()('CommentError', {
  message: Schema.String
}) {}

/** The node id of pull request `number`, failing with `notFound` if none. */
const pullRequestNodeId = Effect.fn('pullRequestNodeId')(function* (
  number: number,
  notFound: string
) {
  const {repo} = yield* GitHubContext
  const github = yield* GitHubApi

  const {data, errors} = yield* github.request({
    query: GetPullRequestIdDocument,
    variables: {
      owner: repo.owner,
      repo: repo.repo,
      number
    },
    options: {errorThrows: false}
  })

  // `[].every` is true, so an empty array must not read as not found.
  if (errors && Arr.isArrayNonEmpty(errors)) {
    // GitHub answers a pull request that doesn't exist with a NOT_FOUND error.
    return yield* errors.every(error => error.type === 'NOT_FOUND')
      ? new CommentError({message: notFound})
      : GitHubApiError.fromGraphqlErrors(errors)
  }

  const nodeId = data?.repository?.pullRequest?.id
  if (!nodeId) {
    return yield* new CommentError({message: notFound})
  }
  return nodeId
})

/**
 * The first open pull request headed by the context branch, or `undefined`
 * when there is none, or the run is on a tag. One from a fork's branch of the
 * same name doesn't count. A dispatch often has no pull request (a production
 * deploy from the default branch, say), and the comment is all it would be
 * for, so the deploy goes on without one.
 */
const pullRequestToCommentWorkflowDispatch = Effect.fn(
  'pullRequestToCommentWorkflowDispatch'
)(function* () {
  const {repo, branch, tag} = yield* GitHubContext
  if (tag) {
    notice(
      `This workflow_dispatch ran on tag '${branch}', which heads no pull request, so the deploy posts no comment. Set pr-number to comment on one.`
    )
    return
  }
  const github = yield* GitHubApi

  const response = yield* github.request({
    query: GetOpenPullRequestsByBranchDocument,
    variables: {
      owner: repo.owner,
      repo: repo.repo,
      headRefName: branch
    }
  })

  const nodeId = response.data?.repository?.pullRequests.nodes?.find(
    pullRequest => pullRequest?.isCrossRepository === false
  )?.id
  if (!nodeId) {
    notice(
      `No open pull request from this repository's branch '${branch}' was found, so this workflow_dispatch deploy posts no comment. Set pr-number to comment on one.`
    )
    return
  }
  return nodeId
})

type WorkflowRunPayload = Extract<
  WorkflowEvent,
  {eventName: 'workflow_run'}
>['payload']

/**
 * Fails when the context branch has moved on from the run's commit: CI for an
 * older push can finish last, or be re-run, and its build would replace the
 * newer commit's. A pushed tag starts a run too, and is no branch to compare.
 */
const checkBranchCommit = Effect.fn('checkBranchCommit')(function* () {
  const {repo, branch, sha} = yield* GitHubContext
  const github = yield* GitHubApi

  const {data} = yield* github.request({
    query: GetBranchCommitDocument,
    variables: {
      owner: repo.owner,
      repo: repo.repo,
      // A short name would find a tag as well.
      qualifiedName: `refs/heads/${branch}`
    }
  })

  const commit = data?.repository?.ref?.target?.oid
  if (commit && commit !== sha) {
    return yield* new CommentError({
      message: `This workflow_run is out of date: branch '${branch}' is no longer at commit ${sha}. Deploy the branch's newest commit instead.`
    })
  }
})

/**
 * The single pull request of this repository in the `workflow_run` payload
 * whose head matches the run's branch and sha. A run that a push started may
 * have none, as a push of the default branch does. But when the branch, or its
 * pull request, is at another commit, the run is out of date, and fails.
 */
const pullRequestToCommentWorkflowRun = Effect.fn(
  'pullRequestToCommentWorkflowRun'
)(function* (payload: WorkflowRunPayload) {
  const {event, head_branch, head_sha, pull_requests} = payload.workflow_run
  const branchPullRequests = pull_requests
    .filter(pullRequest => pullRequest !== null)
    .filter(
      ({base, head}) =>
        base.repo.id === payload.repository.id && head.ref === head_branch
    )
  const [match, ...rest] = branchPullRequests.filter(
    ({head}) => head.sha === head_sha
  )

  if (!match) {
    if (event === 'push' && branchPullRequests.length === 0) {
      yield* checkBranchCommit()
      return
    }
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

  return yield* pullRequestNodeId(
    match.number,
    'No pull request node id found for workflow_run event'
  )
})

/**
 * The pull request to comment on — `pullRequestNumber` when the input is set, else
 * detected from the event — or `undefined` when there is none. It does not
 * depend on the deployment, so the deploy resolves it while wrangler runs.
 */
export const pullRequestToComment = Effect.fn('pullRequestToComment')(
  function* (pullRequestNumber: number | undefined) {
    const {event} = yield* GitHubContext

    if (pullRequestNumber !== undefined) {
      return yield* pullRequestNodeId(
        pullRequestNumber,
        `No pull request node id found for pr-number input: ${pullRequestNumber}`
      )
    }

    const {eventName, payload} = event

    switch (eventName) {
      case 'workflow_dispatch': {
        return yield* pullRequestToCommentWorkflowDispatch()
      }
      case 'workflow_run': {
        return yield* pullRequestToCommentWorkflowRun(payload)
      }
      case 'pull_request': {
        if (payload.action === 'closed') {
          return
        }

        return payload.pull_request.node_id
      }
      default: {
        return
      }
    }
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
  return `${fence}\n${text}\n${fence}`
}

/** The most characters GitHub takes in a comment; it refuses a longer one. */
const COMMENT_LENGTH_MAX = 65_536

/** A code point above this takes two UTF-16 units. */
const UTF16_UNIT_MAX = 0xff_ff

const HALVES = 2

const OUTPUT_HEADING = '\n\n### Wrangler Output\n'

const OUTPUT_CUT_NOTE =
  'The output is too long for a comment, so its beginning was cut. The step log has all of it.\n'

/**
 * The comment's Wrangler Output section, at most `lengthMax` long: all of
 * `output`, or as much of its end as fits, where wrangler prints its result.
 */
const outputSection = (output: string, lengthMax: number): string => {
  const whole = `${OUTPUT_HEADING}${codeBlock(output)}`
  if (whole.length <= lengthMax) {
    return whole
  }
  const heading = `${OUTPUT_HEADING}${OUTPUT_CUT_NOTE}`
  const room = lengthMax - heading.length
  // The longest end that fits, found by its length's bits, the highest first:
  // a longer text never has a shorter block.
  let length = 0
  for (let step = COMMENT_LENGTH_MAX; step >= 1; step /= HALVES) {
    if (codeBlock(output.slice(-length - step)).length <= room) {
      length += step
    }
  }
  // The cut may have landed inside a character of two UTF-16 units.
  const start = output.length - length
  const isSplit = (output.codePointAt(start - 1) ?? 0) > UTF16_UNIT_MAX
  return `${heading}${codeBlock(output.slice(isSplit ? start + 1 : start))}`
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

  const details = [
    `## ${deployment.product} Deployment`,
    `**Event Name:** ${event.eventName}`,
    `**Environment:** ${deployment.environment}`,
    `**${NAME_LABELS[deployment.product]}:** ${deployment.name}`,
    `**Built with commit:** ${sha}`,
    `**Preview URL:** ${deployment.url}`,
    `**Branch Preview URL:** ${deployment.alias}`
  ].join('\n')
  // Wrangler's output goes in a code block, so nothing in it is read as
  // markdown.
  const output =
    wranglerOutput === undefined
      ? ''
      : outputSection(wranglerOutput, COMMENT_LENGTH_MAX - details.length)

  const comment = yield* github.request({
    query: AddPullRequestCommentDocument,
    variables: {
      input: {subjectId: pullRequestId, body: `${details}${output}`}
    }
  })
  return comment.data?.addComment?.commentEdge?.node?.id
})
