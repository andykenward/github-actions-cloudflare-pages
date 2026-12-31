---
'github-actions-cloudflare-pages': patch
---

When Wrangler fails, or is stopped by a cancel, a failed check or the 30-minute limit, the step log now shows what it wrote by then. Before, a failed run showed only Wrangler's error, and a stopped run showed nothing.
