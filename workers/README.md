# andykenward/github-actions-cloudflare-pages/workers

Deploy a [Cloudflare Worker] with [static assets] using [Wrangler], and track each deployment through [GitHub Environments] and [GitHub Deployment]. On a [pull request], it deploys a [Preview] named after the branch and comments its URL on the PR.

Cloudflare recommends Workers with static assets for new sites rather than [Cloudflare Pages]. To deploy to Pages, use the [main action](../README.md).

**Features**

- Deploy to production with `wrangler deploy`, or to a Preview with `wrangler preview`.
- Track deployments with [GitHub Environments] & [GitHub Deployment].
- Comment the deployment URL on pull requests.
- Write a [job summary] of each deployment.
- Delete Preview deployments with the [`/delete`](../delete/README.md) action, which handles Pages and Workers deployments in the same run.

> [!NOTE]
> `wrangler preview` is in open beta. Preview URLs are public by default.

## Quick start

1. Add a Wrangler config file to your repository. It needs a `previews` block, even an empty one, for `wrangler preview` to run:

   ```jsonc
   // wrangler.jsonc
   {
     "name": "my-site",
     "compatibility_date": "2026-12-01",
     "assets": {"directory": "./dist"},
     "previews": {}
   }
   ```

2. Create a Cloudflare API token with the **Workers Scripts: Edit** permission on your account.
3. **Manually create your [GitHub Environments]**, for example `production` and `preview`. The action can't create them. See the main action's [GitHub Environments](../README.md#2-github-environments-required) section.
4. Add a workflow like this one, which mirrors the template in [.github/workflow-templates/workers.yml](../.github/workflow-templates/workers.yml):

```yaml
name: Cloudflare Workers Deploy
on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

# Deny all permissions by default; grant only what each job needs.
permissions: {}

jobs:
  deploy:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      actions: read # Only required for a private repo.
      contents: read
      deployments: write
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      # Build your site into the assets directory here.
      - name: Deploy to Cloudflare Workers
        uses: andykenward/github-actions-cloudflare-pages/workers@f3b833c8f206f03c6ce74daea7a6fa8ae5c279ff #v3.6.1
        with:
          cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          cloudflare-account-id: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}
          cloudflare-environment: ${{ (github.ref == 'refs/heads/main' && 'production') || 'preview' }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
          github-environment: ${{ (github.ref == 'refs/heads/main' && 'production') || 'preview' }}
```

`cloudflare-environment` has no default. Pages decides production or preview from the project's production branch, but a Worker has no such setting, so the workflow says which. The expression above deploys `main` to production and every other branch to a Preview.

## How it works

| `cloudflare-environment` | Command                                        | `url` output              | `alias` output                    |
| ------------------------ | ---------------------------------------------- | ------------------------- | --------------------------------- |
| `production`             | `wrangler deploy --tag=<sha>`                  | The Worker's main URL     | The same                          |
| `preview`                | `wrangler preview --name=<branch> --tag=<sha>` | This deployment's own URL | The Preview's URL, for the branch |

- Both commands return once the deployment is live, so there is no build to wait for.
- A Preview is named after the branch, or the `branch` input. Characters a Preview name can't have in the branch name, such as `@` in a Dependabot branch, become `-`, and the name is trimmed to start and end with a letter or digit. A `branch` input is used as given. Each push to the branch adds a deployment to the same Preview, so its URL stays the same.
- A production `url` is a custom domain's URL, else a route's such as `example.com/*`, else the `workers.dev` URL, whatever order wrangler lists them in. Only a route that is a single URL counts, not a wildcard host or a path such as `example.com/api/*`. With none, it is the Worker's page in the Cloudflare dashboard.
- If the Worker doesn't exist yet, `wrangler preview` creates it. Check `cloudflare-worker-name`, or `name` in the Wrangler config, for typos.

The action supports the same events, and finds the pull request to comment on the same way, as the [main action](../README.md#how-it-works).

## Inputs

| Input                     | Required | Default                            | Description                                                                                                                    |
| ------------------------- | -------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `cloudflare-api-token`    | yes      | —                                  | Cloudflare API token with the **Workers Scripts: Edit** permission. Masked in logs, even when it doesn't come from `secrets`.  |
| `cloudflare-account-id`   | yes      | —                                  | Cloudflare account ID.                                                                                                         |
| `cloudflare-environment`  | yes      | —                                  | `production` or `preview`.                                                                                                     |
| `cloudflare-worker-name`  | no       | `name` in the Wrangler config      | The Worker to deploy.                                                                                                          |
| `github-token`            | yes      | —                                  | GitHub token with the main action's [permissions](../README.md#3-permissions).                                                 |
| `github-environment`      | yes      | —                                  | Existing GitHub Environment to record the deployment in.                                                                       |
| `pr-number`               | no       | Detected from the event            | Pull request to comment on. See the main action's [`workflow_run` example](../README.md#fork-pull-requests-with-workflow_run). |
| `working-directory`       | no       | The job's working directory        | Directory with the Wrangler config file, to run Wrangler from.                                                                 |
| `wrangler-version`        | no       | The version this release pins      | Exact Wrangler version, 4.136.0 or newer.                                                                                      |
| `branch`                  | no       | The branch from the GitHub context | Preview name, with `cloudflare-environment: preview`.                                                                          |
| `wrangler-comment-output` | no       | `true`                             | Whether the pull request comment includes Wrangler's output.                                                                   |

## Outputs

| Output        | Description                                                                                                                                                                                                                              |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | Preview deployment ID, or the version ID of a production deploy.                                                                                                                                                                         |
| `url`         | URL of this preview deployment, or the production URL: a custom domain's, else a route's, else `workers.dev`. The Worker's dashboard page when it has none (preview URLs off, or only wildcard routes), so check it before a smoke test. |
| `environment` | `production` or `preview`.                                                                                                                                                                                                               |
| `alias`       | Preview URL that follows the branch, or the production URL. The dashboard page, like `url`, when there is none.                                                                                                                          |
| `wrangler`    | Wrangler's output.                                                                                                                                                                                                                       |

## Deleting deployments

The [`/delete`](../delete/README.md) action deletes Workers preview deployments as well as Pages ones. It never deletes anything from a Worker's production deployments: for those it only removes the GitHub Deployment and comment, and the versions stay available for rollback. Its token needs **Workers Scripts: Edit** too.

The GitHub Deployment payload records what the delete action needs:

```json
{
  "url": "https://7250a33c-my-site.example.workers.dev",
  "commentId": "IC_kwDO…",
  "cloudflare": {
    "id": "7250a33c-b495-4e38-9d67-e802f70ba787",
    "accountId": "…",
    "workerName": "my-site",
    "environment": "preview",
    "previewId": "08a85d437dc54c4cae54121c024faaac"
  }
}
```

## Moving from Pages

Cloudflare's [migration guide] covers the site itself. In short:

- Put the build output directory in `assets.directory`. `_headers` and `_redirects` files carry over.
- Set `assets.not_found_handling` to `single-page-application` or `404-page` to match how your Pages site served missing pages.
- Pages Functions become a Worker script: add `main` to the Wrangler config.
- A custom domain must be on a zone that uses Cloudflare's nameservers.

To move this action's workflows over, see [Migrating from Pages to Workers](../delete/README.md#migrating-from-pages-to-workers): upgrade `/delete` before, or with, adding `/workers`.

## Troubleshooting

Errors about inputs, the GitHub Environment, the pull request or the GitHub API read the same as the main action's. See its [Troubleshooting](../README.md#troubleshooting).

| Message                                                                                               | Cause and fix                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Input required and not supplied: cloudflare-environment`                                             | Set `cloudflare-environment` to `production` or `preview`.                                                                                                      |
| `Workers Deployment: '<name>' is not a valid Preview name: …`                                         | The `branch` input has characters a Preview name can't have, such as a space, or the branch name has no letters or digits. Set `branch` to a valid name.        |
| `Workers Deployment: wrangler-version <version> is too old. Use 4.136.0 or newer.`                    | Set `wrangler-version` to 4.136.0 or newer, or leave it out for the default.                                                                                    |
| `Workers Deployment: wrangler preview reported no deployment. Use wrangler-version 4.136.0 or newer.` | `wrangler-version` is too old, or, for `deploy`, a gradual deployment was declined. Use a newer version.                                                        |
| `Workers Deployment: wrangler deploy didn't report the Worker's name. Set cloudflare-worker-name.`    | Wrangler wrote no name for the Worker. Set `cloudflare-worker-name`.                                                                                            |
| `Workers Deployment: the Preview has no URL. …` (a warning)                                           | The Worker has preview URLs turned off, so the deployment links to the dashboard. Set `preview_urls` to `true` in the Wrangler config.                          |
| `Workers Deployment: <Wrangler's error>`                                                              | Wrangler failed and its message says why. A missing `previews` block, a missing config file, or a token without **Workers Scripts: Edit** are the usual causes. |

[Cloudflare Worker]: https://developers.cloudflare.com/workers/
[static assets]: https://developers.cloudflare.com/workers/static-assets/
[Preview]: https://developers.cloudflare.com/workers/configuration/previews/
[migration guide]: https://developers.cloudflare.com/workers/static-assets/migration-guides/migrate-from-pages/
[Cloudflare Pages]: https://pages.cloudflare.com/
[Wrangler]: https://developers.cloudflare.com/workers/wrangler/
[pull request]: https://docs.github.com/en/pull-requests
[GitHub Environments]: https://docs.github.com/en/actions/deployment/targeting-different-environments/using-environments-for-deployment
[GitHub Deployment]: https://docs.github.com/en/actions/deployment/targeting-different-environments/using-environments-for-deployment
[job summary]: https://docs.github.com/en/actions/using-workflows/workflow-commands-for-github-actions#adding-a-job-summary
