/**
 * This oracle owns when the delete action stops a run early: once GitHub says
 * it is rate limited, or stops answering. It owns `run`, `runDelete` and
 * `runPacedGitHubApi` in `src/delete/main.ts`, checked on the requests they
 * send, the job summary and the step result.
 *
 * ```ts
 * run({}) // 12 due, the 3rd GitHub deletion rate limited → 3 GitHub deletions, no more on Cloudflare, 10 ❌ rows, the step fails
 * run({}) // 12 due, GitHub answers nothing → 3 GitHub deletions, 12 ❌ rows, the step fails after 90 s
 * run({}) // 9 due, every third GitHub deletion answered → all 9 sent
 * run({}) // again, once GitHub is back → deletes what is left
 * ```
 *
 * Why not carry on, as after any other refusal? GitHub counts the requests
 * sent while limited against the client. With no reply at all, each deletion
 * waits 30 s, so 20 of them outlast the documented 10-minute job, which is
 * then killed before it writes the summary. Either way, each deployment
 * deleted on Cloudflare in the meantime is one more that GitHub still lists.
 *
 * The laws, checked on the first run of a history and on where its re-runs
 * end. The stop is the first GitHub reply that is a rate limit: an HTTP 429,
 * an HTTP 403 whose message names one, or a GraphQL error whose type or
 * message does. Or it is the third deletion in a row with no reply; any reply
 * in between, a refusal too, starts the count again. After the stop, the run
 * sends GitHub nothing and starts no deletion on Cloudflare. Up to four other
 * deletions may be past Cloudflare by then, waiting their turn on GitHub: they
 * are not sent either, and a re-run finishes them, since a deployment already
 * gone from Cloudflare counts as deleted there. Every deployment due and not
 * deleted is a ❌ row, and the step fails with their count (Decisions by Andy
 * Kenward, GitHub andykenward, 2026-12-31).
 *
 * How the oracle knows. The order in which deletions reach GitHub is not
 * promised, so the model gives what is due, how GitHub answers each, and what
 * the re-runs must leave, and the check finds the stop in the order they were
 * sent. `selection-model.ts` has the listing's model, histories and
 * stand-ins.
 */

import type {Observation} from '@tanstack/oracles'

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

/** How GitHub answers one deletion; `refused` is an HTTP 403 that is no limit. */
type Reply = 'deleted' | 'refused' | 'silent' | RateLimit

/** GitHub answers the deletions due, by sorted id, with `replies`, repeated. */
type Stopping = {listing: History; replies: ReadonlyArray<Reply>}

type Limited = {
  listing: History
  /** Which of the deletions due is limited, modulo their number. */
  position: number
  limit: RateLimit
}

type Expected = {
  /** The deployments due in the first run, sorted. */
  due: Array<string>
  /** GitHub's reply to each, other than `deleted`. */
  refused: Record<string, Reply>
  remaining: Array<string>
}

/** What a run waits for before it takes GitHub to be down. */
const SILENT_IN_A_ROW = 3

/** No refusal of its own: GitHub's replies are the only thing that goes wrong. */
const unrefused = (listing: History): History => ({...listing, refusals: []})

const expectedOf = (
  listing: History,
  replyTo: (index: number, dueCount: number) => Reply
): Expected => {
  const {runs, remaining} = model(unrefused(listing))
  const due = runs[0]!.githubDeleted
  const replies = due.map(
    (id, index) => [id, replyTo(index, due.length)] as const
  )
  return {
    due,
    refused: Object.fromEntries(
      replies.filter(([, reply]) => reply !== 'deleted')
    ),
    remaining
  }
}

const limitedModel = ({listing, position, limit}: Limited) =>
  expectedOf(listing, (index, dueCount) =>
    index === position % dueCount ? limit : 'deleted'
  )

const outageModel = ({listing, replies}: Stopping) =>
  expectedOf(listing, index => replies[index % replies.length]!)

type Observe = (checkpoint: string, value: unknown) => void

const STAND_IN = {refused: 'github-http', silent: 'github-silent'} as const

const drive = async (
  listing: History,
  {refused}: Expected,
  observe: Observe
) => {
  const history = unrefused(listing)
  const world = worldAtStart(
    history,
    new Map(
      Object.entries(refused).map(([id, reply]) => [
        id,
        reply === 'refused' || reply === 'silent'
          ? STAND_IN[reply]
          : (reply as RateLimit)
      ])
    )
  )
  const first = await runOnce(history, world)
  observe('github order', first.github)
  observe('events', first.events)
  observe('step', first.step)
  observe('summary rows', readSummaryRows(first.summary))
  world.shifted = false
  world.refused = new Map()
  // One more than without a stop: the first run may delete nothing.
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

const stepOf = (failedCount: number, dueCount: number) =>
  failedCount === 0
    ? 'passed'
    : `delete - ${failedCount} of ${dueCount} deployments failed to delete; see the job summary for details`

type Trace = ReadonlyArray<Observation>

const sentIn = (trace: Trace) => value(trace, 'github order') as Array<string>

/**
 * How many deletions GitHub is sent, in the order they went: up to the first
 * that is a rate limit or the third in a row with no reply, or all of them.
 */
const sentCountOf = (sent: ReadonlyArray<string>, {due, refused}: Expected) => {
  const stop = sent.findIndex(
    (id, index) =>
      RATE_LIMITS.some(limit => limit === refused[id]) ||
      (index >= SILENT_IN_A_ROW - 1 &&
        sent
          .slice(index - SILENT_IN_A_ROW + 1, index + 1)
          .every(before => refused[before] === 'silent'))
  )
  return stop === -1 ? due.length : stop + 1
}

const checkStop =
  (law: string) => (_history: unknown, trace: Trace, expected: Expected) => {
    const {due, refused, remaining} = expected
    const sent = sentIn(trace)
    const {rows, reasons} = value(trace, 'summary rows') as ReturnType<
      typeof summaryRows
    >
    const events = value(trace, 'events') as Array<string>
    const sentIds = new Set(sent)
    const untried = due.filter(id => !sentIds.has(id))
    const left = due.filter(id => !sentIds.has(id) || refused[id] !== undefined)
    return (
      differs(
        'github order',
        law,
        sent.length,
        sentCountOf(sent, expected),
        'how many deletions GitHub was sent'
      ) ??
      differs(
        'github order',
        law,
        sorted(sent),
        due.filter(id => sentIds.has(id)),
        'sent a deletion twice, or one not due'
      ) ??
      differs(
        'events',
        law,
        // With nothing left to send, no deletion can start after the last.
        events
          .slice(events.indexOf(`github ${sent.at(-1)}`) + 1)
          .filter(event => event.startsWith('cloudflare ')),
        [],
        'started a deletion on Cloudflare after the stop'
      ) ??
      differs(
        'summary rows',
        law,
        sorted(rows.map(([id, success]) => `${id} ${success}`)),
        sorted(due.map(id => `${id} ${left.includes(id) ? '❌' : '✅'}`))
      ) ??
      differs(
        'summary rows',
        law,
        sorted(
          Object.keys(reasons).filter(id =>
            /^Not tried on GitHub\b.*\bre-run\b/u.test(reasons[id]!)
          )
        ),
        untried,
        'which rows say to re-run'
      ) ??
      differs(
        'step',
        law,
        value(trace, 'step'),
        stepOf(left.length, due.length)
      ) ??
      differs(
        'remaining after re-runs',
        law,
        value(trace, 'remaining after re-runs'),
        remaining
      ) ??
      pass
    )
  }

/** Beyond the four that may be waiting for their turn on GitHub. */
const isNeverStarted = (trace: Trace, {due}: Expected) =>
  due.length > sentIn(trace).length + 4

const pagesDue = (listing: History, count: number): History => ({
  ...listing,
  recent: [],
  older: {count, pattern: [pagesProduction]},
  landsBeforePage2: [],
  keepLatest: 0,
  cap: 200,
  product: 'both',
  environmentInput: 'none'
})

const OWNS = [
  'src/delete/main.ts#run',
  'src/delete/main.ts#runFailure',
  'src/delete/main.ts#runDelete',
  'src/delete/main.ts#runPacedGitHubApi',
  'src/delete/main.ts#request',
  'src/delete/main.ts#noteReply',
  'src/delete/main.ts#isRateLimitReply',
  'src/delete/main.ts#isRateLimitError',
  'src/delete/main.ts#orElse',
  'src/delete/main.ts#GITHUB_REPLY_TIMEOUT'
]

// --- A rate limit ------------------------------------------------------------

const LAW_LIMIT = 'a rate limit stops the run'

const limitState = (limit: RateLimit) => `${limit}, a deletion never started`

const limitAt =
  (limit: RateLimit, position: number) =>
  ({listing}: Limited): Limited => ({
    limit,
    position,
    listing: pagesDue(listing, 12)
  })

oracleProperty({
  id: 'delete-selection/rate-limit',
  law: {
    statement:
      'For every listing and every deletion due, when GitHub answers that deletion with a rate limit (an HTTP 429, an HTTP 403 whose message says so, or a GraphQL error whose type or message does), the run sends GitHub no other deletion and starts none on Cloudflare; every deployment due and not deleted has a ❌ row, which for one GitHub was not asked to delete says to re-run; the step fails with their count; and re-runs end where they would have without the limit.',
    authority:
      'GitHub Docs, Rate limits for the GraphQL API, on a secondary rate limit: wait before the next request. Decisions by Andy Kenward (GitHub andykenward), 2026-12-31: after a rate limit, stop everything; up to four deployments may already be gone from Cloudflare, and a re-run finishes them; any 429 is a rate limit, and nothing in a GraphQL error but its type and message says it is one.',
    limits:
      "One deletion is limited, in the first run only, and nothing else is refused: that what GitHub echoes of the request is no limit is the failed-deletion law's. A limit on the listing request fails the step before any deletion, and Cloudflare has its own limits: neither is generated. A Workers Preview deletion under way when the limit comes may still finish on Cloudflare."
  },
  owns: OWNS,
  histories: {
    arbitrary: fc.record({
      listing: arbitrary,
      position: fc.nat({max: 199}),
      limit: fc.constantFrom(...RATE_LIMITS)
    }),
    runs: 30,
    fixedSeeds: [20_261_231],
    bases: 2,
    states: RATE_LIMITS.map(limit => limitState(limit)),
    constructed: RATE_LIMITS.flatMap(limit => [
      {
        name: `the first of 12, ${limit}`,
        enters: [limitState(limit)],
        build: limitAt(limit, 0)
      },
      {
        name: `the third of 12, ${limit}`,
        enters: [limitState(limit)],
        // The ids sort as O0, O1, O10, O11, O2.
        build: limitAt(limit, 4)
      }
    ])
  },
  model: limitedModel,
  reached: ({limit}, trace, expected) =>
    isNeverStarted(trace, expected) ? [limitState(limit)] : [],
  driver: (limited: Limited, observe: Observe) =>
    drive(limited.listing, limitedModel(limited), observe),
  timeout: 300_000,
  check: checkStop(LAW_LIMIT),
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
        corruptValue(trace, 'events', (events: Array<string>) => [
          ...events,
          'cloudflare cf-O11'
        ])
    },
    {
      name: 'passes the step',
      law: LAW_LIMIT,
      history: {constructed: 'the first of 12, limit-429'},
      corrupt: trace => corruptValue(trace, 'step', () => 'passed')
    }
  ]
})

// --- An outage ----------------------------------------------------------------

const LAW_OUTAGE = 'three GitHub deletions in a row with no reply stop the run'

const STOPPED = 'stopped by an outage, a deletion never started'
const SPARED = 'three or more with no reply, never in a row'

/** `count` Pages deployments, at most ten: their ids sort in listing order. */
const outageOf =
  (count: number, replies: ReadonlyArray<Reply>) =>
  ({listing}: Stopping): Stopping => ({
    listing: pagesDue(listing, count),
    replies: [...replies]
  })

oracleProperty({
  id: 'delete-selection/outage',
  law: {
    statement:
      'For every listing, when GitHub replies to none of three deletions in a row, the run sends GitHub no other deletion and starts none on Cloudflare, and ends as the rate-limit law says; with any reply in between, a refusal too, it sends every deletion.',
    authority:
      'delete/README.md: the examples give the job 10 minutes, which 20 waits of 30 s use up. Decision by Andy Kenward (GitHub andykenward), 2026-12-31: after three missing replies in a row, stop the run the same way a rate limit does.',
    limits:
      "The replies are a deletion, an HTTP 403 for a missing permission, or none, in the first run only; one lost to a network error, which fails at once, is not generated. GitHub keeps a deployment whose deletion it doesn't answer. Cloudflare always answers."
  },
  owns: OWNS,
  histories: {
    arbitrary: fc.record({
      listing: arbitrary,
      replies: fc.array(
        fc.oneof(
          {arbitrary: fc.constant<Reply>('silent'), weight: 3},
          {arbitrary: fc.constantFrom<Reply>('deleted', 'refused'), weight: 1}
        ),
        {minLength: 1, maxLength: 8}
      )
    }),
    runs: 30,
    fixedSeeds: [20_261_231],
    bases: 2,
    states: [STOPPED, SPARED],
    constructed: [
      {
        name: 'GitHub never replies',
        enters: [STOPPED],
        build: outageOf(9, ['silent'])
      },
      {
        name: 'GitHub stops replying after the first',
        enters: [STOPPED],
        build: outageOf(9, [
          'deleted',
          'silent',
          'silent',
          'silent',
          'silent',
          'silent',
          'silent',
          'silent'
        ])
      },
      {
        name: 'two with no reply, then a deletion',
        enters: [SPARED],
        build: outageOf(9, ['silent', 'silent', 'deleted'])
      },
      {
        name: 'two with no reply, then a refusal',
        enters: [SPARED],
        build: outageOf(9, ['silent', 'silent', 'refused'])
      }
    ]
  },
  model: outageModel,
  reached: (_stopping, trace, expected) => {
    const sent = sentIn(trace)
    const silentCount = sent.filter(
      id => expected.refused[id] === 'silent'
    ).length
    return [
      ...(isNeverStarted(trace, expected) ? [STOPPED] : []),
      ...(silentCount >= SILENT_IN_A_ROW && sent.length === expected.due.length
        ? [SPARED]
        : [])
    ]
  },
  driver: (stopping: Stopping, observe: Observe) =>
    drive(stopping.listing, outageModel(stopping), observe),
  timeout: 300_000,
  check: checkStop(LAW_OUTAGE),
  calibrations: [
    {
      name: 'waits for a fourth reply',
      law: LAW_OUTAGE,
      history: {constructed: 'GitHub never replies'},
      corrupt: trace =>
        corruptValue(trace, 'github order', (ids: Array<string>) => [
          ...ids,
          'O3'
        ])
    },
    {
      name: 'stops though GitHub replied in between',
      law: LAW_OUTAGE,
      history: {constructed: 'two with no reply, then a refusal'},
      corrupt: trace =>
        corruptValue(trace, 'github order', (ids: Array<string>) =>
          ids.slice(0, 4)
        )
    }
  ]
})
