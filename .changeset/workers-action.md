---
'github-actions-cloudflare-pages': minor
---

Add a `/workers` action that deploys a Cloudflare Worker with static assets: `wrangler preview` for branch and pull request previews, `wrangler deploy` for production, chosen by the required `cloudflare-environment` input. A branch name with characters a Preview name can't have, such as a Dependabot branch for a scoped package, is made into a valid name. It records a GitHub Deployment, comments on the pull request and writes the job summary, as the Pages action does.

The `/delete` action now cleans up Workers previews as well as Pages deployments, in the same run. `keep-latest` keeps that many deployments of each product, so a repository moving from Pages to Workers keeps both production sites. The new `cloudflare-product` input limits a run to `pages` or `workers`. Workers production versions are never deleted, only their GitHub records, and the newest production record of each Worker in each GitHub Environment is always kept, and a Preview another branch or a kept deployment still uses is kept. A Pages project that no longer exists no longer fails the cleanup of deployments that recorded its name.

A Workers pull request comment or job summary whose branch URL is the deployment URL itself, as for a production deploy, shows that URL once, labelled URL. Pages keeps its Preview URL and Branch Preview URL lines.
