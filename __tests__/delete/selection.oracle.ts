/**
 * This oracle owns the delete action's choice of which GitHub deployments of
 * a branch to delete and which to keep, given what GitHub lists and the
 * `keep-latest`, `cloudflare-product` and `github-environment` inputs. It is
 * checked on the requests `run` in `src/delete/main.ts` sends and the lines
 * it logs, and owns `runDeploymentsToDelete`, `runLogSelection`, `runList`
 * and `payloadProduct`. Its sibling files hold the rest of the delete
 * action's laws: what it logs (`selection-log.oracle.ts`), refused deletions
 * (`selection-failure.oracle.ts`), how a run goes
 * (`selection-run.oracle.ts`), and a rate limit
 * (`selection-limit.oracle.ts`).
 *
 * ```ts
 * // main, newest first: Pages P3, Workers W2, Pages P2, Workers W1, Pages P1
 * run({'keep-latest': 1}) // → deletes W1, P2, P1; keeps P3 and W2
 * run({'keep-latest': 1}) // with a GitHub Pages deploy listed newest → still keeps P3, never touches it, passes
 * run({'keep-latest': 1}) // with a preview listed newest → still keeps the newest production deployment
 * run({'keep-latest': 1}) // with P2 listed twice → deletes P2 once
 * run({}) // 300 due → deletes the oldest 200 and warns; re-runs end at keep-latest of each
 * run({}) // cap lowered to 3, 5 due → deletes the oldest 3 and warns
 * ```
 *
 * On `main`, `keep-latest` is the only thing between a cleanup job and the
 * live production deployment. So what decides "the newest N"? Not the
 * listing's first N: GitHub lists every deployment on the branch, including
 * ones another tool made (GitHub Pages, Vercel) and previews recorded on
 * `main` (earlier versions deployed a fork pull request under the fork's
 * branch name). None of those may take a slot.
 *
 * Three parts decide the answer. The window is the newest `keep-latest`
 * distinct deployments of one group, a group being one Cloudflare product
 * (Pages or Workers) in one GitHub Environment. The listing is what GitHub
 * returns, newest first, 100 a page: a deploy that lands while it is read
 * shifts the later pages, so a deployment can be listed twice. The cap is
 * the most deletions one run makes, taken from the oldest end: 200 in
 * production (`DeleteCountMax`), and lowered in some histories so a few
 * deployments pass it.
 *
 * The laws, each checked on every run of a history: the first, and the re-runs
 * that follow until one deletes nothing. The kept window: for every listing,
 * the action never deletes, on GitHub or on Cloudflare (a Workers Preview
 * deleted whole takes what is in it), a deployment in its group's window, one
 * of a product `cloudflare-product` leaves out, or one whose payload it didn't
 * write ("Number of the newest deployments of each Cloudflare product (Pages,
 * Workers) to keep", delete/README.md, Inputs). The rest go: every other
 * deployment it made, of a selected product, is deleted exactly once, on
 * GitHub and, except a Workers production version, on Cloudflare; for every
 * cap, with more than the cap due, the oldest that many, and a warning with
 * the count ("A run deletes at most 200 deployments, oldest first"). The step
 * passes when every request succeeds, and says "No deployments to delete"
 * when none is due. Re-running on what is left ends at each group's window
 * plus everything not this action's to delete, and a run then deletes
 * nothing (Decision by Andy Kenward, GitHub andykenward, 2026-12-18, as are
 * the per-environment window, the skip and the single deletion; 2026-12-29,
 * the cap of 200, which keeps a run inside the documented 5-minute job). The
 * edges: exactly the cap due is no warning; one more is. The rest law's exact
 * deletions imply the window law; the window law stays apart so a failure
 * names the deployment that had to stay.
 *
 * How the oracle knows, and its limits: `selection-model.ts`, whose model,
 * histories and driver these files share.
 */

import {differs, oracleProperty, pass} from '@tanstack/oracles'
import {vi} from 'vitest'

import {
  RERUN_COUNT_MAX,
  sorted,
  model,
  driver,
  value,
  corruptValue,
  corruptRun,
  LAW_WINDOW,
  LAW_REST,
  LAW_STEP,
  LAW_CONVERGES,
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
// alone reaches the module's own values, and this law rejects a step that
// crashes.
oracleProperty({
  id: 'delete-selection/step-passes',
  law: {
    statement:
      'For every listing in which each Cloudflare and GitHub request succeeds, every run passes, including when another tool\'s deployments are listed; when no deployment is due, the job summary and the log say "No deployments to delete".',
    authority:
      'delete/README.md, What it deletes (flowchart: "Any row failed?" → "Step passes"). __tests__/delete/main.test.ts: "No deployments to delete" in the job summary and the log. Decision by Andy Kenward (GitHub andykenward), 2026-12-18: skip deployments another tool made.',
    limits:
      'Runs with a refused deletion are judged by the failed-deletion law. A refused PR comment deletion fails no row, so those runs pass too (the partial-failure law).'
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
      LAW_STEP,
      (value(trace, 'step') as Array<string>).filter(
        (_step, index) => expected.runs[index]?.step === 'passed'
      ),
      expected.runs.filter(run => run.step === 'passed').map(() => 'passed')
    ) ??
    differs(
      'says nothing due',
      LAW_STEP,
      value(trace, 'says nothing due'),
      expected.runs.map(run => ({summary: run.nothingDue, log: run.nothingDue}))
    ) ??
    pass,
  calibrations: [
    {
      name: 'fails a clean run',
      law: LAW_STEP,
      history: {constructed: 'keep-latest covers everything'},
      corrupt: trace => corruptRun(trace, 'step', 0, () => 'failed')
    }
  ]
})

oracleProperty({
  id: 'delete-selection/kept-window',
  law: {
    statement:
      "For every listing and every keep-latest N, every run of the delete action never deletes, on GitHub or on Cloudflare, one of the N newest distinct deployments of its product and GitHub Environment, a deployment of a product cloudflare-product leaves out, or a deployment whose payload it didn't write.",
    authority:
      'delete/README.md, Inputs: keep-latest is the "Number of the newest deployments of each Cloudflare product (Pages, Workers) to keep"; cloudflare-product limits deletion to that product; "This action can only delete deployments … created by" the deploy action. Decision by Andy Kenward (GitHub andykenward), 2026-12-18: count per product and GitHub Environment, and skip deployments another tool made; environment names compare case-insensitively.',
    limits:
      "Newest is GitHub's listing order, served newest first; the oracle does not try other orders. Environment names come in two cases (Production, PREVIEW); github-environment is always lower case, and GitHub's own case handling of that filter is not modelled. Listings hold at most 632 deployments, and keep-latest past 130 keeps all of them."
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
  check: (_history, trace, expected) => {
    const deleted = value(trace, 'github deletions') as Array<Array<string>>
    const deletedKept = deleted.map((ids, index) => {
      const kept = new Set(expected.runs[index]?.protected)
      return ids.filter(id => kept.has(id))
    })
    const destroyed = value(trace, 'cloudflare destroyed') as Array<
      Array<string>
    >
    const destroyedKept = destroyed.map((ids, index) => {
      const kept = new Set(expected.runs[index]?.protectedCloudflare)
      return ids.filter(id => kept.has(id))
    })
    return (
      differs(
        'github deletions',
        LAW_WINDOW,
        deletedKept,
        deleted.map(() => []),
        'deleted a deployment it must keep'
      ) ??
      differs(
        'cloudflare destroyed',
        LAW_WINDOW,
        destroyedKept,
        destroyed.map(() => []),
        'deleted on Cloudflare a deployment it must keep'
      ) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'deletes the newest Pages deployment',
      law: LAW_WINDOW,
      history: {constructed: 'a GitHub Pages deploy is the newest on main'},
      corrupt: trace =>
        corruptRun(trace, 'github deletions', 0, (ids: Array<string>) =>
          sorted([...ids, 'R1'])
        )
    },
    {
      name: "deletes a window's deployment with its Preview",
      law: LAW_WINDOW,
      history: {
        constructed: "a window's deployment shares a Preview with one due"
      },
      corrupt: trace =>
        corruptRun(trace, 'cloudflare destroyed', 0, (ids: Array<string>) =>
          sorted([...ids, 'wk-R2'])
        )
    }
  ]
})

oracleProperty({
  id: 'delete-selection/rest-deleted',
  law: {
    statement:
      'For every listing, each run that GitHub does not stop, with a rate limit or three deletions in a row without a reply, deletes every other deployment the deploy actions made, of a selected product, exactly once: on GitHub, and on Cloudflare unless it is a Workers production version. For every cap (200 in production), with more than the cap due, the run deletes the oldest that many and warns with the number due.',
    authority:
      'delete/README.md: "A run deletes at most 200 deployments, oldest first … With more, it warns"; "What it deletes" table (Workers production: nothing on Cloudflare). Decision by Andy Kenward (GitHub andykenward), 2026-12-18: a deployment listed twice is deleted once. Decision by Andy Kenward (GitHub andykenward), 2026-12-29: the cap is 200, and the law holds for every cap, so histories may lower it. Decision by Andy Kenward (GitHub andykenward), 2026-12-31: a rate limit or an outage stops the run (the rate-limit and outage laws).',
    limits:
      "A refused deletion is refused in the first run only, so a re-run deletes it; how batchDelete recovers inside a row is its own behavior. A Workers Preview deleted whole is deleteWorkersDeployment behavior. The stand-in's answers to a repeated deletion (GitHub's NOT_FOUND on createDeploymentStatus and deleteDeployment, Cloudflare's 404 with 8000009 or 10071) and its shifted pages are the shapes the APIs document, not recorded responses."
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
      'github deletions',
      LAW_REST,
      value(trace, 'github deletions'),
      expected.runs.map(run => run.githubDeleted)
    ) ??
    differs(
      'cloudflare deletions',
      LAW_REST,
      value(trace, 'cloudflare deletions'),
      expected.runs.map(run => run.cloudflareDeleted)
    ) ??
    differs(
      'cap warning',
      LAW_REST,
      value(trace, 'cap warning'),
      expected.runs.map(run => run.capWarning)
    ) ??
    pass,
  calibrations: [
    {
      name: 'deletes one of the newest due instead of the oldest',
      law: LAW_REST,
      history: {constructed: 'more than 200 due'},
      corrupt: trace =>
        corruptRun(trace, 'github deletions', 0, (ids: Array<string>) =>
          sorted([...ids.slice(1), 'O0'])
        )
    },
    {
      name: 'deletes past a lowered cap',
      law: LAW_REST,
      history: {constructed: 'more than a lowered cap due'},
      corrupt: trace =>
        corruptRun(trace, 'github deletions', 0, (ids: Array<string>) =>
          sorted([...ids, 'O0'])
        )
    }
  ]
})

oracleProperty({
  id: 'delete-selection/converges',
  law: {
    statement:
      'For every listing, re-running the action on what is left ends with exactly the keep-latest newest deployments of each selected product in each GitHub Environment, plus every deployment of an unselected product, another tool, a malformed payload, or an environment github-environment leaves out; a run then deletes nothing.',
    authority:
      'delete/README.md: "the next run continues"; Troubleshooting: "Re-run until it stops". Decision by Andy Kenward (GitHub andykenward), 2026-12-18: count per product and GitHub Environment, names compared case-insensitively.',
    limits: `At most ${RERUN_COUNT_MAX} re-runs, enough for every history: 332 deployments at the 200 cap, or 24 at a lowered cap of 1.`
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
      'remaining after re-runs',
      LAW_CONVERGES,
      value(trace, 'remaining after re-runs'),
      expected.remaining
    ) ??
    differs(
      'last re-run deletions',
      LAW_CONVERGES,
      (value(trace, 'github deletions') as Array<Array<string>>).at(-1),
      []
    ) ??
    pass,
  calibrations: [
    {
      name: 'leaves one deployment too many',
      law: LAW_CONVERGES,
      history: {constructed: 'more than 200 due'},
      corrupt: trace =>
        corruptValue(trace, 'remaining after re-runs', (left: Array<string>) =>
          sorted([...left, 'O599'])
        )
    }
  ]
})
