---
'github-actions-cloudflare-pages': patch
---

Fix two problems with Wrangler's output. A deploy no longer fails when Wrangler prints more than 1 MiB (the limit is now 64 MiB, and passing it says so). Wrangler output containing a line of three backticks no longer breaks out of its code block in the pull request comment.
