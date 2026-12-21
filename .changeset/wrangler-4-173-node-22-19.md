---
'github-actions-cloudflare-pages': patch
---

The default Wrangler is now 4.173.1, which needs Node.js 22.19 or later on the runner's `PATH` (was 22.12). Wrangler runs through `npx` on the runner's Node, not the action's own. On a runner with older Node, upgrade Node or pin `wrangler-version` to 4.171.1.
