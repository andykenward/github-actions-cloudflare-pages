---
'github-actions-cloudflare-pages': patch
---

The delete action sends its GitHub deletions one at a time, a second apart, as GitHub asks of clients to stay under its secondary rate limit, and deletes at most 200 deployments a run (was 500), which takes about 3.5 to 4.5 minutes; set the job's `timeout-minutes` to 10. A GitHub deletion with no reply within 30 seconds fails its row and the rest carry on; a GitHub rate limit, or three deletions in a row with no reply, stops the run, and the deployments it didn't get to are failed rows that a re-run deletes. A GitHub error now gives GitHub's reason after the status, so a secondary rate limit no longer reads as a missing permission.
