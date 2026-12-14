---
'github-actions-cloudflare-pages': patch
---

Make the actions much smaller to download: each run fetches about 0.25 MB instead of about 16 MB. The bundles in `dist/` are about 37% smaller, and the download now holds only the actions, their bundles, the agent skill and the licence.
