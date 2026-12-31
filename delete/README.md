# andykenward/github-actions-cloudflare-pages/delete

Delete the deployments that [`andykenward/github-actions-cloudflare-pages`](../README.md) and its [`/workers`](../workers/README.md) action made for a branch or pull request: on Cloudflare, as [GitHub Deployments][GitHub Deployment], and their pull request comments. Run it when a [pull request] closes, or on `main` to keep only the latest few.

> [!IMPORTANT]
> This action can only delete deployments and comments created by [`andykenward/github-actions-cloudflare-pages`](../README.md) — it relies on a specific payload stored in the GitHub deployment. Deployments another tool made on the same branch (GitHub Pages, Vercel) are skipped: never deleted, and never counted toward `keep-latest`. Use v3.7.0 or newer before adding `/workers`: older versions fail on Workers deployments.

## What it deletes

| Deployment         | On Cloudflare                                                                                                                                                                                                                                                                                                                                                                                                                             | On GitHub                       |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Pages              | The deployment.                                                                                                                                                                                                                                                                                                                                                                                                                           | The Deployment and its comment. |
| Workers preview    | The deployment. Cloudflare won't delete a Preview's latest deployment alone, so for that one the whole Preview goes — when this run deletes every deployment in it, or always with `keep-latest: 0` and no `github-environment`, taking any deployment GitHub has no record of and any another branch made there through the `branch` input. Otherwise a Preview that holds a deployment this run doesn't delete is kept, with a warning. | The Deployment and its comment. |
| Workers production | Nothing. Deleting it would change nothing you can see: the dashboard lists the Worker's versions, which Cloudflare has no way to delete, and you roll back to a version, not a deployment.                                                                                                                                                                                                                                                | The Deployment and its comment. |

```mermaid
flowchart TD
  list["List the GitHub Deployments<br/>for the branch"] --> keep["Skip other tools' deployments,<br/>and the newest keep-latest<br/>of each product in each environment"]
  keep --> each["For each, 5 at a time"]
  each --> cloudflare["Delete it on Cloudflare<br/>(already gone counts as deleted)"]
  cloudflare -- "deleted" --> github["Mark it INACTIVE, then delete<br/>the GitHub Deployment and comment<br/>(already gone counts as deleted),<br/>one at a time, 1s apart"]
  cloudflare -- "failed" --> failed["Row fails, the rest carry on"]
  github -- "Deployment still there,<br/>or no reply in 30s" --> failed
  github -- "Rate limited, or no reply<br/>three times in a row" --> stopped["Its row and every row<br/>not deleted yet fail"]
  stopped --> summary
  github -- "Deployment gone" --> summary["Job summary of every row"]
  failed --> summary
  summary --> result{"Any row failed?"}
  result -- "yes" --> fail(["Step fails"])
  result -- "no" --> pass(["Step passes"])
```

A run deletes at most 200 deployments, oldest first. With more, it warns and the next run continues. GitHub's side of each deletion runs one at a time, a second apart, as GitHub asks of clients to stay under its [secondary rate limit](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api#secondary-rate-limits), so 200 take about 3.5 to 4.5 minutes. Keep the job's `timeout-minutes` at 10 or more. A deletion GitHub doesn't answer within 30 seconds fails its row, and the rest carry on. If GitHub answers with a rate limit, or doesn't answer three deletions in a row, the run stops, the rows it didn't get to fail, and a re-run deletes them.

## Quick start

Run this on `pull_request: closed` to clean up a PR's preview deployments when it's closed or merged (this mirrors the official template in [.github/workflow-templates/delete.yml](../.github/workflow-templates/delete.yml)):

```yaml
name: Cloudflare Pages Delete
on:
  pull_request:
    types: [closed]
    branches: [main]

# Deny all permissions by default; grant only what each job needs.
permissions: {}

jobs:
  delete:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      actions: read # Only required for a private repo.
      contents: read
      deployments: write
      pull-requests: write
    steps:
      - name: Delete Cloudflare Pages deployment
        uses: andykenward/github-actions-cloudflare-pages/delete@abfbb3fea54ffd3462919eb4318da73d700eedcb #v4.0.0
        with:
          cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

Which deployments a run deletes depends on its event:

- **`pull_request`, `workflow_run`:** those of the pull request's or triggering run's branch. If its commit is in a fork, it deletes nothing and warns: the fork chooses its branch's name, so it could name one of yours.
- **`delete`, or a `push` that deletes a branch:** those of the deleted branch, read from the event payload.
- **Any other `push`, `create`, `workflow_dispatch`:** those of the branch the run is on.
- **A tag, on any of these:** none, with a warning. GitHub lists a tag's deployments together with those of a branch of the same name.
- **Any other event** (`schedule`, `pull_request_target`, `release`, …): the step fails.

## Keep only the latest on `main`

Production deploys on `main` are never deleted by a pull request closing. To keep just the newest few, run the action after each deploy with `keep-latest` — for example, as a second job in your deploy workflow:

```yaml
cleanup:
  needs: deploy
  if: github.ref == 'refs/heads/main'
  runs-on: ubuntu-latest
  timeout-minutes: 10
  permissions:
    actions: read # Only required for a private repo.
    contents: read
    deployments: write
    pull-requests: write
  steps:
    - uses: andykenward/github-actions-cloudflare-pages/delete@abfbb3fea54ffd3462919eb4318da73d700eedcb #v4.0.0
      with:
        cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
        github-token: ${{ secrets.GITHUB_TOKEN }}
        github-environment: production
        keep-latest: 2
```

`keep-latest` counts each Cloudflare product in each GitHub Environment separately, so a site running both Pages and Workers keeps the newest 2 of each, and a preview recorded on `main` (for example by a run on `main` that deploys to a preview environment) never pushes out a production deployment. Environment names are compared ignoring case, as GitHub does, so `Production` and `production` count as one. A deployment GitHub lists twice — a deploy landing while the action pages through the list — is counted and deleted once.

## Permissions

When using the workflow's built-in [`GITHUB_TOKEN`] for the `github-token` input, grant these [permissions]:

```yaml
permissions:
  actions: read # Only required for a private GitHub repo.
  contents: read
  deployments: write
  pull-requests: write
```

## Inputs

| Input                  | Required | Default | Description                                                                                                                                                                                                                                                                                                        |
| ---------------------- | -------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cloudflare-api-token` | yes      | —       | Cloudflare API token with the **Cloudflare Pages: Edit** permission for Pages deployments, and **Workers Scripts: Edit** for Workers ones. Masked in logs, even when it doesn't come from `secrets`.                                                                                                               |
| `github-token`         | yes      | —       | GitHub token with the [required permissions](#permissions). Masked in logs, even when it doesn't come from `secrets`.                                                                                                                                                                                              |
| `github-environment`   | no       | —       | GitHub environment to delete deployments from. Leave undefined to delete all deployments referencing the current branch or pull_request.                                                                                                                                                                           |
| `keep-latest`          | no       | `0`     | Number of the newest deployments of each Cloudflare product (Pages, Workers) in each GitHub Environment to keep, up to 10000. `0` deletes them all; a negative or larger number fails the step, and so does a value that is set but empty or only whitespace (such as an unset variable), rather than meaning `0`. |
| `cloudflare-product`   | no       | —       | `pages` or `workers` to delete only that product's deployments. Leave undefined, or empty, to delete both.                                                                                                                                                                                                         |

A run deletes at most 200 deployments, oldest first, a second apart on GitHub; with more, it warns and the next run continues. It lists at most 10 000 from GitHub; with more, the step fails before deleting anything, so set `github-environment` to list fewer.

## Troubleshooting

| Message                                                                                                                           | Cause and fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `delete - <n> of <total> deployments failed to delete; see the job summary for details`                                           | Some deletions failed. The job summary's Error column says why for each one — see the rows below.                                                                                                                                                                                                                                                                                                                                                                                                      |
| `Deleting Cloudflare deployment failed` (in the job summary)                                                                      | Cloudflare refused the deletion. Check `cloudflare-api-token` has **Cloudflare Pages: Edit** (Pages rows) or **Workers Scripts: Edit** (Workers rows) on the account.                                                                                                                                                                                                                                                                                                                                  |
| `Still on GitHub: the deployment: …` or `Still on GitHub: the deployment and its comment: …` (in the job summary)                 | A ❌ row. The deployment is gone from Cloudflare, but GitHub refused to delete its record, or ran nothing (e.g. a rate limit). The end of the message is GitHub's reason. Check `github-token` has `deployments: write`, then re-run the workflow.                                                                                                                                                                                                                                                     |
| `GitHub did not reply within 30s; re-run to delete what is left` (in the job summary)                                             | A ❌ row. The deployment is gone from Cloudflare, but GitHub never answered the request to delete its record, so it may or may not be gone. The run carried on with the others. Re-run the workflow.                                                                                                                                                                                                                                                                                                   |
| `Not tried on GitHub, which was rate limiting or not replying; wait a few minutes, then re-run to delete it` (in the job summary) | A ❌ row. GitHub answered an earlier deletion with a rate limit, or didn't answer three in a row, so the run stopped. This deployment is still on GitHub; it may already be gone from Cloudflare, which counts as deleted when you re-run. Wait a few minutes, then re-run the workflow.                                                                                                                                                                                                               |
| `Still on GitHub: the comment: …` (in the job summary)                                                                            | A ✅ row, and the step doesn't fail for it: the deployment is gone, but its pull request comment is still there. Delete the comment by hand: a re-run can't find it, because the GitHub Deployment that recorded it is gone. To delete the next ones, check `github-token` has `pull-requests: write`.                                                                                                                                                                                                 |
| `The comment is already gone, or github-token can't see it: …` (in the job summary)                                               | GitHub can't find the pull request comment, and gives the same answer for one it deleted and one the token can't see. It doesn't fail the row. If the comment is still on the pull request, delete it by hand and give `github-token` `pull-requests: write`.                                                                                                                                                                                                                                          |
| `delete - '<name>' is a tag: GitHub lists its deployments with those of a branch of the same name, so none are deleted`           | A warning, not a failure: the run is about a tag (pushed, created, deleted or dispatched). GitHub's deployment list can't tell a tag's deployments from those of a branch with the same name, so none are listed or deleted. Delete a tag's deployments by hand from the repository's Deployments page.                                                                                                                                                                                                |
| `delete - the run's commit is in a fork, whose branch '<name>' is not this repository's, so no deployments are deleted`           | A warning, not a failure: a `pull_request` or `workflow_run` for a pull request from a fork, or from a repository that was deleted. The fork chooses its branch's name, so it can match one of yours.                                                                                                                                                                                                                                                                                                  |
| `Input required and not supplied: keep-latest`                                                                                    | `keep-latest` was given an empty or whitespace-only value, often from a variable that isn't set. Omit the input for `0`, or set it to a number.                                                                                                                                                                                                                                                                                                                                                        |
| `delete - Skipping <n> deployments whose payload looks like the deploy actions' but isn't valid: <ids>`                           | A warning, not a failure, naming the first 10 (newest first), then `, …`: these deployments' payload has this action's shape but doesn't decode, records an empty Cloudflare id or name, has a key in `cloudflare` that its product doesn't write, or pairs a `cloudflare` with a legacy `cloudflareId` (edited by hand, or written by a release this one can't read). They're kept and don't count toward `keep-latest`. Delete them by hand from the repository's Deployments page if they're stale. |
| `Cloudflare Workers Preview <id> kept: it has deployments this run doesn't delete, so its latest, <id>, stays on Cloudflare`      | A warning, not a failure: the Preview holds a deployment this run doesn't delete (one of the newest, another environment's, another branch's through the `branch` input, or one GitHub has no record of). Its GitHub Deployment is still deleted. `keep-latest: 0` without `github-environment` deletes the whole Preview.                                                                                                                                                                             |
| `delete - Deleting the oldest 200 of <n> deployments; re-run to delete the rest`                                                  | A warning, not a failure: more than 200 deployments were due. Re-run until it stops.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `GitHub API listing <path> still had pages after 100; narrow the query`                                                           | More than 10 000 deployments reference the branch. Set `github-environment` to list fewer, or delete some by hand.                                                                                                                                                                                                                                                                                                                                                                                     |

Errors about inputs or the GitHub API read the same as the deploy action's — see its [Troubleshooting](../README.md#troubleshooting).

## Migrating from Pages to Workers

To move a site from Pages to [`/workers`](../workers/README.md):

1. **Upgrade `/delete`** to v3.7.0 or newer before, or in the same change as, adding `/workers`.
2. **Run both** deploy actions until the Worker serves everything. Closed pull requests have their Pages and Workers deployments deleted in one run.
3. **Remove the Pages step**, then clean up the Pages deployments once with a manually run workflow:

```yaml
name: Delete Cloudflare Pages deployments
on: workflow_dispatch

permissions: {}

jobs:
  delete:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      actions: read # Only required for a private repo.
      contents: read
      deployments: write
      pull-requests: write
    steps:
      - uses: andykenward/github-actions-cloudflare-pages/delete@abfbb3fea54ffd3462919eb4318da73d700eedcb #v4.0.0
        with:
          cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
          cloudflare-product: pages
```

Run it from the default branch, and again from any branch that still has Pages deployments. If you've already deleted the Pages project, its deployments still go from GitHub: Cloudflare's "project not found" counts as already deleted. The exception is a deployment so old that its payload doesn't name the project (it reads `cloudflare-project-name` instead): it fails, because a mistyped input gives the same error.

## Examples

A ready-to-use template lives at [.github/workflow-templates/delete.yml](../.github/workflow-templates/delete.yml); the [Quick start](#quick-start) above is the same workflow.

## Upgrading

Upgrading from an older version? Check [CHANGELOG.md](../CHANGELOG.md) for breaking changes.

[pull request]: https://docs.github.com/en/pull-requests
[permissions]: https://docs.github.com/en/actions/using-workflows/workflow-syntax-for-github-actions#permissions
[`GITHUB_TOKEN`]: https://docs.github.com/en/actions/security-guides/automatic-token-authentication
[GitHub Deployment]: https://docs.github.com/en/actions/deployment/targeting-different-environments/using-environments-for-deployment
