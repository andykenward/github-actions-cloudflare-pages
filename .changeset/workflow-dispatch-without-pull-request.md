---
'github-actions-cloudflare-pages': patch
---

A `workflow_dispatch` deploy with no open pull request on its branch, such as a production deploy from the default branch, now goes ahead without a pull request comment and logs a notice, instead of failing the step with `No pull request node id found for workflow_dispatch event`. Applies to both the Pages and `/workers` actions; the GitHub Deployment is still recorded.
