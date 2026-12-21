---
'github-actions-cloudflare-pages': patch
---

Fix the delete action counting a deployment as one product and deleting it as the other. A payload that fits both the Workers shape and a Pages shape (V2's `cloudflare.projectName`, or V1's `cloudflareId`) was counted as Workers for `keep-latest` and `cloudflare-product`, then deleted with a Pages `DELETE`. A payload's `cloudflare` must now hold exactly its product's keys, so such a payload, which only an edit by hand or another tool writes, records no product: it's skipped with the malformed-payload warning, like other payloads the action can't read. The same goes for a `cloudflare` with any other key, and the deploy actions refuse to write one.

A required input that is only whitespace now fails with `Input required and not supplied: <input>`, as an empty one does, in all three actions; a blank optional input takes its default. Before, it was trimmed to an empty value and used, so a blank `cloudflare-project-name` read a legacy deployment payload with an empty project name.
