import {info, setSecret, summary, warning} from '@actions/core'
import {it} from '@effect/vitest'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import {TestClock} from 'effect/testing'
import {describe, expect, vi} from 'vitest'

import type {GitHubDeployment} from '@/common/github/deployment/get.js'

import {batchDelete} from '@/common/batch-delete.js'
import {
  DeleteWholePreviews,
  DeletingDeploymentIds
} from '@/common/cloudflare/workers/delete.js'
import {GitHubApi, GitHubApiError} from '@/common/github/api/client.js'
import {GitHubRestApi} from '@/common/github/api/paginate.js'
import {GitHubContext} from '@/common/github/context.js'
import {DeleteLayer, run} from '@/delete/main.js'
import {DEPLOYMENT, WORKERS_PREVIEW} from '@/fixtures/github-deployment.js'
import {
  INPUT_KEY_CLOUDFLARE_PRODUCT,
  INPUT_KEY_GITHUB_ENVIRONMENT,
  INPUT_KEY_KEEP_LATEST
} from '@/input-keys'
import {stubInputEnv} from '@/tests/helpers/inputs.js'

vi.mock(import('@actions/core'))
vi.mock(import('@/common/batch-delete.js'))

const ROW = {
  deploymentId: DEPLOYMENT.node_id,
  environment: DEPLOYMENT.environment
}

const withId = (node_id: string): GitHubDeployment => ({
  ...DEPLOYMENT,
  node_id
})

/** A deployment whose payload records a Workers preview. */
const withWorkersId = (node_id: string): GitHubDeployment => ({
  ...DEPLOYMENT,
  node_id,
  payload: {
    url: 'https://abc123-worker.example.workers.dev',
    cloudflare: {...WORKERS_PREVIEW, id: `deployment-${node_id}`}
  }
})

const deletedIds = (): Array<string> =>
  vi.mocked(batchDelete).mock.calls.map(([{node_id}]) => node_id)

/**
 * A `GitHubRestApi` that lists `deployments`. Provided inside `DeleteLayer`, so
 * it takes the place of the real client for `run`.
 */
const listing = (deployments: Array<GitHubDeployment>) =>
  Layer.succeed(
    GitHubRestApi,
    GitHubRestApi.of({
      paginate: () => Effect.succeed(deployments)
    })
  )

describe('delete', () => {
  describe('run effect', () => {
    it.effect('succeeds when there are no deployments', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        yield* run

        expect(info).toHaveBeenCalledWith('delete - No deployments to delete')
      }).pipe(Effect.provide(listing([])), Effect.provide(DeleteLayer))
    )

    it.effect('builds CommonInputs once for every service that needs it', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        yield* run

        // One `setSecret` per token: a second build would register them again.
        expect(setSecret).toHaveBeenCalledTimes(2)
      }).pipe(Effect.provide(listing([])), Effect.provide(DeleteLayer))
    )

    it.effect('succeeds when every deployment is deleted', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        vi.mocked(batchDelete).mockReturnValue(
          Effect.succeed({...ROW, success: true})
        )

        yield* run

        expect(batchDelete).toHaveBeenCalledTimes(2)
      }).pipe(
        Effect.provide(listing([withId('DE_1'), withId('DE_2')])),
        Effect.provide(DeleteLayer)
      )
    )

    it.effect('fails after writing the summary when any deployment fails', () =>
      Effect.gen(function* () {
        expect.assertions(3)

        vi.mocked(batchDelete)
          .mockReturnValueOnce(Effect.succeed({...ROW, success: true}))
          .mockReturnValueOnce(
            Effect.succeed({...ROW, success: false, error: 'boom'})
          )

        const error = yield* Effect.flip(run)

        expect(error.message).toBe(
          'delete - 1 of 2 deployments failed to delete; see the job summary for details'
        )
        // Both deletions are still attempted, and the summary still written.
        expect(batchDelete).toHaveBeenCalledTimes(2)
        expect(summary.write).toHaveBeenCalledTimes(1)
      }).pipe(
        Effect.provide(listing([withId('DE_1'), withId('DE_2')])),
        Effect.provide(DeleteLayer)
      )
    )

    it.effect("shows a successful row's warning in the Error column", () =>
      Effect.gen(function* () {
        expect.assertions(1)

        vi.mocked(batchDelete).mockReturnValue(
          Effect.succeed({...ROW, success: true, warning: 'comment kept'})
        )

        yield* run

        expect(vi.mocked(summary.addTable).mock.calls[0]?.[0][1]?.at(-1)).toBe(
          'comment kept'
        )
      }).pipe(
        Effect.provide(listing([DEPLOYMENT])),
        Effect.provide(DeleteLayer)
      )
    )

    it.effect(
      'sends GitHub requests one at a time, a second apart, even after a failure',
      () => {
        const starts: Array<number> = []
        let inFlight = 0
        let inFlightMax = 0
        // Fails the first request, as a secondary rate limit's 403 does.
        const github = Layer.succeed(
          GitHubApi,
          GitHubApi.of({
            request: () =>
              Effect.gen(function* () {
                starts.push(yield* Clock.currentTimeMillis)
                inFlight++
                inFlightMax = Math.max(inFlightMax, inFlight)
                yield* Effect.yieldNow
                inFlight--
                return starts.length === 1
                  ? yield* GitHubApiError.from(new Error('403 Forbidden'))
                  : ({data: {}} as never)
              })
          })
        )

        return Effect.gen(function* () {
          expect.assertions(2)

          vi.mocked(batchDelete).mockImplementation(() =>
            Effect.gen(function* () {
              const api = yield* GitHubApi
              yield* Effect.result(api.request({query: 'mutation'}))
              return {...ROW, success: true}
            })
          )

          const running = yield* Effect.forkChild(run)
          yield* TestClock.adjust(Duration.seconds(3))
          yield* Fiber.join(running)

          expect(starts).toStrictEqual([0, 1000, 2000])
          expect(inFlightMax).toBe(1)
        }).pipe(
          Effect.provide(
            listing([withId('DE_1'), withId('DE_2'), withId('DE_3')])
          ),
          Effect.provide(github),
          Effect.provide(DeleteLayer)
        )
      }
    )

    it.effect(
      'gives up on a GitHub request after 30 s, and stops at a rate limit',
      () => {
        let requestCount = 0
        // Never answers the first request, and rate limits the second.
        const github = Layer.succeed(
          GitHubApi,
          GitHubApi.of({
            request: () =>
              Effect.suspend(() => {
                requestCount++
                return requestCount === 1
                  ? Effect.never
                  : Effect.succeed({errors: [{type: 'RATE_LIMITED'}]})
              })
          })
        )
        const errors: Array<string> = []

        return Effect.gen(function* () {
          expect.assertions(2)

          vi.mocked(batchDelete).mockImplementation(() =>
            Effect.gen(function* () {
              const api = yield* GitHubApi
              yield* api.request({query: 'mutation'})
              return {...ROW, success: true}
            }).pipe(
              Effect.catch(error => {
                errors.push(error.message)
                return Effect.succeed({...ROW, success: false})
              })
            )
          )

          const running = yield* Effect.forkChild(Effect.exit(run))
          yield* TestClock.adjust(Duration.seconds(31))
          yield* Fiber.join(running)

          expect(requestCount).toBe(2)
          expect(errors).toStrictEqual([
            'GitHub did not reply within 30s; re-run to delete what is left',
            'Not tried on GitHub, which was rate limiting or not replying; wait a few minutes, then re-run to delete it'
          ])
        }).pipe(
          Effect.provide(
            listing([withId('DE_1'), withId('DE_2'), withId('DE_3')])
          ),
          Effect.provide(github),
          Effect.provide(DeleteLayer)
        )
      }
    )

    it.effect('escapes the values it writes to the summary table', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        vi.mocked(batchDelete).mockReturnValue(
          Effect.succeed({
            deploymentId: 'id',
            environment: '<b>env</b>',
            environmentUrl: `https://example.com/'><script>`,
            commentId: '<i>',
            success: false,
            error: '<img src=x onerror=alert(1)>'
          })
        )

        yield* Effect.flip(run)

        expect(vi.mocked(summary.addTable).mock.calls[0]?.[0][1]).toStrictEqual(
          [
            'id',
            '❌',
            '&lt;b&gt;env&lt;/b&gt;',
            `<a href='https://example.com/&#39;&gt;&lt;script&gt;'><code>https://example.com/&#39;&gt;&lt;script&gt;</code></a>`,
            '&lt;i&gt;',
            '&lt;img src=x onerror=alert(1)&gt;'
          ]
        )
      }).pipe(
        Effect.provide(listing([DEPLOYMENT])),
        Effect.provide(DeleteLayer)
      )
    )

    it.effect('keeps the newest keep-latest deployments', () => {
      stubInputEnv(INPUT_KEY_KEEP_LATEST, '1')

      return Effect.gen(function* () {
        expect.assertions(2)

        vi.mocked(batchDelete).mockReturnValue(
          Effect.succeed({...ROW, success: true})
        )

        yield* run

        expect(info).toHaveBeenCalledWith(
          'delete - Keeping latest 1 deployments of each Cloudflare product in each GitHub Environment'
        )
        // Listed newest first, so the first is kept.
        expect(
          vi.mocked(batchDelete).mock.calls.map(([{node_id}]) => node_id)
        ).toStrictEqual(['DE_2', 'DE_3'])
      }).pipe(
        Effect.provide(
          listing([withId('DE_1'), withId('DE_2'), withId('DE_3')])
        ),
        Effect.provide(DeleteLayer)
      )
    })

    it.effect('keeps the newest keep-latest of each product apart', () => {
      stubInputEnv(INPUT_KEY_KEEP_LATEST, '1')

      return Effect.gen(function* () {
        expect.assertions(1)

        vi.mocked(batchDelete).mockReturnValue(
          Effect.succeed({...ROW, success: true})
        )

        yield* run

        // Every Pages deployment is older than every Workers one, yet the
        // newest of each is kept.
        expect(deletedIds()).toStrictEqual(['WO_2', 'PA_2'])
      }).pipe(
        Effect.provide(
          listing([
            withWorkersId('WO_1'),
            withWorkersId('WO_2'),
            withId('PA_1'),
            withId('PA_2')
          ])
        ),
        Effect.provide(DeleteLayer)
      )
    })

    it.effect.each([
      {product: 'pages', expected: ['PA_1', 'PA_2']},
      {product: 'workers', expected: ['WO_1', 'WO_2']}
    ])(
      'deletes only $product deployments with cloudflare-product',
      ({product, expected}) => {
        stubInputEnv(INPUT_KEY_CLOUDFLARE_PRODUCT, product)

        return Effect.gen(function* () {
          expect.assertions(1)

          vi.mocked(batchDelete).mockReturnValue(
            Effect.succeed({...ROW, success: true})
          )

          yield* run

          expect(deletedIds()).toStrictEqual(expected)
        }).pipe(
          Effect.provide(
            listing([
              withWorkersId('WO_1'),
              withId('PA_1'),
              withWorkersId('WO_2'),
              withId('PA_2')
            ])
          ),
          Effect.provide(DeleteLayer)
        )
      }
    )

    it.effect(
      'tells every deletion which Workers deployments the run deletes',
      () =>
        Effect.gen(function* () {
          expect.assertions(1)

          const seen: Array<ReadonlySet<string>> = []
          vi.mocked(batchDelete).mockReturnValue(
            Effect.gen(function* () {
              seen.push(yield* DeletingDeploymentIds)
              return {...ROW, success: true}
            })
          )

          yield* run

          // A Preview is only deleted whole when all its deployments are here.
          expect(seen.map(ids => [...ids])).toStrictEqual(
            Array.from({length: 3}, () => [
              'deployment-WO_1',
              'deployment-WO_2'
            ])
          )
        }).pipe(
          Effect.provide(
            listing([
              withWorkersId('WO_1'),
              withId('PA_1'),
              withWorkersId('WO_2')
            ])
          ),
          Effect.provide(DeleteLayer)
        )
    )

    it.effect.each([
      {keepLatest: '0', environment: '', expected: [true, true]},
      {keepLatest: '0', environment: 'preview', expected: [false, false]},
      {keepLatest: '1', environment: '', expected: [false]}
    ])(
      'tells every deletion whether Previews go whole, at keep-latest $keepLatest and github-environment "$environment"',
      ({keepLatest, environment, expected}) => {
        stubInputEnv(INPUT_KEY_KEEP_LATEST, keepLatest)
        stubInputEnv(INPUT_KEY_GITHUB_ENVIRONMENT, environment)
        return Effect.gen(function* () {
          expect.assertions(1)

          const seen: Array<boolean> = []
          vi.mocked(batchDelete).mockReturnValue(
            Effect.gen(function* () {
              seen.push(yield* DeleteWholePreviews)
              return {...ROW, success: true}
            })
          )

          yield* run

          expect(seen).toStrictEqual(expected)
        }).pipe(
          Effect.provide(
            listing([withWorkersId('WO_1'), withWorkersId('WO_2')])
          ),
          Effect.provide(DeleteLayer)
        )
      }
    )

    it.effect('deletes at most 200 of the oldest, and says so', () =>
      Effect.gen(function* () {
        expect.assertions(3)

        vi.mocked(batchDelete).mockReturnValue(
          Effect.succeed({...ROW, success: true})
        )

        yield* run

        expect(warning).toHaveBeenCalledWith(
          'delete - Deleting the oldest 200 of 201 deployments; re-run to delete the rest'
        )
        const deleted = vi
          .mocked(batchDelete)
          .mock.calls.map(([{node_id}]) => node_id)
        expect(deleted).toHaveLength(200)
        // Listed newest first: the newest, DE_0, is the one left over.
        expect(deleted).not.toContain('DE_0')
      }).pipe(
        Effect.provide(
          listing(
            Array.from({length: 201}, (_unused, index) => withId(`DE_${index}`))
          )
        ),
        Effect.provide(DeleteLayer)
      )
    )

    it.effect(
      "skips another tool's deployments, without counting them toward keep-latest",
      () => {
        stubInputEnv(INPUT_KEY_KEEP_LATEST, '1')

        return Effect.gen(function* () {
          expect.assertions(2)

          vi.mocked(batchDelete).mockReturnValue(
            Effect.succeed({...ROW, success: true})
          )

          yield* run

          // GitHub Pages' deployment is newest, yet PA_2 is still kept.
          expect(deletedIds()).toStrictEqual(['PA_1'])
          expect(info).toHaveBeenCalledWith(
            "delete - Skipping 1 deployments the deploy actions didn't make"
          )
        }).pipe(
          Effect.provide(
            listing([
              {...DEPLOYMENT, node_id: 'GH_PAGES', payload: {}},
              withId('PA_2'),
              withId('PA_1')
            ])
          ),
          Effect.provide(DeleteLayer)
        )
      }
    )

    it.effect(
      "skips a malformed payload of the action's shape, with a warning naming it",
      () => {
        stubInputEnv(INPUT_KEY_KEEP_LATEST, '0')

        return Effect.gen(function* () {
          expect.assertions(3)

          vi.mocked(batchDelete).mockReturnValue(
            Effect.succeed({...ROW, success: true})
          )

          yield* run

          expect(deletedIds()).toStrictEqual(['PA_1'])
          expect(warning).toHaveBeenCalledWith(
            "delete - Skipping 1 deployments whose payload looks like the deploy actions' but isn't valid: BAD_1"
          )
          expect(info).not.toHaveBeenCalledWith(
            expect.stringContaining("the deploy actions didn't make")
          )
        }).pipe(
          Effect.provide(
            listing([
              {...DEPLOYMENT, node_id: 'BAD_1', payload: {cloudflare: {}}},
              withId('PA_1')
            ])
          ),
          Effect.provide(DeleteLayer)
        )
      }
    )

    it.effect(
      'keeps the newest keep-latest of each GitHub Environment apart',
      () => {
        stubInputEnv(INPUT_KEY_KEEP_LATEST, '1')

        return Effect.gen(function* () {
          expect.assertions(1)

          vi.mocked(batchDelete).mockReturnValue(
            Effect.succeed({...ROW, success: true})
          )

          yield* run

          // A preview recorded on main never pushes out the live production one.
          expect(deletedIds()).toStrictEqual(['PROD_1'])
        }).pipe(
          Effect.provide(
            listing([
              {...withId('PREVIEW_1'), environment: 'preview'},
              {...withId('PROD_2'), environment: 'production'},
              {...withId('PROD_1'), environment: 'production'}
            ])
          ),
          Effect.provide(DeleteLayer)
        )
      }
    )

    it.effect(
      'counts GitHub Environment names that differ only in case as one',
      () => {
        stubInputEnv(INPUT_KEY_KEEP_LATEST, '1')

        return Effect.gen(function* () {
          expect.assertions(1)

          vi.mocked(batchDelete).mockReturnValue(
            Effect.succeed({...ROW, success: true})
          )

          yield* run

          // GitHub Environment names are case-insensitive.
          expect(deletedIds()).toStrictEqual(['PROD_1'])
        }).pipe(
          Effect.provide(
            listing([
              {...withId('PROD_2'), environment: 'Production'},
              {...withId('PROD_1'), environment: 'production'}
            ])
          ),
          Effect.provide(DeleteLayer)
        )
      }
    )

    it.effect('deletes a deployment listed twice once', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        vi.mocked(batchDelete).mockReturnValue(
          Effect.succeed({...ROW, success: true})
        )

        yield* run

        // A deploy landing between two pages repeats the last of the first.
        expect(deletedIds()).toStrictEqual(['DE_2', 'DE_1'])
      }).pipe(
        Effect.provide(
          listing([withId('DE_2'), withId('DE_2'), withId('DE_1')])
        ),
        Effect.provide(DeleteLayer)
      )
    )

    it.effect(
      'deletes nothing when keep-latest covers every deployment',
      () => {
        stubInputEnv(INPUT_KEY_KEEP_LATEST, '2')

        return Effect.gen(function* () {
          expect.assertions(2)

          yield* run

          expect(batchDelete).not.toHaveBeenCalled()
          expect(summary.addTable).toHaveBeenCalledWith([
            ['No deployments to delete']
          ])
        }).pipe(
          Effect.provide(listing([withId('DE_1'), withId('DE_2')])),
          Effect.provide(DeleteLayer)
        )
      }
    )

    it.effect('fails when the job summary cannot be written', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        vi.mocked(summary.write).mockRejectedValueOnce(
          new Error('EACCES: permission denied')
        )

        const error = yield* Effect.flip(run)

        expect(error.message).toBe(
          'delete - Error deleting deployments: EACCES: permission denied'
        )
      }).pipe(Effect.provide(listing([])), Effect.provide(DeleteLayer))
    )

    it.effect("deletes nothing for a fork's commit, warning why", () => {
      const fork = Layer.effect(
        GitHubContext,
        GitHubContext.pipe(
          Effect.map(context =>
            GitHubContext.of({
              ...context,
              branch: 'main',
              event: {
                eventName: 'workflow_run',
                payload: {
                  repository: {id: 1, node_id: 'R_own'},
                  workflow_run: {
                    event: 'pull_request',
                    head_branch: 'main',
                    head_sha: 'b'.repeat(40),
                    head_repository: {id: 2},
                    pull_requests: []
                  }
                }
              }
            })
          )
        )
      )

      return Effect.gen(function* () {
        expect.assertions(2)

        yield* run

        expect(batchDelete).not.toHaveBeenCalled()
        expect(warning).toHaveBeenCalledWith(
          "delete - the run's commit is in a fork, whose branch 'main' is not this repository's, so no deployments are deleted"
        )
      }).pipe(
        Effect.provide(fork),
        Effect.provide(listing([DEPLOYMENT])),
        Effect.provide(DeleteLayer)
      )
    })

    it.effect('does not link a non-http environment url', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        vi.mocked(batchDelete).mockReturnValue(
          Effect.succeed({
            ...ROW,
            environmentUrl: 'javascript:alert(1)',
            success: true
          })
        )

        yield* run

        expect(vi.mocked(summary.addTable).mock.calls[0]?.[0][1]?.[3]).toBe(
          '<code>javascript:alert(1)</code>'
        )
      }).pipe(
        Effect.provide(listing([DEPLOYMENT])),
        Effect.provide(DeleteLayer)
      )
    )
  })
})
