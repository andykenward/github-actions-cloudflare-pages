---
'github-actions-cloudflare-pages': minor
---

Add the `/workers` action, which deploys a Cloudflare Worker (static assets included) with `wrangler deploy`, or with `wrangler preview` to a Preview named after the branch, then comments on the pull request and records a GitHub Deployment like the Pages action. `/delete` now deletes Workers preview deployments too, keeps `keep-latest` deployments of each product rather than in total, and takes a new `cloudflare-product` input to delete only `pages` or `workers` deployments. It also counts a deleted Pages project as already deleted, rather than failing. Upgrade `/delete` before, or together with, adding `/workers`: older versions fail on Workers deployments.
