import assert from 'node:assert/strict'

import * as Effect from 'effect/Effect'

import {GetDeployTargetDocument} from '@/gql/graphql.js'

import type {PullRequestLookup} from './comment.js'
import type {Environment} from './environment.js'

import {GitHubApi} from './api/client.js'
import {
  isPullRequestError,
  pullRequestFromResponse,
  pullRequestLookup
} from './comment.js'
import {GitHubContext} from './context.js'
import {environmentFromResponse} from './environment.js'

/** The variables that ask for the pull request `lookup` needs, if any. */
const getDeployTargetVariables = (lookup: PullRequestLookup) => {
  switch (lookup.by) {
    case 'number': {
      return {byNumber: true, number: lookup.number, byBranch: false}
    }
    case 'branch': {
      return {byNumber: false, byBranch: true, headRefName: lookup.headRefName}
    }
    case 'known': {
      return {byNumber: false, byBranch: false}
    }
    default: {
      return assert.fail(
        `unknown pull request lookup ${JSON.stringify(lookup)}`
      )
    }
  }
}

/** Where a deploy is recorded on GitHub, and the pull request it comments on. */
export type DeployTarget = {
  environment: Environment
  /** `undefined` when the event has no pull request to comment on. */
  pullRequestId: string | undefined
}

/**
 * Looks up, in one request, the GitHub Environment `environmentName` with the
 * ref to create the deployment on, and the pull request to comment on. Each
 * half reads only its own errors, by path, and fails as its own lookup did.
 */
export const getDeployTarget = Effect.fn('getDeployTarget')(function* (
  environmentName: string,
  pullRequestNumber: number | undefined
) {
  assert.ok(environmentName.length > 0)
  const lookup = yield* pullRequestLookup(pullRequestNumber)
  const {repo, ref} = yield* GitHubContext
  const github = yield* GitHubApi

  const {data, errors = []} = yield* github.request({
    query: GetDeployTargetDocument,
    variables: {
      owner: repo.owner,
      repo: repo.repo,
      environmentName,
      qualifiedName: ref,
      ...getDeployTargetVariables(lookup)
    },
    options: {errorThrows: false}
  })

  const environment = yield* environmentFromResponse(
    environmentName,
    data?.repository,
    errors.filter(error => !isPullRequestError(error))
  )
  const pullRequestId = yield* pullRequestFromResponse(
    lookup,
    data?.repository,
    errors.filter(error => isPullRequestError(error))
  )
  assert.ok(pullRequestId === undefined || pullRequestId.length > 0)
  return {environment, pullRequestId} satisfies DeployTarget
})
