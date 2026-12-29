# andykenward/github-actions-cloudflare-pages/workers

Deploy a [Cloudflare Worker], static assets included, with [Wrangler], and record every deploy as a [GitHub Deployment] in a [GitHub Environment][GitHub Environments]. On a [pull request], it deploys to a Cloudflare [Preview] named after the branch and comments the URL on the pull request.

Only need a preview URL on each pull request? Cloudflare's [Workers Builds] may be enough — see [This action or Cloudflare's Git integration?](../README.md#this-action-or-cloudflares-git-integration)

> [!NOTE]
> Workers Previews are in beta at Cloudflare. A Preview's URLs are public unless you put [Cloudflare Access] in front of them.

**Features**

- `production` runs `wrangler deploy`; `preview` runs `wrangler preview`: one Preview per branch, which keeps its URL across pushes.
- Record each deploy as a [GitHub Deployment] in a [GitHub Environment][GitHub Environments].
- Comment the deployment URL on the pull request, and write a [job summary].
- Clean up with the [`/delete`](../delete/README.md) action: it deletes a pull request's Preview, GitHub Deployments and comment when it closes. Production deployments stay on Cloudflare; only their GitHub Deployments go.

## Quick start

1. Add a [Wrangler config file](#wrangler-config) to the repository.
2. Create an API token with the **Workers Scripts: Edit** permission, and store it with your account ID:

   ```sh
   gh secret set CLOUDFLARE_API_TOKEN
   gh variable set CLOUDFLARE_ACCOUNT_ID --body "<account-id>"
   ```

3. **Create your [GitHub Environments]** — the action can't create them. See the deploy action's [Setup](../README.md#2-github-environments-required).
4. Add a workflow like this one (the template in [.github/workflow-templates/workers.yml](../.github/workflow-templates/workers.yml)):

```yaml
name: Cloudflare Workers Deploy
on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

# A newer commit cancels a pull request's running deploy. Production deploys queue.
concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

# Deny all permissions by default; grant only what each job needs.
permissions: {}

jobs:
  deploy:
    # Not for a pull request from a fork, which is not supported.
    if: ${{ github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository }}
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      actions: read # Only required for a private repo.
      contents: read
      deployments: write
      pull-requests: write
    env:
      ENVIRONMENT: ${{ (github.ref == 'refs/heads/main' && 'production') || 'preview' }}
    steps:
      - uses: actions/checkout@v4
      # Install dependencies and build here, e.g. `npm ci && npm run build`.
      - name: Deploy to Cloudflare Workers
        uses: andykenward/github-actions-cloudflare-pages/workers@698addb59e9c3dde2f2956db17a2356d2dd7ccc9 #v3.7.1
        with:
          cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          cloudflare-account-id: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}
          cloudflare-environment: ${{ env.ENVIRONMENT }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
          github-environment: ${{ env.ENVIRONMENT }}
```

Keep the `concurrency` group: it cancels outdated previews and queues production deploys. See [Queue production deploys, cancel outdated previews](../README.md#queue-production-deploys-cancel-outdated-previews). Set `cloudflare-worker-name` too, so that a cancelled run can look up a Preview Wrangler hadn't reported yet.

Keep the job's `if:` too: deploying a pull request from a fork is not supported, and the action refuses it. See [Pull requests from forks](../README.md#pull-requests-from-forks).

Unlike Pages, Cloudflare doesn't decide production from the branch: `cloudflare-environment` does. Setting it and `github-environment` from one expression keeps them in step:

```mermaid
flowchart LR
  branch{"Branch"} -- "main" --> production["cloudflare-environment: production<br/>runs wrangler deploy"]
  branch -- "any other" --> preview["cloudflare-environment: preview<br/>runs wrangler preview,<br/>Preview named after the branch"]
  production --> ghProduction["GitHub Environment:<br/>production"]
  preview --> ghPreview["GitHub Environment:<br/>preview"]
```

## Wrangler config

Wrangler reads the Worker, its assets and its Preview settings from the config file in `working-directory`. A static site needs no Worker script:

```jsonc
// wrangler.jsonc
{
  "name": "my-site",
  "compatibility_date": "2026-12-01",
  "assets": {"directory": "./dist"},
  // Gives each Preview a URL; without one the preview step fails.
  // previews_enabled on a custom domain also gives each Preview a URL.
  "preview_urls": true,
  // Settings for Previews; {} uses the Worker's own.
  "previews": {}
}
```

## Inputs

| Input                     | Required | Description                                                                                                                                                                                                     |
| ------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cloudflare-api-token`    | yes      | Cloudflare API token with the **Workers Scripts: Edit** permission. Masked in logs, even when it doesn't come from `secrets`.                                                                                   |
| `cloudflare-account-id`   | yes      | Cloudflare account ID.                                                                                                                                                                                          |
| `cloudflare-environment`  | yes      | `production` runs `wrangler deploy`; `preview` runs `wrangler preview` to the Preview named after the branch.                                                                                                   |
| `github-token`            | yes      | GitHub token with the [required permissions](../README.md#3-permissions), as in the [Quick start](#quick-start). Masked in logs, even when it doesn't come from `secrets`.                                      |
| `github-environment`      | yes      | [GitHub Environment](../README.md#2-github-environments-required) to record the deployment in. It must already exist.                                                                                           |
| `cloudflare-worker-name`  | no       | Worker to deploy. Defaults to `name` in the Wrangler config. Set it so that a run cut short can find a Preview deployment that Wrangler hadn't reported yet; without it, the action warns that one may be left. |
| `pr-number`               | no       | Pull request number to comment on. If not set, it's detected from the event — see [Which pull request gets the comment](../README.md#which-pull-request-gets-the-comment).                                      |
| `working-directory`       | no       | Directory to run Wrangler from: where the Wrangler config file is. Defaults to `.`, the job's working directory.                                                                                                |
| `wrangler-version`        | no       | Exact Wrangler version to run, `4.135.0` or newer, such as `4.160.0`. Defaults to the version this release of the action pins, which needs Node.js 22.19 or later on the runner's `PATH`.                       |
| `branch`                  | no       | Name of the Preview to deploy to. Defaults to the branch from the GitHub context.                                                                                                                               |
| `wrangler-comment-output` | no       | Whether the pull request comment includes the Wrangler CLI output: `true` (default) or `false`. The `wrangler` output and the job summary always have it.                                                       |

## Outputs

| Output        | Description                                                                            |
| ------------- | -------------------------------------------------------------------------------------- |
| `id`          | Deployment ID of a preview, or version ID of a production deployment.                  |
| `url`         | URL of this deployment.                                                                |
| `environment` | `production` or `preview`.                                                             |
| `alias`       | URL of the Preview, which later deployments to it keep; for production, same as `url`. |
| `wrangler`    | Wrangler CLI output.                                                                   |

## Cancelled runs

If the job is cancelled, a check such as the GitHub Environment's fails, or Wrangler is still running after 30 minutes, the action stops Wrangler and records what it had already deployed, as [the Pages action does](../README.md#how-it-works). Two limits are specific to Workers:

- **Previews:** one that Wrangler hadn't reported yet is only looked up when `cloudflare-worker-name` is set. Without it, the action warns that a deployment may be left on Cloudflare.
- **Production:** one that Wrangler hadn't reported yet isn't looked up, and the action warns that the new version may be live. GitHub still shows the previous deployment. Let production deploys finish: see [Cancelling a deploy](../README.md#cancelling-a-deploy).

## Moving from Pages

Follow [Migrating from Pages to Workers](../delete/README.md#migrating-from-pages-to-workers). Its first step is to upgrade `/delete`: versions before v3.7.0 fail on Workers deployments.

Deploying to both while you move? Give Workers its own GitHub Environments (e.g. `preview-workers` and `production-workers`). An environment shows its latest deployment's URL as current, so with shared environments whichever product deployed last hides the other.

## Troubleshooting

Messages shared with the Pages action (inputs, environments, pull requests, Wrangler) are in its [Troubleshooting](../README.md#troubleshooting).

| Message                                                                                                 | Cause and fix                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Workers Deployment: '<name>' is not a valid Preview name: …`                                           | Preview names allow only letters, digits and `- _ / . + =` — a branch like `dependabot/npm_and_yarn/@types/node` doesn't fit. Set `branch` to a valid name.                                                                                                                     |
| `Workers Deployment: wrangler <command> reported no deployment. Use wrangler-version 4.135.0 or newer.` | Older Wrangler versions don't report the deployment. Raise or remove `wrangler-version`.                                                                                                                                                                                        |
| `Workers Deployment: wrangler didn't report the Worker's name. Set cloudflare-worker-name.`             | Neither the Wrangler config nor the input names the Worker. Set `name` in the config, or the input.                                                                                                                                                                             |
| `Workers Deployment: the Preview has no URL. …`                                                         | Preview URLs are off for the Worker. In the [Wrangler config](#wrangler-config), set `preview_urls` to `true`, or `previews_enabled` to `true` on a [custom domain][Previews custom domains]. Then run `wrangler deploy` once: the setting takes effect on a production deploy. |
| An error printed by Wrangler                                                                            | The deploy failed and Wrangler's message says why. Check the token's permission, `cloudflare-account-id` and the Wrangler config.                                                                                                                                               |

## Upgrading

Upgrading from an older version? Check [CHANGELOG.md](../CHANGELOG.md) for breaking changes.

[Cloudflare Worker]: https://developers.cloudflare.com/workers/
[Cloudflare Access]: https://developers.cloudflare.com/cloudflare-one/policies/access/
[Preview]: https://developers.cloudflare.com/workers/previews/
[Previews custom domains]: https://developers.cloudflare.com/workers/previews/custom-domains/
[Workers Builds]: https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/github-integration/
[Wrangler]: https://developers.cloudflare.com/workers/wrangler/
[pull request]: https://docs.github.com/en/pull-requests
[GitHub Environments]: https://docs.github.com/en/actions/deployment/targeting-different-environments/using-environments-for-deployment
[GitHub Deployment]: https://docs.github.com/en/actions/deployment/targeting-different-environments/using-environments-for-deployment
[job summary]: https://docs.github.com/en/actions/using-workflows/workflow-commands-for-github-actions#adding-a-job-summary
