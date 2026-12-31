---
paths:
  - 'README.md'
  - 'delete/README.md'
  - 'workers/README.md'
  - 'CONTRIBUTING.md'
  - 'docs/**'
  - 'action.yml'
  - 'delete/action.yml'
  - 'workers/action.yml'
  - '.github/workflow-templates/**'
  - 'skills/**'
  - '.claude/**/*.md'
---

# Docs and instructions

## User docs

- `README.md` documents the deploy action; `workers/README.md` the workers action; `delete/README.md` the delete action. Adding, changing or removing an input or output — or any user-visible behavior — means updating the matching Inputs/Outputs table and examples.
- Keep the input and output descriptions in `action.yml` / `workers/action.yml` / `delete/action.yml` in step with the README tables — agents and the Marketplace read `action.yml` first. Don't hardcode the default Wrangler version there: `bin/sync-versions.ts` only updates `src/common/inputs.ts`.
- Never hand-edit the pinned `andykenward/...@<sha> #vX.Y.Z` refs — `bin/sync-readme-versions.ts` (`pnpm run sync:readme`) maintains them. A new file with pinned refs goes in both its `files` list and the `add-paths` of `.github/workflows/sync-readme-versions.yml`.
- `skills/github-actions-cloudflare-pages/SKILL.md` is the installable skill for agents setting the action up in other projects (`npx skills add andykenward/github-actions-cloudflare-pages`). Keep it in step with the README's setup, examples and error messages, and link to docs with absolute GitHub URLs — it's installed outside this repo. It must stay the only skill under `skills/`: the `skills` CLI searches the whole repo when it finds none there. Check what it discovers with `pnpm exec skills add . --list`.
- `CONTRIBUTING.md` is for contributors: setup, commands, and the pull request checklist; `docs/architecture.md` is the contributor-facing map of `src/`. Keep its checklist in step with `.claude/CLAUDE.md` ("Before you finish"). Keep contributor material out of the READMEs.
- Facts the docs must get right:
  - GitHub Environments must be created manually — the action can't create them (that needs `administration:write`).
  - With `GITHUB_TOKEN`, grant `contents: read`, `deployments: write`, `pull-requests: write`, plus `actions: read` for private repos.
  - Supported events: `push`, `pull_request`, `workflow_dispatch`, `workflow_run`.
  - A failed, canceled or skipped Cloudflare build fails the step, as does one still running after 10 minutes, or an upload still running after 30. The outputs and job summary are written first; no pull request comment or GitHub Deployment is created.
  - The delete action deletes at most 200 deployments per run (oldest first), sends GitHub's deletions one at a time a second apart (30 s for a reply; a rate limit, or three in a row without a reply, stops the run), and lists at most 100 pages of 100.
  - The README's Troubleshooting table quotes the actions' exact error messages. Changing a message in `src/` means updating that table, `workers/README.md`'s, `delete/README.md`'s, and the skill's.
  - A deploy job's `timeout-minutes` must exceed the steps before the action, the upload and the 10-minute polling ceiling, or the runner kills the job before the action can report. Agents copy examples verbatim.
  - Deploy examples have a `concurrency` group by `github.ref`, never `github.run_id` (unique per run, so nothing queues), and `cancel-in-progress` only for `pull_request`: the action records what a cancelled preview left, but a cancelled production deploy can already be live. For `workflow_run`, group by the triggering run's repository and branch, without `cancel-in-progress`: a run whose CI failed deploys nothing but would still cancel a good deploy.
  - The deployment payload embeds Cloudflare metadata so the delete action can find deployments (`src/common/github/deployment/types.ts`).
- **Fork pull requests are not supported** (Andy Kenward, 2026-12-22): never document or suggest deploying one, through `workflow_run`, `pull_request_target`, or a PR number handed over as an artifact. Those runs hold the secrets, and `npx` runs whatever `node_modules/wrangler` or `.npmrc` the checkout has, with the Cloudflare token in its environment. Every `workflow_run` example keeps the `head_repository.full_name == github.repository` check. `github.event.workflow_run.pull_requests` is empty for a run from a fork, but can list pull requests that merge this repository's branch into someone's fork, numbered in that fork.

## Architecture diagrams (`docs/architecture.md`)

- It is the map of `src/`: mermaid diagrams and a module index. Update it in the same change as the code — a diagram that lags is worse than none.
- Which diagram a change touches: a module added, moved or removed → **Module map** and the **Module index** row; a `Context.Service` or layer → **Layers and services**; `runDeploy` or the Pages deploy step → **Deploy**; `runAction`'s signals, `recordStopped`, `reportThroughCancel`, `trackCreatedDeployment` or `KILL_GRACE_MILLISECONDS` → the cancelled-run diagram under **Deploy**; `createWorkersDeployment` → **Workers deploy step**; `statusCloudflareDeployment` or its bounds → **Deployment polling**; `pullRequestToComment` → **Pull request to comment on**; `run` in `src/delete/main.ts` or `batchDelete` → **Delete**; `deleteWorkersDeployment` → **Workers delete**; `CloudflareApiError` reasons → **Cloudflare error reasons**.
- Nothing checks the doc against the code — it is yours to update. Before finishing a change that adds, renames or removes a `src/` module or a `Context.Service`, grep the doc for the old and new names: the diagrams name modules as `common/…`, `deploy/…`, `delete/…` and the index as `src/…`.
- Label a node with the function and its path (`common/deploy.ts<br/>runDeploy`), quote every label (`id["…"]`), and state bounds as numbers (1s, 10 min, 500) so a changed constant is a visible diff. Avoid `;` in sequence-diagram messages and `end` as a node id.
- The **Module index** is the one place that says what each `src/` module holds and which action uses it. Don't repeat that in a header comment at the top of the file (see Comments in `tiger-style.md`).
- GitHub and the VS Code Markdown preview render mermaid; check a changed diagram draws before pushing.

## Markdown

- Wrap `__dunder__` path tokens in backticks — ``[`__generated__/`](__generated__/)`` — or the formatter reads `__x__` as bold and mangles the link text and target.

## These instructions (`.claude/CLAUDE.md`, `.claude/rules/`)

- `CLAUDE.md` loads every session: keep it under 200 lines and limited to session-wide rules. Put anything that matters for only part of the codebase in a rule here, with `paths:` frontmatter.
- Write imperative, specific bullets with repo-root paths, and a short reason when a rule isn't obvious. Don't restate what the code shows or what another file already says.
- A procedure for an occasional task (reviewing a wrangler upgrade) gets its own rule with narrow `paths:`, not a section in a rule that loads for all of `src/**` — that would put it in context for every source edit. When its paths may not be opened during the task, add a one-line trigger to `CLAUDE.md` ("Before you finish") pointing at it.
- Trial a new procedure rule before committing it: hand a fresh subagent only the rule and a real case as a dry run (no tracked-file changes), and ask where it had to guess. The first trial of `wrangler-upgrade.md` found a command that returned nothing after its own previous step, a placeholder left in a command, and a check against a README statement that didn't exist — none visible to the author.
- Adding, renaming or re-scoping a rule → update the rules table in `CLAUDE.md`.
- The `claude-md-improver` skill audits `CLAUDE.md` files only and doesn't know `.claude/rules/`: when it proposes an addition that matters for part of the codebase, put it in the matching rule instead.
- Keep a step to its action. Rejected approaches and dated verdicts go in an "already tried" / "already checked" section at the end of the rule (`wrangler-upgrade.md`, `action-runtime.md`), so the step reads as one thing to do and the history is found when someone proposes it again.
- `prek.toml` excludes `.claude/`, so these files are never formatted on commit — run `pnpm exec oxfmt --write .claude/CLAUDE.md .claude/rules/*.md` after editing them.
