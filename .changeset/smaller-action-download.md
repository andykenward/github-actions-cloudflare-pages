---
'github-actions-cloudflare-pages': patch
---

Make the actions much smaller to download: each run fetches about 1 MB instead of about 16 MB. The bundles in `dist/` are about 37% smaller, and the source maps and folders that nothing runs from are left out of the download.
