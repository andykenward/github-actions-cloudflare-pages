# GitHub Actions Cloudflare Pages — AI Agent Instructions

GitHub Actions for Cloudflare: **deploy** runs `wrangler pages deploy` and **workers** runs `wrangler deploy` / `wrangler preview`, each recording a GitHub Deployment/Environment; **delete** batch-removes old deployments of both. TypeScript ESM (strict, `verbatimModuleSyntax`, `checkJs`), Effect v4, GraphQL-typed GitHub API, vitest, pnpm.

## Critical rules

1. **GitHub API → GraphQL only**, via `GitHubApi.request` (`src/common/github/api/client.ts`). The one REST call is `GitHubRestApi.paginate` (`src/common/github/api/paginate.ts`, called from `src/common/github/deployment/get.ts`) — don't add more.
2. **GraphQL lives in `.graphql` files.** After editing one, run `pnpm run codegen`, then update every test mock for it (`grep -rn XDocument __tests__/`).
3. **Import with `@/` aliases and a `.js` extension** (`@/common/utils.js`), except `@/input-keys`; import JSON `with {type: 'json'}`. Keep `tsconfig.json` `paths` and `vitest.config.ts` `resolve.alias` identical, or `vi.mock()` silently fails.
4. **Never hand-edit `__generated__/gql/`, `__generated__/cloudflare/`, `__generated__/types/` or `__generated__/payloads/`** — regenerate them (see Commands). `__generated__/responses/` is hand-maintained fixtures.
5. **No `console.log` in `src/`** — use `@actions/core` (`info`, `debug`, `warning`, `error`). Only entry points call `setFailed` (via `reportFailure`); a helper that calls it before failing duplicates the error annotation.
6. **Changed an exported function → update its tests.** Tests for `bin/` scripts go in `__tests__/scripts/` (vitest excludes `__tests__/bin/`).
7. **Run scripts with `node`** (the dev container has no Python), or `tsx` when they transitively import `__generated__/gql/` (its enums and `.js` imports break type-stripping).
8. **`dist/` is committed and is what runs.** After changing bundled code, even only a comment (it shifts the source maps), run `pnpm run build` and commit `dist/` — CI fails on any diff. On a rebase or stash pop, `dist/` always conflicts: take main's (`git checkout origin/main -- dist`), continue, then rebuild and amend — never hand-merge it.
9. **Every commit must be signed** — rulesets reject unsigned commits on all branches. If signing fails with `communication with agent failed`, ask the user to unlock their SSH agent and retry; never set `commit.gpgsign=false`.

## Commands

The scripts whose name doesn't say what they do; the rest are in `package.json`.

| Command                       | Purpose                                                                                                                                  |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm run all`                | Full validation: sync-versions → knip → codegen → codegen:events → codegen:cloudflare → tsc → format → lint → test → test:oracle → build |
| `pnpm run codegen` (`:watch`) | GraphQL types → `__generated__/gql/`                                                                                                     |
| `pnpm run codegen:cloudflare` | Cloudflare API types and client → `__generated__/cloudflare/`                                                                            |
| `pnpm run codegen:events`     | GitHub event names from `@octokit/openapi-webhooks` → `__generated__/types/github/`                                                      |
| `pnpm run download`           | Refresh `__generated__/payloads/` from `octokit/webhooks` (needs `GITHUB_TOKEN` in `.env`)                                               |
| `pnpm run test:coverage`      | Vitest with V8 coverage of `src/` → `.cache/coverage/`                                                                                   |
| `pnpm run test:oracle`        | `@tanstack/oracles` property suites (`__tests__/**/*.oracle.ts`, `vitest.oracle.config.ts`); a failure prints its replay command         |
| `pnpm run lint` / `lint:fix`  | oxlint, type-aware — also where Effect diagnostics come from                                                                             |
| `pnpm run start`              | Run the built deploy action with `.env` loaded (`.env.example`, plus the inputs as `INPUT_*`)                                            |
| `pnpm run act:d`              | Run `deploy-delete.yml` in Docker with `act` (needs `gh auth login`; event payload in `.github/act/`)                                    |
| `pnpm run sync:readme`        | Rewrite pinned `@<sha> #vX.Y.Z` refs in READMEs, workflow templates and the skill                                                        |
| `pnpm run deployments:delete` | Delete **all preview** deployments of the `.env` project, bypassing GitHub; repeats until a pass deletes nothing                         |
| `pnpm changeset`              | Record a notable or breaking change for `CHANGELOG.md`                                                                                   |

## Before you finish

- Run `pnpm run all` before opening a PR — CI covers lint, types, tests, oracles, format (`prek.yml`), `gql` and Cloudflare codegen drift and `dist/`, but not knip or the events codegen.
- Added or changed `src/` code → check its uncovered lines with `pnpm run test:coverage --coverage.include=<file> --coverage.reporter=text` (see the testing rule).
- User-visible change (input, output, behavior) → update `README.md` (deploy), `workers/README.md` (workers) or `delete/README.md` (delete).
- Changed a flow, service, layer or module in `src/` → update the matching mermaid diagram and the module index in `docs/architecture.md` (see the docs rule).
- `wrangler` version changed → follow [wrangler-upgrade.md](rules/wrangler-upgrade.md) and report what the new version allows.
- Notable or breaking change → `pnpm changeset`.
- Code style is oxfmt's: no semicolons, single quotes, no bracket spacing, no trailing commas, `arrowParens: avoid`, imports sorted type → `node:` → external → internal → relative. Don't hand-match it — prek formats and lints on commit.

## Layout

- `src/deploy/`, `src/workers/`, `src/delete/` — entry points (`index.ts` → `main.ts`), bundled to `dist/` and run by `action.yml` / `workers/action.yml` / `delete/action.yml`.
- `src/common/` — shared Effect services and logic: `github/`, `cloudflare/`, inputs, batch delete.
- `docs/architecture.md` — mermaid diagrams of the module map, layers, deploy and delete flows, and an index of every `src/` module. Read it before changing a flow.
- `__tests__/` mirrors `src/` with `.test.ts` files; `__fixtures__/` is hand-maintained test data; `input-keys.ts` names every action input.
- `bin/` — dev scripts (codegen, payload download, version sync). `example/`, `example-workers/` — the demos this repo's workflows deploy (see Cloudflare projects). `schema/github/` — GitHub GraphQL SDL, refreshed weekly.
- `skills/github-actions-cloudflare-pages/` — the agent skill published with the action (kept in its archive, see the docs rule); `.agents/skills/` — third-party skills, pinned by `skills-lock.json`.

## Cloudflare projects

The live demos this repo's workflows deploy. Both are named `github-actions-cloudflare-pages-example`, in the account in the `CLOUDFLARE_ACCOUNT_ID` repository variable (`gh variable list`):

| Product | Source                                                                  | Production URL                                                       | GitHub environments                     |
| ------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------- |
| Pages   | `example/` (static `dist/` + `functions/`)                              | <https://github-actions-cloudflare-pages-example.pages.dev>          | `preview`, `production`                 |
| Workers | `example-workers/wrangler.jsonc` (assets: `example/dist`, no functions) | <https://github-actions-cloudflare-pages-example.unlike.workers.dev> | `preview-workers`, `production-workers` |

- Everything else in that account is unrelated to this repo: don't change or delete it.
- Traffic is in the GraphQL Analytics API: account-level `httpRequestsAdaptiveGroups`, filtered by `clientRequestHttpHost_like: "%github-actions-cloudflare-pages-example%"` to include previews and ports (a 7-day window works; counts are sampled). Filter `requestSource: "eyeball"` for real visits; the 504s from `edgeWorkerCacheAPI` and `earlyHintsCache` are Cloudflare's internal cache lookups.
- Scanner probes (`/.env`, `/.git/config`) are normal and harmless here. A custom domain's firewall rules can't cover the `pages.dev` or `workers.dev` URLs.

<!-- BEGIN @tanstack/oracles (template 4) -->

## Oracle tests

This repository tests its design with `@tanstack/oracles`. An oracle
captures the code's design as laws and enforces them against an independent
model. Work oracle first, production second.

**Who owns what.** The laws belong to the people who maintain this
repository: what the code promises, the authority for each promise, and its
limits. Propose a law, but do not adopt or change one without their
approval. The production code that the oracles own is yours. Whenever you
change it, do a good job, not a minimal or lazy one: the fast, small,
elegant version, as an optimizing compiler for the oracle would write it.
Anything that keeps every oracle passing is allowed, so a big refactor is
fine when it makes the code better; the oracle is the review. Keep it in
proportion to the task: improve the code the work touches, and when you see
a larger win elsewhere, offer it instead of turning the task into a long
optimization project.

**How the work goes.**

- **Probe first.** Before you propose anything, call the real code with
  small scripts and show what they print. Every law and every finding comes
  with a probe that can be rerun.
- **Propose the laws, then build only the approved ones.** Each law is a
  "For every …" sentence with where its promise is written: the docs, a
  test, or a maintainer's decision. A question nobody has decided is fine:
  state it as a limit.
- **Red first, like TDD, but the oracle goes red.** A bug becomes a law and
  a history that fail on the unchanged code. Then fix production at once,
  and show the run going green.
- **Never weaken or quarantine an oracle:** no skip, no `test.fails`, no
  loosened expectation, no switch that turns a check off.
- **Build the strongest model the laws need.** Compare every observable
  result they speak about. The model states the rule a user relies on,
  never the code's algorithm, even when the docs describe that algorithm.
  Give each law a calibration: a wrong answer the check must reject.
- **Run the oracles only through the gap check, never Vitest alone.** It
  prints each test file's result first, then each gap as it is judged, and
  ends with one `oracle-gaps: done` line. A run
  can take minutes: start it in the background with output to a log at a
  path of its own (never a fixed path under `/tmp`), and read the new lines
  every few seconds, acting on a failure first. Stop a
  run only by the process ID you recorded, never by name.
- **Green is not done.** A gap is a change to the owned code that no law
  notices. There are no equivalent mutants: never call one equivalent.
  Widen the histories or the check until the oracle sees it, and keep going
  until a bug or a design question turns up.
- **Report classes of bugs:** the rule broken, and the measured share of
  generated inputs that break it. Never call one minor.

**Skills.**

- To explore an area of the code (or the whole repository), find where an
  oracle would help, or propose a new one, read
  `node_modules/@tanstack/oracles/skills/oracles-explore/SKILL.md` in full
  and follow it.
- Before you create or change an oracle, or change production code that an
  oracle owns, read `node_modules/@tanstack/oracles/skills/oracles-design/SKILL.md`
  in full and follow it.
- Before you review oracle work, read
  `node_modules/@tanstack/oracles/skills/oracles-review/SKILL.md` in full.
- Before you act on review findings, read
  `node_modules/@tanstack/oracles/skills/oracles-evaluate-review/SKILL.md` in
  full.
- Lint: not available here (`@tanstack/eslint-plugin-oracles` needs
  typescript-eslint, which does not support TypeScript 7). `pnpm run lint`
  still applies this repository's own rules to oracle files.
- Typecheck each oracle file after you edit it (Vitest strips types without
  checking them): `pnpm run tsc:check`.
- Oracle files: `__tests__/**/*.oracle.ts` (config `vitest.oracle.config.ts`).
  Gap check: `pnpm run test:oracle:gaps` (add `--seed 1` for a repeatable run).

<!-- END @tanstack/oracles -->

`pnpm run test:oracle` runs the oracles with Vitest alone: it's the quick pass in `pnpm run all` and CI. When you change an oracle or code one owns, run the gap check too: `pnpm run test:oracle:gaps`.

The oracle skills are installed by pnpm (`permissions` in `pnpm-workspace.yaml`): each install links `pnpm-@tanstack+oracles-*` into `.claude/skills/` and `.agents/skills/`, git-ignored. Don't write pointer skills for them, even when `oracles-setup` offers to.

## Effect

- Effect **v4** (`effect/Schema`, `effect/Config`, `effect/Result`) — never v3 APIs.
- Before writing Effect code, read `node_modules/effect/AGENTS.md` completely and follow its links.
- Treat the installed package as the source of truth for idiomatic usage and APIs; prefer it over web search or recall: `node_modules/effect/src/` (TypeScript source of the exact installed version), `node_modules/effect/ai-docs/` (worked examples by topic) and `node_modules/@effect/vitest/src/`.

## Path-scoped rules

These load automatically when you read a matching file. If one hasn't loaded — e.g. in a subagent, or before you've opened a matching file — read it directly.

| Rule                                             | Loads for                                                                                                           | Covers                                                                                                       |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| [graphql.md](rules/graphql.md)                   | `src/**/*.graphql`, `bin/**/*.graphql`, `graphql.config.ts`, `__generated__/gql/`                                   | Writing operations, codegen, mocks                                                                           |
| [effect.md](rules/effect.md)                     | `src/**/*.ts`, `__tests__/**/*.ts`                                                                                  | Services and layers, entry points, errors, inputs, secrets, polling, summaries, lint                         |
| [action-runtime.md](rules/action-runtime.md)     | `src/**`, `action.yml`, `*/action.yml`, `input-keys.ts`, `bin/codegen/cloudflare.ts`                                | Deploy/delete flows, GitHub and Cloudflare clients, adding inputs and Cloudflare endpoints                   |
| [wrangler-upgrade.md](rules/wrangler-upgrade.md) | `__generated__/cloudflare/`, `src/common/inputs.ts`, `src/common/cloudflare/**/wrangler.ts`, `bin/sync-versions.ts` | Checking a wrangler bump for improvements: release notes, type diff, bundle checks, verdicts already reached |
| [testing.md](rules/testing.md)                   | `__tests__/**`, `**/__mocks__/**`, vitest config                                                                    | Helpers, Effect tests, mocks, wrangler, snapshots                                                            |
| [tooling.md](rules/tooling.md)                   | `package.json`, TS/lint/format/bundler config, `bin/**`, `.claude/` config, `.devcontainer/**`                      | Dependencies, TypeScript 7, `@effect/tsgo`, scripts, bundling, hooks, debugging                              |
| [workflows.md](rules/workflows.md)               | `.github/**`                                                                                                        | CI, release, Dependabot, workflow hygiene, signed bot commits                                                |
| [tiger-style.md](rules/tiger-style.md)           | `src/**/*.ts`, `bin/**/*.ts`, `__tests__/**/*.ts`, `.oxlintrc.json`                                                 | Function size, bounds, assertions, explicit errors, naming, and the lint rules behind them                   |
| [docs.md](rules/docs.md)                         | READMEs, `CONTRIBUTING.md`, `docs/**`, `action.yml`, workflow templates, `skills/**`, `.claude/**/*.md`             | User and contributor docs, the architecture diagrams, Markdown gotchas, maintaining these instructions       |

Record new learnings where they apply: session-wide rules here, path-specific ones in the matching rule.
