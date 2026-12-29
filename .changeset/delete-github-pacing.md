---
'github-actions-cloudflare-pages': patch
---

The delete action sends its GitHub deletions one at a time, a second apart, as GitHub asks of clients to stay under its secondary rate limit, and deletes at most 200 deployments a run (was 500), which takes about 3.5 minutes. A GitHub error now gives GitHub's reason after the status, so a secondary rate limit no longer reads as a missing permission.
