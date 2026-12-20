---
'github-actions-cloudflare-pages': patch
---

Fix the delete action on a `push` that deletes a branch or tag. GitHub runs that push on the default branch, so the action took the default branch as the one to clean up, and with `keep-latest: 0` deleted its production deployments. The branch now comes from the push's `ref`, as it already did for a `delete` event. The delete README now lists the events the action runs on.
