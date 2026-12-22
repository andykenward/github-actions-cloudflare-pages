---
'github-actions-cloudflare-pages': patch
---

Fix which pull request a deploy comments on, and comments lost to long output:

- `workflow_run` ignores pull requests that merge your branch into someone's fork. Their numbers belong to the fork, so the deploy failed or commented on an unrelated pull request.
- `workflow_dispatch` no longer comments on a fork's pull request whose branch has the same name, and a run on a tag no longer comments on a pull request from a branch named like it.
- A `workflow_run` started by a push, whose branch has no pull request, deploys without a comment instead of failing. It still fails when the branch, or its pull request, has moved on to another commit, so an older build never replaces a newer one.
- When the Wrangler output is too long for a comment, the comment keeps the end of it. Before, GitHub refused the whole comment.
