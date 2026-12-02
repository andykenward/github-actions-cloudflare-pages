---
'github-actions-cloudflare-pages': minor
---

`wrangler-version` must now be an exact version such as `4.160.0`. A tag or range (`latest`, `^4`) or another npm spec (`npm:…`, `github:…`, a URL) fails the step before anything is installed, because `npx` would run it with the Cloudflare API token in its environment. `npx` also installs Wrangler with lifecycle scripts disabled, so no dependency's `postinstall` sees the token.
