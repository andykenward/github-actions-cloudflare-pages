---
'github-actions-cloudflare-pages': patch
---

Security: the README no longer shows how to deploy pull requests from forks, which is not supported. Its "Deploy PR Preview (Fork Safe)" example checked out the fork's code in a `workflow_run` job that holds your secrets, so anyone opening a pull request from a fork could read your Cloudflare API token. If you copied it, replace the job's `if:` with the whole one from the new `workflow_run` example (its `head_repository` check keeps forks out, and its `event` check keeps pushes to `main` from deploying), and replace the token if the workflow has run for someone you don't trust.
