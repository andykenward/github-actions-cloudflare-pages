/**
 * This oracle owns how a delete run goes: `run`, `runList` and
 * `runPacedGitHubApi` in `src/delete/main.ts`, and, with `deploy.oracle.ts`,
 * `isForkEvent`. It is checked on the requests the run sends, when each
 * starts, and how many are in flight.
 *
 * ```ts
 * run({}) // 20 due → at most 5 deletions in flight
 * run({}) // → GitHub deletions one at a time, each starting 1 s after the one before
 * run({}) // one GitHub deletion never answered → ❌ after 30 s, the rest go on
 * run({}) // a pull_request from a fork's main → deletes nothing, warns once
 * run({'keep-latest': -1}) // past the input schema → fails before it deletes anything
 * ```
 *
 * The laws, each checked on every run of a history. Deletions run 5 at a
 * time (Decision by Andy Kenward, GitHub andykenward, 2026-12-18). GitHub's
 * deletions run one at a time, each starting a second after the one before,
 * refused or not, because GitHub asks for "at least 1 second between mutative
 * requests" and no concurrent ones; a deletion waiting its turn has no
 * request in flight, so with two or more of the first five deletions
 * skipping Cloudflare (Workers production versions), all but one wait, and
 * fewer than 5 can be in flight (Decision by Andy Kenward, GitHub
 * andykenward, 2026-12-29). A GitHub deletion with no reply within 30 s is
 * given up: its row fails, saying so, and the next one starts (Decision by
 * Andy Kenward, GitHub andykenward, 2026-12-31). A rate limit, or a third such
 * deletion in a row, stops the run instead: that is `selection-limit.oracle.ts`'s law. A `pull_request` or `workflow_run` whose commit
 * is in another repository deletes nothing and warns once: that repository
 * chose the branch's name (Decision by Andy Kenward, GitHub andykenward,
 * 2026-12-22: forks are not supported). One for this repository's own commit
 * deletes as a dispatch does. A negative keep-latest that got past the input
 * schema fails the run before it deletes anything (Decision by Andy Kenward,
 * GitHub andykenward, 2026-12-18).
 *
 * How the oracle knows, and its limits: `selection-model.ts`, whose model,
 * histories and driver these files share.
 */

import {writeFileSync} from 'node:fs'
import path from 'node:path'

import {differs, oracleProperty, pass} from '@tanstack/oracles'
import fc from 'fast-check'
import {vi} from 'vitest'

import type {History, summaryRows, TriggeredBy} from './selection-model.js'

import {
  arbitrary,
  GITHUB_DELETION_INTERVAL_MILLISECONDS,
  GITHUB_REPLY_TIMEOUT_MILLISECONDS,
  sorted,
  model,
  SUMMARY_PATH,
  WIRE_NULL,
  runOnce,
  worldAtStart,
  driver,
  value,
  corruptValue,
  corruptRun,
  pagesProduction,
  histories,
  reached
} from './selection-model.js'

// The log is read from these, not from stdout: the test runner reads stdout
// too, and a run must not take it away.
vi.mock(import('@actions/core'), async importOriginal => {
  const original = await importOriginal()
  return {...original, info: vi.fn(), warning: vi.fn(), error: vi.fn()}
})

// First in the file: the first test to run loads src/delete/main.ts, so it
// alone reaches the module's own values, and a run that crashes deletes
// nothing but never warns, which this law rejects. The bypass law, which
// expects a failed run, comes last.

// --- A run for a fork's commit ------------------------------------------------

/**
 * Where the run's commit is: here, in a stranger's fork, in the parent this
 * repository is a fork of, in a fork with the same owner, or in a repository
 * since deleted.
 */
const HEADS = ['own', 'fork', 'parent', 'sibling', 'gone'] as const
type Head = (typeof HEADS)[number]

/** The events whose commit may be in another repository. */
const FORK_EVENTS = ['pull_request', 'workflow_run'] as const

type ForkRun = {
  listing: History
  event: (typeof FORK_EVENTS)[number]
  head: Head
  /** Whether this repository is itself a fork of another. */
  ownIsFork: boolean
}

const LAW_FORK = "a run for a fork's commit deletes nothing"

const OWN_ID = 1

const FORK_EVENT_PATH = path.join(path.dirname(SUMMARY_PATH), 'event.json')

/** The event file: whoever owns the head, its branch is called `main`. */
const forkEvent = ({event, head, ownIsFork}: ForkRun): TriggeredBy => {
  const repositories = {
    own: {
      id: OWN_ID,
      node_id: 'R_own',
      full_name: 'owner/repo',
      fork: ownIsFork || head === 'parent'
    },
    fork: {id: 2, node_id: 'R_fork', full_name: 'stranger/repo', fork: true},
    parent: {id: 3, node_id: 'R_up', full_name: 'upstream/repo', fork: false},
    sibling: {
      id: 4,
      node_id: 'R_sib',
      full_name: 'owner/repo-fork',
      fork: true
    },
    gone: WIRE_NULL
  }
  const sha = 'b'.repeat(40)
  const payload = {
    action: event === 'pull_request' ? 'closed' : 'completed',
    repository: repositories.own,
    ...(event === 'pull_request'
      ? {
          pull_request: {
            node_id: 'PR_1',
            head: {ref: 'main', sha, repo: repositories[head]}
          }
        }
      : {
          workflow_run: {
            event: 'pull_request',
            head_branch: 'main',
            head_sha: sha,
            head_repository: repositories[head],
            pull_requests: []
          }
        })
  }
  writeFileSync(FORK_EVENT_PATH, JSON.stringify(payload))
  return {GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: FORK_EVENT_PATH}
}

const forkRunDriver = async (
  forkRun: ForkRun,
  observe: (checkpoint: string, value: unknown) => void
) => {
  const {listing} = forkRun
  const world = worldAtStart(listing)
  const run = await runOnce(listing, world, undefined, forkEvent(forkRun))
  observe('github deletions', sorted(run.github))
  observe('cloudflare deletions', sorted(run.cloudflare))
  observe('previews deleted', sorted(run.previewsDeleted))
  observe('step', run.step)
  observe('warnings', run.warnings)
}

/** What the same run does when the commit is this repository's. */
const forkRunOwn = ({listing}: ForkRun) =>
  model({...listing, refusals: []}).runs[0]!

/** A warning that says whose commit it is, and names the branch. */
const isForkWarning = (line: string) =>
  /\bfork\b/u.test(line) && line.includes("'main'")

/** A listing the other laws construct, for a run of this repository's own. */
const ownListing =
  (event: ForkRun['event'], name: string) =>
  (base: ForkRun): ForkRun => ({
    ...base,
    head: 'own',
    event,
    listing: histories.constructed
      .find(history => history.name === name)!
      .build(base.listing)
  })

const forkRunHistory =
  (head: Head, event: ForkRun['event']) =>
  (base: ForkRun): ForkRun => ({
    ...base,
    head,
    event,
    listing: {
      ...base.listing,
      recent: [pagesProduction, pagesProduction, pagesProduction],
      older: {count: 0, pattern: base.listing.older.pattern},
      landsBeforePage2: [],
      keepLatest: 1,
      environmentInput: 'none',
      product: 'both',
      refusals: []
    }
  })

type ForkRunExpected = {
  github: Array<string>
  cloudflare: Array<string>
  previews: Array<string>
  reach: Array<string>
}

oracleProperty({
  id: 'delete-selection/fork',
  law: {
    statement:
      "For every listing, a pull_request or workflow_run run whose commit is in another repository, or in one that was deleted, deletes nothing, on Cloudflare or GitHub, passes, and warns once, naming the fork and the branch; the same run for this repository's own commit deletes, on GitHub and Cloudflare, what the selection laws say, and does not warn about a fork.",
    authority:
      'delete/README.md, "Quick start", on forks. Decisions by Andy Kenward (GitHub andykenward), 2026-12-22: forks are not supported, because of what their runs could do with the secrets; and the review finding that a fork can name a branch of this repository is to be fixed. Deleting nothing with a warning, rather than failing, follows what a run about a tag does.',
    limits:
      "The head's branch is always named main, the branch whose deployments GitHub lists here. No deletion is refused, and only the first run is judged. Only pull_request and workflow_run can carry a commit of another repository."
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runList',
    'src/common/github/workflow-event/fork.ts'
  ],
  histories: {
    arbitrary: fc.record({
      listing: arbitrary,
      event: fc.constantFrom(...FORK_EVENTS),
      head: fc.constantFrom(...HEADS),
      ownIsFork: fc.boolean()
    }),
    runs: 20,
    fixedSeeds: [20_261_222],
    bases: 2,
    states: FORK_EVENTS.flatMap(event => [
      ...HEADS.map(head => `${head}, ${event}, something due`),
      `own, ${event}, a Preview deleted whole`,
      `own, ${event}, a Preview kept`
    ]),
    constructed: FORK_EVENTS.flatMap(event => [
      ...HEADS.map(head => ({
        name: `${head} commit, ${event}`,
        enters: [`${head}, ${event}, something due`],
        build: forkRunHistory(head, event)
      })),
      {
        name: `own commit, ${event}, another branch's Preview too`,
        enters: [`own, ${event}, a Preview deleted whole`],
        build: ownListing(event, 'another branch deploys to the Preview')
      },
      {
        name: `own commit, ${event}, a Preview with one to keep`,
        enters: [`own, ${event}, a Preview kept`],
        build: ownListing(
          event,
          "a window's deployment shares a Preview with one due"
        )
      }
    ])
  },
  model: (forkRun: ForkRun): ForkRunExpected => {
    const own = forkRunOwn(forkRun)
    const {head, event} = forkRun
    const isOwn = head === 'own'
    return {
      github: isOwn ? own.githubDeleted : [],
      cloudflare: isOwn ? own.cloudflareDeleted : [],
      previews: isOwn ? own.previewsDeleted : [],
      reach: [
        ...(own.githubDeleted.length > 0 ? ['something due'] : []),
        ...(isOwn && own.previewsDeleted.length > 0
          ? ['a Preview deleted whole']
          : []),
        ...(isOwn && own.previewKept.length > 0 ? ['a Preview kept'] : [])
      ].map(state => `${head}, ${event}, ${state}`)
    }
  },
  reached: (_forkRun, _trace, expected: ForkRunExpected) => expected.reach,
  driver: forkRunDriver,
  timeout: 300_000,
  check: ({head}, trace, expected) => {
    const warnings = value(trace, 'warnings') as Array<string>
    const forkWarnings = warnings.filter(line => isForkWarning(line))
    return (
      differs(
        'github deletions',
        LAW_FORK,
        value(trace, 'github deletions'),
        expected.github
      ) ??
      differs(
        'cloudflare deletions',
        LAW_FORK,
        value(trace, 'cloudflare deletions'),
        expected.cloudflare
      ) ??
      differs(
        'previews deleted',
        LAW_FORK,
        value(trace, 'previews deleted'),
        expected.previews
      ) ??
      differs('step', LAW_FORK, value(trace, 'step'), 'passed') ??
      differs(
        'warnings',
        LAW_FORK,
        // For another repository's commit, the one warning is all it says.
        head === 'own' ? forkWarnings : [warnings.length, forkWarnings.length],
        head === 'own' ? [] : [1, 1]
      ) ??
      pass
    )
  },
  calibrations: [
    {
      name: "deletes this repository's main for a fork's main",
      law: LAW_FORK,
      history: {constructed: 'fork commit, workflow_run'},
      corrupt: trace => corruptValue(trace, 'github deletions', () => ['R0'])
    },
    {
      name: 'says nothing about the fork',
      law: LAW_FORK,
      history: {constructed: 'gone commit, pull_request'},
      corrupt: trace => corruptValue(trace, 'warnings', () => [])
    },
    {
      name: 'takes a whole Preview, with a deployment to keep, on a pull request',
      law: LAW_FORK,
      history: {
        constructed: 'own commit, pull_request, a Preview with one to keep'
      },
      corrupt: trace =>
        corruptValue(trace, 'previews deleted', () => ['preview-a'])
    }
  ]
})

// --- Deletions run 5 at a time ------------------------------------------------

const LAW_CONCURRENCY = 'deletions run 5 at a time'

oracleProperty({
  id: 'delete-selection/concurrency',
  law: {
    statement:
      'For every listing, each run has at most 5 deletions in flight at once, and exactly min(n, 5) when it deletes n deployments and at most one of the first five skips Cloudflare; with k > 1 of them skipping it, between min(n, 5) − (k − 1) and min(n, 5).',
    authority:
      'delete/README.md, What it deletes (flowchart: "For each, 5 at a time"); .claude/rules/action-runtime.md, Delete step 2. Decision by Andy Kenward (GitHub andykenward), 2026-12-18: add a law for it. Decision by Andy Kenward (GitHub andykenward), 2026-12-29: a deletion waiting for its turn on GitHub is not in flight, so the range.',
    limits:
      'A deletion is in flight while one of its requests is, and each sends one request at a time. The stand-in answers each request after one macrotask, so the 5 a run starts together overlap; real latency is not modelled, so within the range the count depends on scheduling.'
  },
  owns: ['src/delete/main.ts#run'],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) => {
    const observed = value(trace, 'deletions in flight') as Array<number>
    // Any count in the run's range is allowed; one outside it is compared
    // with the nearest end.
    return (
      differs(
        'deletions in flight',
        LAW_CONCURRENCY,
        observed,
        expected.runs.map(({inFlight}, index) =>
          Math.min(inFlight.high, Math.max(inFlight.low, observed[index]!))
        )
      ) ?? pass
    )
  },
  calibrations: [
    {
      name: 'deletes one at a time',
      law: LAW_CONCURRENCY,
      history: {constructed: 'a deletion is refused'},
      corrupt: trace => corruptRun(trace, 'deletions in flight', 0, () => 1)
    },
    {
      name: 'has one more in flight than five allow',
      law: LAW_CONCURRENCY,
      history: {
        constructed:
          'Workers production versions first, one refused with an HTTP error'
      },
      corrupt: trace => corruptRun(trace, 'deletions in flight', 0, () => 6)
    }
  ]
})

// --- GitHub's deletions one at a time, a second apart -------------------------

const LAW_GITHUB_PACING =
  "GitHub's deletions run one at a time, each a second after the one before"

oracleProperty({
  id: 'delete-selection/github-pacing',
  law: {
    statement:
      'For every listing, each run sends its GitHub deletions one at a time, and each starts 1 s after the one before started, whether that one succeeded, was refused in its reply, or failed with an HTTP 403; after one with no reply, it starts when that one is given up, 30 s after it started.',
    authority:
      'GitHub Docs, Rate limits for the GraphQL API: "you should pause at least 1 second between mutative requests and avoid concurrent requests"; Best practices for using the REST API: "make requests serially instead of concurrently". Decision by Andy Kenward (GitHub andykenward), 2026-12-29: one at a time, a second apart. Decision by Andy Kenward (GitHub andykenward), 2026-12-31: the exception for a deletion with no reply.',
    limits:
      'The stand-in answers at once on faked time or never, so a reply between 1 s and 30 s is not generated; then the next deletion starts when it is answered. No reply is a rate limit, which stops the run (the rate-limit law).'
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runDelete',
    'src/delete/main.ts#runPacedGitHubApi',
    'src/delete/main.ts#request',
    'src/delete/main.ts#orElse',
    'src/delete/main.ts#GITHUB_REPLY_TIMEOUT'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) => {
    // Which deletion goes first is not promised, so each gap is judged by the
    // deletion that was sent before it.
    const order = value(trace, 'github order') as Array<Array<string>>
    return (
      differs(
        'github deletions in flight',
        LAW_GITHUB_PACING,
        value(trace, 'github deletions in flight'),
        expected.runs.map(run => Math.min(run.githubRequestCount, 1))
      ) ??
      differs(
        'github deletion gaps',
        LAW_GITHUB_PACING,
        value(trace, 'github deletion gaps'),
        expected.runs.map((run, runIndex) =>
          Array.from(
            {length: Math.max(0, run.githubRequestCount - 1)},
            (_unused, index) =>
              run.silent.includes(order[runIndex]![index]!)
                ? GITHUB_REPLY_TIMEOUT_MILLISECONDS
                : GITHUB_DELETION_INTERVAL_MILLISECONDS
          )
        )
      ) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'sends the next deletion as soon as a refused one fails',
      law: LAW_GITHUB_PACING,
      history: {
        constructed:
          'Workers production versions first, one refused with an HTTP error'
      },
      corrupt: trace =>
        corruptRun(trace, 'github deletion gaps', 0, (gaps: Array<number>) => [
          0,
          ...gaps.slice(1)
        ])
    },
    {
      name: 'sends two GitHub deletions at once',
      law: LAW_GITHUB_PACING,
      history: {constructed: 'a deletion is refused'},
      corrupt: trace =>
        corruptRun(trace, 'github deletions in flight', 0, () => 2)
    }
  ]
})

// --- A GitHub deletion with no reply -------------------------------------------

const LAW_GITHUB_TIMEOUT =
  'a GitHub deletion with no reply fails its row, and the rest go on'

oracleProperty({
  id: 'delete-selection/github-timeout',
  law: {
    statement:
      'For every listing, a GitHub deletion with no reply within 30 s is given up: its row is a ❌ that says GitHub did not reply within 30s, and the run still sends every other GitHub deletion, unless that was the third in a row with no reply.',
    authority:
      'Decision by Andy Kenward (GitHub andykenward), 2026-12-31: a deletion with no reply within 30 s is abandoned and its row fails, saying so; the next one then starts, and the rest carry on. Decision by Andy Kenward (GitHub andykenward), 2026-12-31: three in a row stop the run (the outage law).',
    limits:
      'At most two deletions get no reply here. The stand-in keeps a deployment whose deletion it never answers, so a re-run deletes it. GitHub may have deleted it all the same; then a re-run does not list it.'
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runDelete',
    'src/delete/main.ts#runPacedGitHubApi',
    'src/delete/main.ts#request',
    'src/delete/main.ts#orElse',
    'src/delete/main.ts#GITHUB_REPLY_TIMEOUT'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) => {
    const rows = value(trace, 'summary rows') as Array<
      ReturnType<typeof summaryRows>
    >
    return (
      differs(
        'summary rows',
        LAW_GITHUB_TIMEOUT,
        rows.map(({reasons}) =>
          sorted(
            Object.keys(reasons).filter(id =>
              /\breply within 30s\b/u.test(reasons[id]!)
            )
          )
        ),
        expected.runs.map(run => run.silent)
      ) ??
      differs(
        'github deletions',
        LAW_GITHUB_TIMEOUT,
        value(trace, 'github deletions'),
        expected.runs.map(run => run.githubDeleted)
      ) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'stops at the deletion with no reply',
      law: LAW_GITHUB_TIMEOUT,
      history: {constructed: 'GitHub never replies to the first deletion'},
      corrupt: trace => corruptRun(trace, 'github deletions', 0, () => ['R0'])
    }
  ]
})

// --- An out-of-range keep-latest past the input schema -----------------------

type Bypass = {listing: History; keepLatest: number}

const LAW_BYPASS =
  'a negative keep-latest that gets past the input schema deletes nothing'

const bypassDriver = async (
  {listing, keepLatest}: Bypass,
  observe: (checkpoint: string, value: unknown) => void
) => {
  const world = worldAtStart(listing)
  const run = await runOnce(listing, world, keepLatest)
  observe('github deletions', sorted(run.github))
  observe('cloudflare deletions', sorted(run.cloudflare))
  observe('step passed', run.step === 'passed')
}

/** Whether keep-latest 0 would delete anything from the listing. */
const bypassDue = ({listing}: Bypass) =>
  model({...listing, keepLatest: 0, refusals: []}).runs[0]!.githubDeleted
    .length > 0

oracleProperty({
  id: 'delete-selection/keep-latest-bypass',
  law: {
    statement:
      'For every listing, a run given a negative keep-latest after the input schema has read it (as a schema that stopped checking would pass it on) fails before it deletes anything, on Cloudflare or GitHub.',
    authority:
      '.claude/rules/tiger-style.md, Assertions: "Assert the arguments at the top of a function", and "Bound numeric inputs above as well as below". Decision by Andy Kenward (GitHub andykenward), 2026-12-18: add this law for the keep-latest assertion.',
    limits:
      'Only negative integers: keep-latest above 10000 keeps every deployment, which deletes nothing either way, and a fraction (1.5) is left out because the input schema (Schema.Natural) rejects it and the assertion checks only the sign. The schema itself is judged by __tests__/delete/inputs.test.ts.'
  },
  owns: ['src/delete/main.ts#run', 'src/delete/main.ts#runDeploymentsToDelete'],
  histories: {
    arbitrary: fc.record({
      listing: arbitrary,
      keepLatest: fc.integer({min: -3, max: -1})
    }),
    runs: 10,
    fixedSeeds: [20_261_218],
    bases: 1,
    states: ['something due at keep-latest 0'],
    constructed: [
      {
        name: 'three Pages deployments',
        enters: ['something due at keep-latest 0'],
        build: (base: Bypass): Bypass => ({
          keepLatest: -1,
          listing: {
            ...base.listing,
            recent: [pagesProduction, pagesProduction, pagesProduction],
            older: {count: 0, pattern: base.listing.older.pattern},
            landsBeforePage2: [],
            environmentInput: 'none',
            product: 'both',
            refusals: []
          }
        })
      }
    ]
  },
  model: (bypass: Bypass) => ({
    reach: bypassDue(bypass) ? ['something due at keep-latest 0'] : []
  }),
  reached: (_bypass, _trace, expected: {reach: Array<string>}) =>
    expected.reach,
  driver: bypassDriver,
  timeout: 300_000,
  check: (_bypass, trace) =>
    differs(
      'github deletions',
      LAW_BYPASS,
      value(trace, 'github deletions'),
      []
    ) ??
    differs(
      'cloudflare deletions',
      LAW_BYPASS,
      value(trace, 'cloudflare deletions'),
      []
    ) ??
    differs('step passed', LAW_BYPASS, value(trace, 'step passed'), false) ??
    pass,
  calibrations: [
    {
      name: 'deletes past a negative keep-latest',
      law: LAW_BYPASS,
      history: {constructed: 'three Pages deployments'},
      corrupt: trace => corruptValue(trace, 'github deletions', () => ['R0'])
    }
  ]
})
