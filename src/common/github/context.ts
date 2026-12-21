import assert from 'node:assert/strict'

import {debug, isDebug} from '@actions/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'

import type {WorkflowEvent} from './workflow-event/types.js'

import {errorMessage} from '../errors.js'
import {raise} from '../utils.js'
import {getWorkflowEvent} from './workflow-event/workflow-event.js'

export interface Repo {
  owner: string
  repo: string
  /**
   * The GraphQL identifier of the repository.
   */
  node_id: string
}

interface GitHubContextShape {
  /**
   * The event that triggered the workflow run.
   */
  event: WorkflowEvent
  repo: Repo
  /**
   * The short name of the branch (or tag) the run is about, e.g.
   * `feature-branch-1`: wrangler's `--branch` unless the `branch` input
   * overrides it, and what the delete action lists deployments by. See
   * `getGitHubContextBranch` for where each event takes it from.
   */
  branch: string
  /**
   * Whether `branch` names a tag. GitHub lists a tag's deployments together
   * with those of a branch of the same name, so the delete action deletes
   * none for a tag.
   */
  tag: boolean
  /**
   * The commit SHA that triggered the workflow. The value of this commit SHA
   * depends on the event that triggered the workflow.
   * For more information, see "Events that trigger workflows."
   *
   * Example: `ffac537e6cbbf934b08745a378932722df287a53`.
   */
  sha: string
  /**
   * Returns the GraphQL API URL. For example: https://api.github.com/graphql.
   */
  graphqlEndpoint: string
  /**
   * Returns the REST API URL. For example: https://api.github.com.
   */
  apiUrl: string

  /**
   * The ref a GitHub Deployment is created on: a branch name, or the
   * fully-formed ref when the payload carries one
   * (`refs/heads/feature-branch-1` on `push`). Only `checkEnvironment` reads
   * it, to resolve the ref's node id; use `branch` for everything else. See
   * `getGitHubContextRef`.
   */
  ref: string
}

const getGitHubContextRepo = (event: WorkflowEvent): Repo => {
  const [owner, repo, ...rest] = process.env.GITHUB_REPOSITORY?.split('/') ?? []

  return owner && repo && rest.length === 0
    ? {
        owner,
        repo,
        node_id:
          event.payload.repository?.node_id ||
          raise('context.repo: no repo node_id in payload')
      }
    : raise(
        "context.repo: requires a GITHUB_REPOSITORY environment variable like 'owner/repo'"
      )
}

/** The events a run's branch can be read from; every other one fails. */
const CONTEXT_EVENT_NAMES = new Set<string>([
  'pull_request',
  'push',
  'create',
  'delete',
  'workflow_dispatch',
  'workflow_run'
] as const satisfies ReadonlyArray<WorkflowEvent['eventName']>)

/** What a push's `ref` starts with: `refs/heads/feature-branch-1`. */
const PUSHED_REF_PREFIX = /^refs\/(?:heads|tags)\//

/**
 * The branch or tag the run is about, read from the payload wherever it names
 * one. `GITHUB_REF_NAME` names the branch the run is on: for a `delete`, a
 * branch-deleting `push` and a `workflow_run` that is the default branch,
 * whose deployments the delete action would remove, and for a pull request
 * its merge ref. `GITHUB_HEAD_REF` is the payload's head, copied, and absent
 * on a local run.
 *
 * @see https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows
 */
const getGitHubContextBranchName = (
  event: WorkflowEvent
): string | null | undefined => {
  switch (event.eventName) {
    case 'workflow_run': {
      return event.payload.workflow_run.head_branch
    }
    case 'pull_request': {
      return event.payload.pull_request.head.ref
    }
    case 'delete': {
      return event.payload.ref
    }
    case 'push': {
      return event.payload.ref
        ? event.payload.ref.replace(PUSHED_REF_PREFIX, '')
        : process.env.GITHUB_REF_NAME
    }
    default: {
      return process.env.GITHUB_REF_NAME
    }
  }
}

const getGitHubContextBranch = (event: WorkflowEvent): string =>
  getGitHubContextBranchName(event) || raise('context: no branch')

/** A pushed or dispatched `refs/tags/` ref, or a created or deleted tag. */
const getGitHubContextTag = (event: WorkflowEvent): boolean => {
  switch (event.eventName) {
    case 'create':
    case 'delete': {
      return event.payload.ref_type === 'tag'
    }
    case 'push':
    case 'workflow_dispatch': {
      return event.payload.ref?.startsWith('refs/tags/') ?? false
    }
    default: {
      return false
    }
  }
}

/** A full commit SHA, as `GITHUB_SHA` and a payload's `head_sha` always are. */
const COMMIT_SHA = /^[0-9a-f]{40}$/

const getGitHubContextSha = (event: WorkflowEvent): string => {
  const sha =
    event.eventName === 'workflow_run'
      ? event.payload.workflow_run.head_sha
      : process.env.GITHUB_SHA
  return COMMIT_SHA.test(sha)
    ? sha
    : raise(`context: '${sha}' is not a commit sha`)
}

/**
 * The ref a GitHub Deployment is created on: the payload's, fully formed on a
 * `push` and a `workflow_dispatch`, or else `branch`, so deployments and
 * comments get a consistent source branch/commit pair.
 */
const getGitHubContextRef = (event: WorkflowEvent, branch: string): string => {
  if (
    event.eventName === 'workflow_run' ||
    event.eventName === 'pull_request'
  ) {
    return branch
  }
  return event.payload.ref || raise('context: no ref')
}

/** The failure for an event an action can't run on; the README quotes it. */
export const unsupportedEventMessage = (eventName: string): string =>
  `GitHub Action event name '${eventName}' not supported.`

const getGitHubContextEvent = (): WorkflowEvent => {
  const event = getWorkflowEvent()
  return CONTEXT_EVENT_NAMES.has(event.eventName)
    ? event
    : raise(unsupportedEventMessage(event.eventName))
}

const getGitHubContext = (): GitHubContextShape => {
  const event = getGitHubContextEvent()

  // Set on every runner; the fallback is for running the built action locally.
  const graphqlEndpoint =
    process.env.GITHUB_GRAPHQL_URL || 'https://api.github.com/graphql'
  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com'

  const repo = getGitHubContextRepo(event)
  const branch = getGitHubContextBranch(event)
  const context = {
    event,
    repo,
    branch,
    tag: getGitHubContextTag(event),
    sha: getGitHubContextSha(event),
    graphqlEndpoint,
    apiUrl,
    ref: getGitHubContextRef(event, branch)
  }
  // Each field was checked where it was read; this pairs those checks.
  assert.match(context.sha, COMMIT_SHA)
  assert.ok(URL.canParse(context.apiUrl))
  assert.ok(URL.canParse(context.graphqlEndpoint))

  if (isDebug()) {
    const debugContext = {
      ...context,
      event: 'will debug itself as output is large'
    }

    debug(`context: ${JSON.stringify(debugContext)}`)
  }

  return context
}

// oxlint-disable-next-line unicorn/throw-new-error
class GitHubContextError extends Schema.TaggedError<
  GitHubContextError,
  {readonly brand: unique symbol}
>()('GitHubContextError', {
  message: Schema.String,
  cause: Schema.Defect()
}) {
  static readonly from = (cause: unknown): GitHubContextError =>
    new GitHubContextError({message: errorMessage(cause), cause})
}

/**
 * The workflow run: its event payload, repository, branch and commit, read
 * from the runner's `GITHUB_*` environment variables once per run.
 */
export class GitHubContext extends Context.Service<
  GitHubContext,
  GitHubContextShape
>()('github-actions-cloudflare-pages/common/github/context/GitHubContext') {
  static readonly layer = Layer.effect(
    GitHubContext,
    Effect.try({
      try: () => GitHubContext.of(getGitHubContext()),
      catch: GitHubContextError.from
    })
  )
}
