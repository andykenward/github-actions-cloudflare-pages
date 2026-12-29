---
'github-actions-cloudflare-pages': patch
---

Fix what the delete action says about each deployment. A deployment GitHub refuses to delete now fails its row and the step, even when its status was set; before, the row was ✅ and the log said it was deleted. A deployment that is gone now passes, whether another run deleted it first or only its status couldn't be set. The job summary's Error column names what is left, `Still on GitHub: the deployment and its comment: …`, in place of `Updating GitHub deployment status failed`, `Deleting GitHub deployment failed` and `Deleting the GitHub deployment or its comment failed`, or says that GitHub can't find the comment, which is already gone or hidden from `github-token`. A failed row keeps its URL and comment id when GitHub gives no reply, or when a legacy payload needs an account or project input that isn't set.
