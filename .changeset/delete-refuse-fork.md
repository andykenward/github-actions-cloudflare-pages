---
'github-actions-cloudflare-pages': patch
---

Security: the delete action no longer deletes your deployments for a run whose commit is in a fork. It takes the branch from the event, and a fork chooses its branch's name, so a pull request from a fork's `main` made a `workflow_run` cleanup delete the deployments of your `main`, all but the newest `keep-latest`. For a `pull_request` or `workflow_run` from a fork, or from a repository that was deleted, it now deletes nothing and warns. In a public repository, a fork's `pull_request` run gets no secrets, so the step still fails with `Input required and not supplied: cloudflare-api-token` before that check. The delete template and the README's example now skip the job for forks: add their `if:` to yours.
