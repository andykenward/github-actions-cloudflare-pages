---
'github-actions-cloudflare-pages': patch
---

Fix the deploy action failing a finished Pages deploy while it waits for Cloudflare. A status request with no reply now gives up after 30 seconds and is retried on the next poll; before, one request could hang for up to 5 minutes and use up the 10-minute window. Polling by deployment id, a 404 saying the deployment does not exist (`8000009`) is now retried too: Cloudflare sometimes answers that for a deployment it has just created, which failed a finished deploy. After a 429, the next poll now waits as long as Cloudflare's `Retry-After` asks. When the window runs out while Cloudflare keeps failing, the timeout message now ends with `Last error: …` naming Cloudflare's last answer. With a `wrangler-version` too old to report the deployment id, the action now takes the newest deployment of the commit on the deployed branch, so a preview job no longer reports a production deployment of the same commit.
