/**
 * This oracle owns what the delete action does when a deletion is refused,
 * and when a Workers Preview goes whole: `run` and `runFailure` in
 * `src/delete/main.ts`, checked on the requests it sends, its job summary and
 * its step result.
 *
 * ```ts
 * run({}) // with Cloudflare refusing one deletion → deletes the rest, writes ❌ with the error on its row, fails the step
 * run({}) // with the PR comment's deletion refused → the row stays ✅ with the reason, the step passes
 * run({'keep-latest': 1}) // with a Workers Preview partly kept → deletes only its versions, never the whole Preview
 * ```
 *
 * The laws, each checked on every run of a history. A refused deletion fails
 * the step, after the other deletions and a job summary row for each, ❌ with
 * its error for the refused one, unless GitHub's refusal is a rate limit,
 * which stops the run (`selection-limit.oracle.ts`); a PR comment that can't be deleted leaves
 * its row ✅, with the reason. A Workers Preview goes whole only when this run
 * deletes all of it, or at `keep-latest` 0 with no `github-environment`
 * (Decision by Andy Kenward, GitHub andykenward, 2026-12-18; the failure is
 * also the README's flowchart: "Any row failed?" → "Step fails").
 *
 * How the oracle knows, and its limits: `selection-model.ts`, whose model,
 * histories and driver these files share.
 */

import {differs, oracleProperty, pass} from '@tanstack/oracles'
import {vi} from 'vitest'

import type {summaryRows} from './selection-model.js'

import {
  model,
  driver,
  value,
  corruptRun,
  LAW_PREVIEW,
  LAW_FAILED,
  LAW_PARTIAL,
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
  id: 'delete-selection/failed-deletion',
  law: {
    statement:
      "For every listing, a run in which Cloudflare or GitHub refuses a deletion, other than with a rate limit, fails the step with 'delete - <failed> of <deleted> deployments failed to delete; see the job summary for details', after the other deletions; and every run that deletes anything writes a job summary row for each deletion: its id, ✅ or ❌, its environment and url, and for a ❌ the error.",
    authority:
      'delete/README.md, What it deletes (flowchart: "Delete it on Cloudflare" → "failed" → "Row fails, the rest carry on"; "Job summary of every row" → "Any row failed?" → "Step fails"). Decision by Andy Kenward (GitHub andykenward), 2026-12-18: a failed deletion fails the step. Decision by Andy Kenward (GitHub andykenward), 2026-12-31: after a rate limit the other deletions stop.',
    limits:
      "The stand-in refuses with Cloudflare's 403 (code 10000) and GitHub's FORBIDDEN, an HTTP 403 or no reply, in the first run only. A rate limit is the rate-limit law's. The error cell is checked to be non-empty, not for its text."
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
      'step',
      LAW_FAILED,
      (value(trace, 'step') as Array<string>).filter(
        (_step, index) => expected.runs[index]?.step !== 'passed'
      ),
      expected.runs.filter(run => run.step !== 'passed').map(run => run.step)
    ) ??
    differs(
      'summary rows',
      LAW_FAILED,
      (
        value(trace, 'summary rows') as Array<ReturnType<typeof summaryRows>>
      ).map(({rows, failedUnexplained}) => ({rows, failedUnexplained})),
      expected.runs.map(run => ({rows: run.rows, failedUnexplained: 0}))
    ) ??
    pass,
  calibrations: [
    {
      name: 'passes a run with a refused deletion',
      law: LAW_FAILED,
      history: {constructed: 'a deletion is refused'},
      corrupt: trace => corruptRun(trace, 'step', 0, () => 'passed')
    }
  ]
})

oracleProperty({
  id: 'delete-selection/workers-preview',
  law: {
    statement:
      "For every listing, when a run deletes a Workers Preview's latest deployment, which Cloudflare won't delete alone, the run deletes the whole Preview if every other deployment in it is one this run deletes, or always with keep-latest 0 and no github-environment; otherwise it keeps the Preview, warning 'Cloudflare Workers Preview <id> kept: it has deployments this run doesn't delete, so its latest, <id>, stays on Cloudflare'. A Preview holds at most 100 deployments, so a listing of 100 is all of them.",
    authority:
      'delete/README.md, What it deletes (Workers preview row). Cloudflare Workers docs, Previews, Limits: "Deployments per Preview | 100", "the oldest deployment in that Preview is deleted". Decision by Andy Kenward (GitHub andykenward), 2026-12-18: with keep-latest 0 a branch\'s Previews go whole, even one another branch also deploys to, but not when github-environment is set, since the run then leaves the branch\'s other environments alone; a listing of exactly 100 is complete.',
    limits:
      "Cloudflare's refusal of a Preview's latest deployment (409, 10339), its Preview-not-found answer (404, 10025) and the listing's shape are from the live checks recorded in src/common/cloudflare/workers/delete.ts, not the API reference, which documents neither. Other branches' records are workers preview deployments in the same Worker; a Worker deleted outright (10007) is not generated."
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runFailure',
    'src/delete/main.ts#runDeploymentsToDelete',
    'src/delete/main.ts#runLogSelection',
    'src/common/github/deployment/payload.ts#payloadProduct',
    'src/common/github/deployment/payload.ts#isMalformedPayload',
    'src/common/cloudflare/workers/delete.ts#deleteWorkersDeploymentPreview'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) =>
    differs(
      'previews deleted',
      LAW_PREVIEW,
      value(trace, 'previews deleted'),
      expected.runs.map(run => run.previewsDeleted)
    ) ??
    differs(
      'preview kept',
      LAW_PREVIEW,
      value(trace, 'preview kept'),
      expected.runs.map(run => run.previewKept)
    ) ??
    pass,
  calibrations: [
    {
      name: 'keeps a Preview whose other deployments GitHub has no record of',
      law: LAW_PREVIEW,
      history: {
        constructed:
          "a branch's Preview holds deployments GitHub has no record of"
      },
      corrupt: trace => corruptRun(trace, 'previews deleted', 0, () => [])
    }
  ]
})

oracleProperty({
  id: 'delete-selection/partial-failure',
  law: {
    statement:
      "For every listing, when a run deletes a deployment on Cloudflare and GitHub but GitHub refuses to delete its PR comment, the deployment's row is a ✅ whose Error cell gives the reason, and the run fails only if another row did.",
    authority:
      'delete/README.md, Troubleshooting: "Still on GitHub: the comment" is a ✅ row. Decision by Andy Kenward (GitHub andykenward), 2026-12-18: adopt this law.',
    limits:
      "The stand-in refuses the comment with GitHub's FORBIDDEN, in the first run only. The Error cell is checked to be non-empty, not for its text: batch-delete.oracle.ts owns that, and every other mix of what GitHub refuses."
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
      'summary rows',
      LAW_PARTIAL,
      (
        value(trace, 'summary rows') as Array<ReturnType<typeof summaryRows>>
      ).map(({warned}) => warned),
      expected.runs.map(run => run.commentFailed)
    ) ??
    differs(
      'step',
      LAW_PARTIAL,
      (value(trace, 'step') as Array<string>).filter(
        (_step, index) => expected.runs[index]?.commentFailed.length !== 0
      ),
      expected.runs
        .filter(run => run.commentFailed.length > 0)
        .map(run => run.step)
    ) ??
    pass,
  calibrations: [
    {
      name: "fails the step for a comment it couldn't delete",
      law: LAW_PARTIAL,
      history: {constructed: "a deployment's PR comment can't be deleted"},
      corrupt: trace =>
        corruptRun(
          trace,
          'step',
          0,
          () =>
            'delete - 2 of 3 deployments failed to delete; see the job summary for details'
        )
    }
  ]
})
