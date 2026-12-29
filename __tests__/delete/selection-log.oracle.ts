/**
 * This oracle owns what the delete action says about its choice: the lines
 * `run` in `src/delete/main.ts` logs about what it skipped, what it keeps and
 * which Workers Previews it deleted whole. It owns `runLogSelection` and,
 * with `selection.oracle.ts`, `runDeploymentsToDelete`.
 *
 * ```ts
 * run({'keep-latest': 1}) // with a GitHub Pages deploy listed newest
 *                         // → logs "delete - Skipping 1 deployments the deploy actions didn't make"
 * run({'keep-latest': 1}) // → logs "delete - Keeping latest 1 deployments of each Cloudflare product in each GitHub Environment"
 * run({}) // with a Workers Preview this run empties → names the Preview it deleted whole
 * ```
 *
 * The laws, each checked on every run of a history. It says what it
 * skipped: another tool's deployments are counted in one log line, each once
 * however often it is listed; a payload of the action's shape that doesn't
 * decode is named in a warning instead, the first 10 by name. It says what it
 * keeps: with anything listed and `keep-latest` above 0, one line states the
 * window. Each Workers Preview that goes whole is named in the log (Decision
 * by Andy Kenward, GitHub andykenward, 2026-12-18, as are the log lines, the
 * malformed-payload warning and its cap).
 *
 * How the oracle knows, and its limits: `selection-model.ts`, whose model,
 * histories and driver all four files share.
 */

import {differs, oracleProperty, pass} from '@tanstack/oracles'
import {vi} from 'vitest'

import {
  model,
  driver,
  value,
  corruptRun,
  LAW_SKIP_LOG,
  LAW_KEEP_LOG,
  LAW_PREVIEW_LOG,
  histories,
  reached
} from './selection-model.js'

// The log is read from these, not from stdout: the test runner reads stdout
// too, and a run must not take it away.
vi.mock(import('@actions/core'), async importOriginal => {
  const original = await importOriginal()
  return {...original, info: vi.fn(), warning: vi.fn(), error: vi.fn()}
})

oracleProperty({
  id: 'delete-selection/skip-log',
  law: {
    statement:
      "For every listing, when a run's listing holds deployments another tool made, it logs 'delete - Skipping <n> deployments the deploy actions didn't make', with n the number of distinct such deployments listed; when it holds deployments whose payload has the deploy actions' shape (a cloudflare or cloudflareId key) but doesn't decode, it warns 'delete - Skipping <m> deployments whose payload looks like the deploy actions' but isn't valid: <ids>', naming the first 10 in listing order; with none of either, no such line.",
    authority:
      "Decision by Andy Kenward (GitHub andykenward), 2026-12-18: keep the log of skipped deployments, so a user sees why a listed deployment wasn't deleted; skip a malformed payload of the action's shape with a warning, naming at most 10, the first 10 in listing order (newest first), then ', …'.",
    limits: 'The line goes to the log, not the job summary.'
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runFailure',
    'src/delete/main.ts#runDeploymentsToDelete',
    'src/delete/main.ts#runLogSelection',
    'src/common/github/deployment/payload.ts#payloadProduct',
    'src/common/github/deployment/payload.ts#isMalformedPayload',
    'src/delete/main.ts#MALFORMED_ID_COUNT_MAX'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) =>
    differs(
      'skip log',
      LAW_SKIP_LOG,
      value(trace, 'skip log'),
      expected.runs.map(run => run.skipLog)
    ) ??
    differs(
      'malformed warning',
      LAW_SKIP_LOG,
      value(trace, 'malformed warning'),
      expected.runs.map(run => run.malformedWarning)
    ) ??
    pass,
  calibrations: [
    {
      name: 'counts a twice-listed deployment twice',
      law: LAW_SKIP_LOG,
      history: {
        constructed: "a deploy lands while another tool's deployments are paged"
      },
      corrupt: trace =>
        corruptRun(trace, 'skip log', 0, () => [
          "delete - Skipping 121 deployments the deploy actions didn't make"
        ])
    }
  ]
})

oracleProperty({
  id: 'delete-selection/keep-log',
  law: {
    statement:
      "For every listing, each run that lists anything with keep-latest above 0 logs 'delete - Keeping latest <N> deployments of each Cloudflare product in each GitHub Environment', N being keep-latest; otherwise it logs no such line.",
    authority:
      'Decision by Andy Kenward (GitHub andykenward), 2026-12-18: the "Keeping latest" line is promised, and states the window as the action counts it.',
    limits: 'The line goes to the log, not the job summary.'
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runFailure',
    'src/delete/main.ts#runDeploymentsToDelete',
    'src/delete/main.ts#runLogSelection',
    'src/common/github/deployment/payload.ts#payloadProduct',
    'src/common/github/deployment/payload.ts#isMalformedPayload'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) =>
    differs(
      'keep log',
      LAW_KEEP_LOG,
      value(trace, 'keep log'),
      expected.runs.map(run => run.keepLog)
    ) ?? pass,
  calibrations: [
    {
      name: 'states a window one too large',
      law: LAW_KEEP_LOG,
      history: {constructed: 'a GitHub Pages deploy is the newest on main'},
      corrupt: trace =>
        corruptRun(trace, 'keep log', 0, () => [
          'delete - Keeping latest 2 deployments of each Cloudflare product in each GitHub Environment'
        ])
    }
  ]
})

oracleProperty({
  id: 'delete-selection/preview-log',
  law: {
    statement:
      "For every listing, each run logs 'Cloudflare Workers Preview deleted, with its deployments: <id>' once for each Workers Preview it deletes whole, and no such line for any other.",
    authority:
      'Decision by Andy Kenward (GitHub andykenward), 2026-12-18: the line is promised, so a user sees which Previews went with their deployments.',
    limits: 'The line goes to the log, not the job summary.'
  },
  owns: [
    'src/delete/main.ts#run',
    'src/common/cloudflare/workers/delete.ts#deleteWorkersDeploymentPreview'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) =>
    differs(
      'preview deleted log',
      LAW_PREVIEW_LOG,
      value(trace, 'preview deleted log'),
      expected.runs.map(run =>
        run.previewsDeleted.map(
          id =>
            `Cloudflare Workers Preview deleted, with its deployments: ${id}`
        )
      )
    ) ?? pass,
  calibrations: [
    {
      name: 'says nothing of a Preview it deleted',
      law: LAW_PREVIEW_LOG,
      history: {
        constructed:
          "a branch's Preview holds deployments GitHub has no record of"
      },
      corrupt: trace => corruptRun(trace, 'preview deleted log', 0, () => [])
    }
  ]
})
