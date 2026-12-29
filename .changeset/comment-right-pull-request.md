---
'github-actions-cloudflare-pages': patch
---

Fix which pull request a deploy comments on, and comments lost to long output:

- `workflow_run` ignores pull requests that merge your branch into someone's fork. Their numbers belong to the fork, so the deploy failed or commented on an unrelated pull request.
- `workflow_dispatch` no longer comments on a fork's pull request whose branch has the same name, and a run on a tag no longer comments on a pull request from a branch named like it.
- A `workflow_run` started by a push, whose branch has no pull request, deploys without a comment instead of failing. This includes a push to `main`: a preview workflow that checks only `conclusion == 'success'`, and whose CI also runs on pushes, now deploys `main`, normally to production, where it used to fail before Wrangler started. To deploy only pull requests, also check `github.event.workflow_run.event == 'pull_request'`, as the README's `workflow_run` example does. The step still fails when the event lists the branch's pull request at another commit, or, with none listed, when the branch has moved on, so that an older build doesn't replace a newer one. Two cases aren't caught: with `pr-number` set, nothing is checked, and a re-run of an old run sees its pull request as it was then.
- When the Wrangler output is too long for a comment, the comment keeps the end of it. Before, GitHub refused the whole comment.
