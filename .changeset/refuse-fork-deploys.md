---
'github-actions-cloudflare-pages': major
---

**Breaking:** the deploy and workers actions now refuse to deploy a commit from a fork. A `pull_request` or `workflow_run` run whose commit is in another repository, or in one that was deleted, fails before Wrangler starts, even with `pr-number` or `branch` set, because the fork's code would run with your Cloudflare API token. Skip the job for forks, as the README's "Pull requests from forks" shows. A job that runs on `workflow_run` needs its own check, `github.event.workflow_run.head_repository.full_name == github.repository`: the action refuses only its own step, and the steps before it have by then run the fork's code with your secrets.

These changes, described under "Patch Changes", can also break or alter a working setup:

- **Wrangler needs Node.js 22.19 or later** on the runner's `PATH` (was 22.12). Upgrade Node, or pin `wrangler-version` to 4.171.1.
- **A `workflow_run` deploy started by a push no longer fails when its branch has no pull request.** A preview workflow that relied on that failure can now deploy `main` to production. Check `github.event.workflow_run.event == 'pull_request'` in the job's `if:`.
- **The delete action can delete a Workers Preview that several branches share.** With `keep-latest: 0` (the default) and no `github-environment`, when the Preview's latest deployment is the closing branch's, the whole Preview goes, with the other branches' deployments. Before, it was kept, with a warning.
- **An empty `keep-latest` fails the delete action** instead of meaning `0`, for example when it comes from a variable that isn't set. Omit the input or set a number.
- **The delete action deletes nothing for a tag**, and warns, except on `workflow_run`. Before, it deleted the deployments GitHub lists for the tag's name.
