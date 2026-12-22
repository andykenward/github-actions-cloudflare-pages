---
'github-actions-cloudflare-pages': major
---

**Breaking:** the deploy and workers actions now refuse to deploy a commit from a fork. A `pull_request` or `workflow_run` run whose commit is in another repository, or in one that was deleted, fails before Wrangler starts, even with `pr-number` or `branch` set, because the fork's code would run with your Cloudflare API token. Skip the job for forks, as the README's "Pull requests from forks" shows.
