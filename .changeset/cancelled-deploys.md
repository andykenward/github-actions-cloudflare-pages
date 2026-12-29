---
'github-actions-cloudflare-pages': patch
---

Fix deploys that kept uploading after the action stopped them, and handle a cancelled job:

- When a check fails (such as no matching pull request on `workflow_run`) or the upload times out, Wrangler is now really stopped. Before, only `npx` was, so the step failed but the deployment could still go live. If Cloudflare already had the deployment by then, the action now records it too, as below. It does the same if the deploy step crashes. When the check that failed is a missing GitHub Environment, there is nowhere to record it, so the action warns with a link to it in the Cloudflare dashboard. Any other failure records nothing, as before: a failed build, or one still running after 10 minutes, which can go live later.
- When the job is cancelled, the action stops Wrangler. If Cloudflare already had the deployment, the action records it as a GitHub Deployment with an error status, so the delete action can remove it, and warns. Before, nothing recorded it. If it can't be recorded, the warning links to it in the Cloudflare dashboard. A Workers Preview that Wrangler hasn't reported yet is only found when `cloudflare-worker-name` is set, and otherwise the action warns that one may be left; a Workers production deployment isn't looked up, and the action warns that one may be live. None of this happens in a job that uses `container:`, because the runner doesn't pass the cancel on to the action.
- A job cancelled while the action comments or records the GitHub Deployment finishes both. GitHub has 3 seconds to take each. Before, a GitHub that didn't answer the comment left the deployment unrecorded, with no warning.
