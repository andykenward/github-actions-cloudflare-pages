import {debug, isDebug} from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {describe, expect, onTestFinished, vi} from 'vitest'

import {GitHubContext} from '@/common/github/context.js'
import {stubTestEnvVars} from '@/tests/helpers/env.js'

vi.mock(import('@actions/core'))

/** Builds the layer when run, so env stubbed beforehand is picked up. */
const context = Effect.gen(function* () {
  return yield* GitHubContext
}).pipe(Effect.provide(GitHubContext.layer))

describe(GitHubContext, () => {
  it.effect('returns context for `pull_request`', () =>
    Effect.gen(function* () {
      expect.assertions(7)

      const {repo, event, branch, sha, graphqlEndpoint, apiUrl, ref} =
        yield* context

      /** Repo */
      expect(repo).toMatchInlineSnapshot(`
        {
          "node_id": "MDEwOlJlcG9zaXRvcnkxODY4NTMwMDI=",
          "owner": "andykenward",
          "repo": "github-actions-cloudflare-pages",
        }
      `)

      /** Event */
      expect(event.eventName).toBe('pull_request')

      // The pull request's `head.ref` in the payload fixture.
      expect(branch).toBe(`changes`)
      expect(sha).toBe(`ffac537e6cbbf934b08745a378932722df287a53`)
      expect(graphqlEndpoint).toBe(`https://api.github.com/graphql`)
      expect(apiUrl).toBe(`https://api.github.com`)
      expect(ref).toBe(`changes`)
    })
  )

  it.effect('returns context for `workflow_dispatch`', () =>
    Effect.gen(function* () {
      expect.assertions(7)

      stubTestEnvVars('workflow_dispatch')

      vi.stubEnv('GITHUB_HEAD_REF', '')

      const {repo, event, branch, sha, graphqlEndpoint, apiUrl, ref} =
        yield* context

      expect(repo).toStrictEqual({
        node_id: 'MDEwOlJlcG9zaXRvcnkxNzI3MzA1MQ==',
        owner: 'andykenward',
        repo: 'github-actions-cloudflare-pages'
      })

      expect(event.eventName).toBe('workflow_dispatch')

      expect(branch).toBe(`mock-github-ref-name`)
      expect(sha).toBe(`ffac537e6cbbf934b08745a378932722df287a53`)
      expect(graphqlEndpoint).toBe(`https://api.github.com/graphql`)
      expect(apiUrl).toBe(`https://api.github.com`)
      expect(ref).toBe(`refs/heads/master`)
    })
  )

  it.effect('fails when GITHUB_REPOSITORY has no owner', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      vi.stubEnv('GITHUB_REPOSITORY', '/repo')

      const error = yield* Effect.flip(context)

      expect(error.message).toBe(
        "context.repo: requires a GITHUB_REPOSITORY environment variable like 'owner/repo'"
      )
    })
  )

  it.effect('fails when GITHUB_REPOSITORY has no slash', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      vi.stubEnv('GITHUB_REPOSITORY', 'noslash')

      const error = yield* Effect.flip(context)

      expect(error.message).toBe(
        "context.repo: requires a GITHUB_REPOSITORY environment variable like 'owner/repo'"
      )
    })
  )

  it.effect('fails when GITHUB_SHA is not a commit sha', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      // A local run with a placeholder: the deployment would record it.
      vi.stubEnv('GITHUB_SHA', 'mock-github-sha')

      const error = yield* Effect.flip(context)

      expect(error.message).toBe(
        "context: 'mock-github-sha' is not a commit sha"
      )
    })
  )

  it.effect('fails when GITHUB_REPOSITORY has more than one slash', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      // Previously read as owner `a`, repo `b`, silently dropping `c`.
      vi.stubEnv('GITHUB_REPOSITORY', 'a/b/c')

      const error = yield* Effect.flip(context)

      expect(error.message).toBe(
        "context.repo: requires a GITHUB_REPOSITORY environment variable like 'owner/repo'"
      )
    })
  )

  it.effect('falls back to api.github.com without the API URL variables', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      // Running the built action locally; every runner sets them.
      vi.stubEnv('GITHUB_GRAPHQL_URL', '')
      vi.stubEnv('GITHUB_API_URL', '')

      const {graphqlEndpoint, apiUrl} = yield* context

      expect(graphqlEndpoint).toBe('https://api.github.com/graphql')
      expect(apiUrl).toBe('https://api.github.com')
    })
  )

  it.effect('fails when no branch can be found', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      // The delete action lists deployments by branch; without one GitHub
      // would list the whole repository's.
      stubTestEnvVars('workflow_dispatch')
      vi.stubEnv('GITHUB_REF_NAME', '')

      const error = yield* Effect.flip(context)

      expect(error.message).toBe('context: no branch')
    })
  )

  it.effect('fails when no ref can be found', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      // `workflow_dispatch` on a runner sets `GITHUB_HEAD_REF` only for pull
      // request heads; this payload has no `ref` either.
      stubTestEnvVars('workflow_dispatch')
      vi.stubEnv('GITHUB_HEAD_REF', '')
      vi.stubEnv(
        'GITHUB_EVENT_PATH',
        '__fixtures__/payloads/workflow_dispatch.without-ref.payload.json'
      )

      const error = yield* Effect.flip(context)

      expect(error.message).toBe('context: no ref')
    })
  )

  it.effect('takes the branch of a `delete` from its payload', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      // The run is on the default branch, which `GITHUB_REF_NAME` names; the
      // deleted branch is only in the payload.
      vi.stubEnv('GITHUB_EVENT_NAME', 'delete')
      vi.stubEnv('GITHUB_HEAD_REF', '')
      vi.stubEnv(
        'GITHUB_EVENT_PATH',
        '__fixtures__/payloads/delete.payload.json'
      )

      const {branch, ref} = yield* context

      expect(branch).toBe('feature/deleted-branch')
      expect(ref).toBe('feature/deleted-branch')
    })
  )

  it.effect(
    'takes the branch of a branch-deleting `push` from its payload',
    () =>
      Effect.gen(function* () {
        expect.assertions(2)

        // GitHub runs it on the default branch, which `GITHUB_REF_NAME` names.
        vi.stubEnv('GITHUB_EVENT_NAME', 'push')
        vi.stubEnv('GITHUB_HEAD_REF', '')
        vi.stubEnv('GITHUB_REF_NAME', 'main')
        vi.stubEnv(
          'GITHUB_EVENT_PATH',
          '__fixtures__/payloads/push.deleted.payload.json'
        )

        const {branch, ref} = yield* context

        expect(branch).toBe('feature/deleted-branch')
        expect(ref).toBe('refs/heads/feature/deleted-branch')
      })
  )

  it.effect('says a tag-deleting `push` is about a tag', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      vi.stubEnv('GITHUB_EVENT_NAME', 'push')
      vi.stubEnv('GITHUB_REF_NAME', 'main')
      vi.stubEnv(
        'GITHUB_EVENT_PATH',
        '__fixtures__/payloads/push.deleted-tag.payload.json'
      )

      const {branch, tag} = yield* context

      expect(branch).toBe('release-1')
      expect(tag).toBe(true)
    })
  )

  it.effect('fails on a `push` whose ref names no branch', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      // An empty branch would list every branch's deployments to delete.
      vi.stubEnv('GITHUB_EVENT_NAME', 'push')
      vi.stubEnv(
        'GITHUB_EVENT_PATH',
        '__fixtures__/payloads/push.no-name.payload.json'
      )

      const error = yield* Effect.flip(context)

      expect(error.message).toBe('context: no branch')
    })
  )

  it.effect('returns context for `workflow_run`', () =>
    Effect.gen(function* () {
      expect.assertions(7)

      stubTestEnvVars('workflow_run')

      const {event, branch, sha, graphqlEndpoint, apiUrl, ref} = yield* context

      expect(event.payload).toBeDefined()
      expect(event.eventName).toBe('workflow_run')

      expect(branch).toBe('master')
      expect(sha).toBe('3484a3fb816e0859fd6e1cea078d76385ff50625')
      expect(graphqlEndpoint).toBe(`https://api.github.com/graphql`)
      expect(apiUrl).toBe(`https://api.github.com`)
      expect(ref).toBe('master')
    })
  )

  it.effect(
    'takes the branch and ref of a `pull_request` from its payload without GITHUB_HEAD_REF',
    () =>
      Effect.gen(function* () {
        expect.assertions(2)

        vi.stubEnv('GITHUB_HEAD_REF', '')

        const {branch, ref} = yield* context

        // A local run has no GITHUB_HEAD_REF; GITHUB_REF_NAME is `7/merge`.
        expect(ref).toBe('changes')
        expect(branch).toBe('changes')
      })
  )

  it.effect(
    'logs the context but not the event with step debug logging on',
    () =>
      Effect.gen(function* () {
        expect.assertions(1)

        vi.mocked(isDebug).mockReturnValue(true)
        onTestFinished(() => {
          vi.mocked(isDebug).mockReturnValue(false)
        })

        const {repo, branch, tag, sha, graphqlEndpoint, apiUrl, ref} =
          yield* context

        expect(debug).toHaveBeenCalledWith(
          `context: ${JSON.stringify({
            event: 'will debug itself as output is large',
            repo,
            branch,
            tag,
            sha,
            graphqlEndpoint,
            apiUrl,
            ref
          })}`
        )
      })
  )
})
