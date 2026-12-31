/**
 * This oracle owns what the delete action does once GitHub says it is rate
 * limited: `run` and `runPacedGitHubApi` in `src/delete/main.ts`, checked on
 * the requests it sends, its job summary and its step result.
 *
 * ```ts
 * run({}) // 12 due, the 3rd GitHub deletion rate limited → 3 GitHub deletions, no more on Cloudflare, 10 ❌ rows, the step fails
 * run({}) // again, once the limit is over → deletes the 10
 * ```
 *
 * Why not carry on, as after any other refusal? GitHub counts the requests
 * sent while limited against the client, and each deployment deleted on
 * Cloudflare in the meantime is one more that GitHub still lists.
 *
 * The law, checked on the first run of a history and on where its re-runs
 * end. The limit is the first reply that says so: an HTTP 403 or 429 whose
 * message names a rate limit, or a GraphQL error that does. After it, the run
 * sends GitHub nothing and starts no deletion on Cloudflare. Up to four other
 * deletions may be past Cloudflare by then, waiting their turn on GitHub: they
 * are not sent either, and a re-run finishes them, since a deployment already
 * gone from Cloudflare counts as deleted there. Every deployment due and not
 * deleted is a ❌ row, and the step fails with their count (Decision by Andy
 * Kenward, GitHub andykenward, 2026-12-31).
 *
 * How the oracle knows. The order in which deletions reach GitHub is not
 * promised, so the model gives what is due, which deletion is limited, and
 * what the re-runs must leave, and the check derives the rows from the
 * deletions sent. `selection-model.ts` has the listing's model, histories and
 * stand-ins.
 */

import {differs, oracleProperty, pass} from '@tanstack/oracles'
import fc from 'fast-check'
import {vi} from 'vitest'

import type {History, RateLimit, summaryRows} from './selection-model.js'

import {
  arbitrary,
  corruptValue,
  model,
  pagesProduction,
  RATE_LIMITS,
  RERUN_COUNT_MAX,
  runOnce,
  sorted,
  summaryRows as readSummaryRows,
  value,
  worldAtStart
} from './selection-model.js'

// The log is read from these, not from stdout: the test runner reads stdout
// too, and a run must not take it away.
vi.mock(import('@actions/core'), async importOriginal => {
  const original = await importOriginal()
  return {...original, info: vi.fn(), warning: vi.fn(), error: vi.fn()}
})

type Limited = {
  listing: History
  /** Which of the deletions due is limited, modulo their number. */
  position: number
  limit: RateLimit
}

type LimitedExpected = {
  /** The deployments due in the first run, sorted. */
  due: Array<string>
  /** The one GitHub answers with a rate limit, if any is due. */
  limitedId: string | undefined
  remaining: Array<string>
}

const LAW_LIMIT = 'a rate limit stops the run'

/** No other refusal: the limit is the only thing that goes wrong. */
const unrefused = ({listing}: Limited): History => ({...listing, refusals: []})

const limitedModel = (limited: Limited): LimitedExpected => {
  const {runs, remaining} = model(unrefused(limited))
  const due = runs[0]!.githubDeleted
  return {due, limitedId: due[limited.position % due.length], remaining}
}

const driver = async (
  limited: Limited,
  observe: (checkpoint: string, value: unknown) => void
) => {
  const history = unrefused(limited)
  const {limitedId} = limitedModel(limited)
  const world = worldAtStart(
    history,
    new Map(limitedId === undefined ? [] : [[limitedId, limited.limit]])
  )
  const first = await runOnce(history, world)
  observe('github order', first.github)
  observe('cloudflare after the limit', first.cloudflareAfterLimit)
  observe('step', first.step)
  observe('summary rows', readSummaryRows(first.summary))
  world.shifted = false
  world.refused = new Map()
  // One more than without a limit: the first run may delete nothing.
  for (let rerun = 0; rerun <= RERUN_COUNT_MAX; rerun++) {
    const {github} = await runOnce(history, world)
    if (github.length === 0) {
      break
    }
  }
  observe(
    'remaining after re-runs',
    sorted(
      world.states.after
        .filter(({id}) => !world.githubDeleted.has(id))
        .map(({id}) => id)
    )
  )
}

const stateOf = (limit: RateLimit) => `${limit}, a deletion never started`

const stepOf = (failedCount: number, dueCount: number) =>
  failedCount === 0
    ? 'passed'
    : `delete - ${failedCount} of ${dueCount} deployments failed to delete; see the job summary for details`

const pagesDue =
  (limit: RateLimit, position: number) =>
  (base: Limited): Limited => ({
    limit,
    position,
    listing: {
      ...base.listing,
      recent: [],
      older: {count: 12, pattern: [pagesProduction]},
      landsBeforePage2: [],
      keepLatest: 0,
      cap: 200,
      product: 'both',
      environmentInput: 'none'
    }
  })

oracleProperty({
  id: 'delete-selection/rate-limit',
  law: {
    statement:
      'For every listing and every deletion due, when GitHub answers that deletion with a rate limit (an HTTP 403 or 429 whose message says so, or a GraphQL error that does), the run sends GitHub no other deletion and starts none on Cloudflare; every deployment due and not deleted has a ❌ row, which for one GitHub was not asked to delete says to re-run; the step fails with their count; and re-runs end where they would have without the limit.',
    authority:
      'GitHub Docs, Rate limits for the GraphQL API, on a secondary rate limit: wait before the next request. Decision by Andy Kenward (GitHub andykenward), 2026-12-31: after a rate limit, stop everything; up to four deployments may already be gone from Cloudflare, and a re-run finishes them.',
    limits:
      'One deletion is limited, in the first run only, and nothing else is refused. A limit on the listing request fails the step before any deletion, and Cloudflare has its own limits: neither is generated. A Workers Preview deletion under way when the limit comes may still finish on Cloudflare.'
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runFailure',
    'src/delete/main.ts#runDelete',
    'src/delete/main.ts#runPacedGitHubApi',
    'src/delete/main.ts#request',
    'src/delete/main.ts#noteLimit',
    'src/delete/main.ts#orElse',
    'src/delete/main.ts#GITHUB_REPLY_TIMEOUT'
  ],
  histories: {
    arbitrary: fc.record({
      listing: arbitrary,
      position: fc.nat({max: 199}),
      limit: fc.constantFrom(...RATE_LIMITS)
    }),
    runs: 30,
    fixedSeeds: [20_261_231],
    bases: 2,
    states: RATE_LIMITS.map(limit => stateOf(limit)),
    constructed: RATE_LIMITS.flatMap(limit => [
      {
        name: `the first of 12, ${limit}`,
        enters: [stateOf(limit)],
        build: pagesDue(limit, 0)
      },
      {
        name: `the third of 12, ${limit}`,
        enters: [stateOf(limit)],
        // The ids sort as O0, O1, O10, O11, O2.
        build: pagesDue(limit, 4)
      }
    ])
  },
  model: limitedModel,
  reached: ({limit}, trace, {due}) => {
    const sent = value(trace, 'github order') as Array<string>
    // Beyond the four that may be waiting for their turn on GitHub.
    return due.length > sent.length + 4 ? [stateOf(limit)] : []
  },
  driver,
  timeout: 300_000,
  check: (_limited, trace, {due, limitedId, remaining}) => {
    const sent = value(trace, 'github order') as Array<string>
    const {rows, reasons} = value(trace, 'summary rows') as ReturnType<
      typeof summaryRows
    >
    const deleted = new Set(sent.filter(id => id !== limitedId))
    const left = due.filter(id => !deleted.has(id))
    const untried = left.filter(id => id !== limitedId)
    return (
      differs('github order', LAW_LIMIT, sent.at(-1), limitedId) ??
      differs(
        'github order',
        LAW_LIMIT,
        sorted(sent),
        due.filter(id => id === limitedId || deleted.has(id)),
        'sent a deletion twice, or one not due'
      ) ??
      differs(
        'cloudflare after the limit',
        LAW_LIMIT,
        value(trace, 'cloudflare after the limit'),
        []
      ) ??
      differs(
        'summary rows',
        LAW_LIMIT,
        sorted(rows.map(([id, success]) => `${id} ${success}`)),
        sorted(due.map(id => `${id} ${deleted.has(id) ? '✅' : '❌'}`))
      ) ??
      differs(
        'summary rows',
        LAW_LIMIT,
        sorted(
          Object.keys(reasons).filter(id =>
            /\brate limit\b.*\bre-run\b/u.test(reasons[id]!)
          )
        ),
        untried,
        'which rows say to re-run'
      ) ??
      differs(
        'step',
        LAW_LIMIT,
        value(trace, 'step'),
        stepOf(left.length, due.length)
      ) ??
      differs(
        'remaining after re-runs',
        LAW_LIMIT,
        value(trace, 'remaining after re-runs'),
        remaining
      ) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'sends one more GitHub deletion after the limit',
      law: LAW_LIMIT,
      history: {constructed: 'the first of 12, limit-403'},
      corrupt: trace =>
        corruptValue(trace, 'github order', (ids: Array<string>) => [
          ...ids,
          'O5'
        ])
    },
    {
      name: 'starts a Cloudflare deletion after the limit',
      law: LAW_LIMIT,
      history: {constructed: 'the third of 12, limit-graphql'},
      corrupt: trace =>
        corruptValue(trace, 'cloudflare after the limit', () => ['cf-O11'])
    },
    {
      name: 'passes the step',
      law: LAW_LIMIT,
      history: {constructed: 'the first of 12, limit-429'},
      corrupt: trace => corruptValue(trace, 'step', () => 'passed')
    }
  ]
})
