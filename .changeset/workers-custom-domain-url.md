---
'github-actions-cloudflare-pages': patch
---

Workers: report a custom domain that sets `previews_enabled` or `enabled` as the production `url` instead of the Cloudflare dashboard, and skip one with `enabled: false`, which serves Previews only. The error for a Preview without a URL now also names `previews_enabled` on a custom domain.
