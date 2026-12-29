---
name: github-actions-cloudflare-pages
description: Set up the andykenward/github-actions-cloudflare-pages GitHub Action to deploy a site to Cloudflare Pages — production deploys from the default branch, preview deploys with a pull request comment, cleanup with its delete action, and Cloudflare Workers deploys with its workers action. Use when adding, fixing or reviewing a GitHub Actions workflow that deploys to Cloudflare Pages or Workers with this action.
---

# Deploy to Cloudflare Pages with andykenward/github-actions-cloudflare-pages

Full docs: [README](https://github.com/andykenward/github-actions-cloudflare-pages#readme) · [delete action](https://github.com/andykenward/github-actions-cloudflare-pages/blob/main/delete/README.md) · [action.yml](https://github.com/andykenward/github-actions-cloudflare-pages/blob/main/action.yml)

## 1. Learn the project

- The build command and its output directory → `directory`. If Pages Functions live in a subfolder (`functions/` not at the repo root), that folder → `working-directory`, and `directory` is relative to it.
- The default branch → the production branch.
- Whether the user needs this action at all. If they only want a preview URL comment on each pull request and production deploys on merge, with no GitHub Actions workflow, Cloudflare's own Git integration (Workers Builds, or Pages) does that — say so and ask. This action is for deploys as a workflow step, GitHub Deployment records, the URL as a step output, and cleanup. See [This action or Cloudflare's Git integration?](https://github.com/andykenward/github-actions-cloudflare-pages#this-action-or-cloudflares-git-integration).
- Whether pull requests come from forks. Deploying those is not supported (step 3).
- The Cloudflare account ID and Pages project name — ask the user if they aren't in the repo.

## 2. Do the steps outside the workflow file

These can't be expressed in YAML. Run them, or ask the user to — they need admin access to the repository:

```sh
# Only if there is no Pages project yet.
npx wrangler pages project create <project-name> --production-branch <default-branch>

# The token needs the "Cloudflare Pages: Edit" permission. gh prompts for it —
# never ask the user to paste the token into the conversation.
gh secret set CLOUDFLARE_API_TOKEN
gh variable set CLOUDFLARE_ACCOUNT_ID --body "<account-id>"
gh variable set CLOUDFLARE_PROJECT_NAME --body "<project-name>"

# The action can't create GitHub Environments, and a missing one fails the run.
gh api --method PUT "repos/{owner}/{repo}/environments/production"
gh api --method PUT "repos/{owner}/{repo}/environments/preview"
```

## 3. Write the workflow

Save as `.github/workflows/cloudflare-pages.yml`. Replace `main` with the default branch (in `on:` and in `github-environment`), add the build steps, and set `directory`:

```yaml
name: Cloudflare Pages Deploy
on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

# A newer commit cancels a pull request's running deploy. Production deploys queue.
concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

permissions: {}

jobs:
  deploy:
    # Not for a pull request from a fork, which is not supported.
    if: ${{ github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository }}
    runs-on: ubuntu-latest
    timeout-minutes: 15 # The action waits up to 10 minutes for Cloudflare.
    permissions:
      actions: read # Only required for a private repo.
      contents: read
      deployments: write
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      # Install dependencies and build the site here, e.g. `npm ci && npm run build`.
      - name: Deploy to Cloudflare Pages
        uses: andykenward/github-actions-cloudflare-pages@698addb59e9c3dde2f2956db17a2356d2dd7ccc9 #v3.7.1
        with:
          cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          cloudflare-account-id: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}
          cloudflare-project-name: ${{ vars.CLOUDFLARE_PROJECT_NAME }}
          directory: dist
          github-token: ${{ secrets.GITHUB_TOKEN }}
          github-environment: ${{ (github.ref == 'refs/heads/main' && 'production') || 'preview' }}
```

**Pull requests from forks**: not supported, because it would run a stranger's code with the Cloudflare API token. Fork runs get no secrets, so keep the job's `if:`, which skips them. Never work around that with `workflow_run` or `pull_request_target`, even if asked for fork previews: explain [why](https://github.com/andykenward/github-actions-cloudflare-pages#pull-requests-from-forks) instead. A `workflow_run` deploy of the repository's own pull requests needs the whole `if:` of the README's [example](https://github.com/andykenward/github-actions-cloudflare-pages#deploy-after-another-workflow-with-workflow_run): `head_repository` keeps forks out, and `event == 'pull_request'` keeps a push to `main` from deploying to production.

**Cleanup**: to delete a pull request's preview deployments when it closes, add a second workflow:

```yaml
name: Cloudflare Pages Delete
on:
  pull_request:
    types: [closed]
    branches: [main]

permissions: {}

jobs:
  delete:
    # Not for a pull request from a fork: it has no deployments, and no secrets.
    if: ${{ github.event.pull_request.head.repo.full_name == github.repository }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      actions: read # Only required for a private repo.
      contents: read
      deployments: write
      pull-requests: write
    steps:
      - uses: andykenward/github-actions-cloudflare-pages/delete@698addb59e9c3dde2f2956db17a2356d2dd7ccc9 #v3.7.1
        with:
          cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

## Cloudflare Workers instead of Pages

If the project deploys a Worker (it has a `wrangler.jsonc`, `wrangler.json` or `wrangler.toml` with `main` or `assets`, and no Pages project), use the [workers action](https://github.com/andykenward/github-actions-cloudflare-pages/blob/main/workers/README.md) instead, starting from its quick start. It differs from the Pages one:

- It takes no `directory` or `cloudflare-project-name`: Wrangler reads the Worker and its assets from the config file in `working-directory`. That config needs `previews: {}`, and `preview_urls: true` or a custom domain with `previews_enabled: true`.
- The token needs **Workers Scripts: Edit**.
- `cloudflare-environment` (`production` or `preview`) decides the Cloudflare side, not the branch. Set it and `github-environment` from one expression.
- A Preview is named after the branch, and names allow only letters, digits and `- _ / . + =`. For branches like Dependabot's `dependabot/npm_and_yarn/@types/node`, set `branch` or skip the deploy.
- The same delete workflow cleans up Workers previews. Production deployments stay on Cloudflare; only their GitHub Deployments are deleted.

## Rules

- Keep `uses:` pinned to a full commit SHA with its `#vX.Y.Z` comment. To upgrade, find the latest release with `gh release view --repo andykenward/github-actions-cloudflare-pages --json tagName`, then its commit with `gh api repos/andykenward/github-actions-cloudflare-pages/commits/<tag> --jq .sha`.
- Trigger only on `push`, `pull_request`, `workflow_dispatch` or `workflow_run` — any other event fails the step.
- Never deploy a pull request from a fork. An existing `workflow_run` or `pull_request_target` deploy without a check for forks is a security problem: tell the user.
- For `workflow_run`, the step fails when no pull request matches, unless a push started the triggering run and its branch has no pull request (it then deploys only if the run's commit is still the branch's newest): set `pr-number` (which turns off the check for an out-of-date run), or use `push` if a comment isn't wanted. A `workflow_dispatch` with no open pull request on its branch deploys without a comment.
- Never let a production deploy be cancelled: it can already be live. Keep the `concurrency` group, with `cancel-in-progress` only for `pull_request` as in the example; for a Worker, set `cloudflare-worker-name` too, so a cancelled run can find its Preview. For `workflow_run`, group by `head_repository` and `head_branch` without `cancel-in-progress`, as [the README explains](https://github.com/andykenward/github-actions-cloudflare-pages#queue-production-deploys-cancel-outdated-previews).
- Use only `github-environment` names that exist, and keep `timeout-minutes` at 15 or more.
- Cloudflare decides production vs preview from the branch, not from `github-environment` — the project's production branch must be the one mapped to `production`.

## Verify

After the first run (`gh run watch`), check:

- the step's `url` output and the job summary;
- the pull request comment, for pull request runs;
- a new deployment in the repository's Environments (`gh api "repos/{owner}/{repo}/deployments" --jq '.[0]'`).

## Troubleshooting

A failed, canceled or skipped Cloudflare build fails the step with `Create Deployment: the Cloudflare Pages build failed. Build log: <url>` — open that link for Cloudflare's build output. The full list of messages is in the [README](https://github.com/andykenward/github-actions-cloudflare-pages#troubleshooting).

| Log message                                                                                           | Fix                                                                                                                |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `Input required and not supplied: <input>`                                                            | Set the input. On a fork's `pull_request` run secrets are empty — skip the job for forks.                          |
| `GitHub Environment: Not created for <name>`                                                          | Create the environment (step 2), or fix the `github-environment` expression.                                       |
| `GitHub Action event name '<name>' not supported.`                                                    | Trigger on `push`, `pull_request`, `workflow_dispatch` or `workflow_run`.                                          |
| `Deploying a commit from a fork is not supported: its code would run with your Cloudflare API token.` | The run's commit is in a fork — skip the job for forks.                                                            |
| `No pull request found in workflow_run event matching head branch and sha`                            | A branch with no pull request — pass `pr-number`. If its pull request has newer commits, let the newer run deploy. |
| `This workflow_run is out of date: branch '<name>' is no longer at commit <sha>. …`                   | The branch has newer commits: let the newest commit's run deploy, or start one with `workflow_dispatch`.           |
| `… waiting for the deploy stage to complete`                                                          | Cloudflare didn't finish within 10 minutes — check the build in the Cloudflare dashboard.                          |
| `Cloudflare answered with deployment <id>, not <id>.`                                                 | Cloudflare returned another deployment than Wrangler reported — re-run the job.                                    |
| `Wrangler: timed out after 30m`                                                                       | The upload ran for 30 minutes — check `directory` isn't far larger than intended.                                  |
| The job is cancelled at its time limit                                                                | Raise `timeout-minutes` to cover earlier steps, the upload and the 10-minute wait.                                 |
