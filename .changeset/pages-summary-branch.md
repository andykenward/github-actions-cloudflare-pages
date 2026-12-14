---
'github-actions-cloudflare-pages': patch
---

The Pages job summary's Branch row now links the branch the workflow ran on. With the `branch` input set, it used to link that name instead, which need not exist on GitHub; the summary now shows it in its own Cloudflare Branch row.
