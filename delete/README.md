# andykenward/github-actions-cloudflare-pages/delete

Delete deployments created by [`andykenward/github-actions-cloudflare-pages`](../README.md) and its [`/workers`](../workers/README.md) sub-action for the current branch or pull request. When a [pull request] is closed, it removes that PR's deployments from [Cloudflare Pages] or Cloudflare Workers and [GitHub Deployment], along with the related comments. One run handles both products, so it keeps working while a repository moves from Pages to Workers.

> [!IMPORTANT]
> This action can only delete deployments and comments created by [`andykenward/github-actions-cloudflare-pages`](../README.md) — it relies on a specific payload stored in the GitHub deployment.

**Features**

- Delete the Cloudflare Pages deployment, or the Workers preview deployment. Cloudflare won't delete a Preview's latest deployment on its own, so then the whole Preview goes, but only when the run deletes every deployment it holds. Otherwise the Preview and its GitHub record stay, and the job summary says so. The log names the deployments that kept it; one GitHub never recorded, such as a `wrangler preview` run by hand, keeps it until you delete that deployment in the dashboard. A Preview with 100 or more deployments is kept too, as the run checks only one listing of 100, and the log says so. Cloudflare can't delete a Preview only if nothing new arrived, so a deploy to the same Preview while the run deletes it goes with it: don't run this with `keep-latest: 0` on a branch that is still deploying.
- Leave a Worker's production versions alone: for those, only the GitHub deployment and comment go, and the record of each Worker's newest production deployment in each GitHub Environment is always kept, since it is the live one.
- Mark the GitHub deployment status `INACTIVE` once the Cloudflare deployment is deleted.
- Delete the GitHub deployment and its related comment.
- Delete up to 5 deployments at a time.
- Write a [job summary] of what was deleted.
- Fail the step if any deployment could not be deleted. The rest are still deleted, and the job summary lists which failed and why.

## Quick start

Run this on `pull_request: closed` to clean up a PR's preview deployments when it's closed or merged (this mirrors the official template in [.github/workflow-templates/delete.yml](../.github/workflow-templates/delete.yml)). On a `delete` event it deletes the deployments of the deleted branch, read from the event payload:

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
    timeout-minutes: 5
    permissions:
      actions: read # Only required for a private repo.
      contents: read
      deployments: write
      pull-requests: write
    steps:
      - name: Delete Cloudflare Pages deployment
        uses: andykenward/github-actions-cloudflare-pages/delete@f3b833c8f206f03c6ce74daea7a6fa8ae5c279ff #v3.6.1
        with:
          cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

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

| Input                  | Required | Default | Description                                                                                                                                                                                          |
| ---------------------- | -------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cloudflare-api-token` | yes      | —       | Cloudflare API token with the **Cloudflare Pages: Edit** permission for Pages deployments, and **Workers Scripts: Edit** for Workers ones. Masked in logs, even when it doesn't come from `secrets`. |
| `github-token`         | yes      | —       | GitHub token with the [required permissions](#permissions). Masked in logs, even when it doesn't come from `secrets`.                                                                                |
| `github-environment`   | no       | —       | GitHub environment to delete deployments from. Leave undefined to delete all deployments referencing the current branch or pull_request.                                                             |
| `keep-latest`          | no       | `0`     | Number of the newest deployments of each Cloudflare product (Pages, Workers) to keep, up to 10000. `0` deletes them all; a negative or larger number fails the step.                                 |
| `cloudflare-product`   | no       | both    | `pages` or `workers`: only delete deployments of that product.                                                                                                                                       |

A run deletes at most 500 deployments, oldest first, and lists at most 10 000 from GitHub. With more, it warns and the next run continues.

## Troubleshooting

| Message                                                                                 | Cause and fix                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delete - <n> of <total> deployments failed to delete; see the job summary for details` | Some deletions failed. The job summary's Error column says why for each one — see the rows below.                                                                                                                                  |
| `Payload is not valid` (in the job summary)                                             | The deployment wasn't created by the deploy action, or its payload was changed. This action only deletes its own deployments.                                                                                                      |
| `Deleting Cloudflare deployment failed` (in the job summary)                            | Cloudflare refused the deletion. Check `cloudflare-api-token` has **Cloudflare Pages: Edit** (for Pages rows) or **Workers Scripts: Edit** (for Workers rows) on the account. A missing permission fails only that product's rows. |
| `Updating GitHub deployment status failed` (in the job summary)                         | GitHub refused the status change. Check `github-token` has `deployments: write`.                                                                                                                                                   |
| `Deleting GitHub deployment failed` (in the job summary)                                | GitHub rejected the whole request, e.g. a rate limit, after the Cloudflare deployment was deleted. Re-run the workflow.                                                                                                            |
| `Deleting the GitHub deployment or its comment failed: …` (in the job summary)          | The row succeeded — the status was set — but the deployment or its comment is still there. Delete it by hand, or re-run.                                                                                                           |
| `delete - Deleting the oldest 500 of <n> deployments; re-run to delete the rest`        | A warning, not a failure: more than 500 deployments were due. Re-run until it stops.                                                                                                                                               |
| `GitHub API listing <path> still had pages after 100; narrow the query`                 | More than 10 000 deployments reference the branch. Set `github-environment` to list fewer, or delete some by hand.                                                                                                                 |

Errors about inputs or the GitHub API read the same as the deploy action's — see its [Troubleshooting](../README.md#troubleshooting).

## Migrating from Pages to Workers

A branch can have deployments from both the main action and [`/workers`](../workers/README.md). This action deletes both kinds, so the same workflow keeps working through a move.

**Upgrade `/delete` first, or in the same change that adds `/workers`.** A release from before Workers support reports a Workers deployment as `Payload is not valid` and fails the step.

On a pull request, closing it deletes every deployment of the branch, of either product. The default branch has no such moment: `keep-latest` on each push is its only cleanup, and either product may be serving production. `keep-latest` counts each product apart, so:

1. **Deploying to both:** each run keeps the newest `keep-latest` of each, so neither live production deployment is deleted (with `keep-latest` of 1 or more).
2. **Pages deploys stopped:** the last `keep-latest` Pages deployments stay as a fallback, however many Workers deploys follow.
3. **Move done:** run the action once on the default branch with `cloudflare-product: pages` and no `keep-latest` to remove what is left of Pages. Workers deployments are untouched:

   ```yaml
   on: workflow_dispatch
   jobs:
     delete-pages:
       runs-on: ubuntu-latest
       permissions:
         contents: read
         deployments: write
         pull-requests: write
       steps:
         - uses: andykenward/github-actions-cloudflare-pages/delete@f3b833c8f206f03c6ce74daea7a6fa8ae5c279ff #v3.6.1
           with:
             cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
             github-token: ${{ secrets.GITHUB_TOKEN }}
             cloudflare-product: pages
   ```

If the Pages project is already deleted, its deployments count as deleted and their GitHub records go. Deployments recorded by releases before v2 name the project in the `cloudflare-project-name` input instead, where a typo gives Cloudflare's same error, so those still fail.

## Examples

A ready-to-use template lives at [.github/workflow-templates/delete.yml](../.github/workflow-templates/delete.yml); the [Quick start](#quick-start) above is the same workflow.

## Upgrading

Upgrading from an older version? Check [CHANGELOG.md](../CHANGELOG.md) for breaking changes.

[pull request]: https://docs.github.com/en/pull-requests
[Cloudflare Pages]: https://pages.cloudflare.com/
[permissions]: https://docs.github.com/en/actions/using-workflows/workflow-syntax-for-github-actions#permissions
[`GITHUB_TOKEN`]: https://docs.github.com/en/actions/security-guides/automatic-token-authentication
[GitHub Deployment]: https://docs.github.com/en/actions/deployment/targeting-different-environments/using-environments-for-deployment
[job summary]: https://docs.github.com/en/actions/using-workflows/workflow-commands-for-github-actions#adding-a-job-summary
