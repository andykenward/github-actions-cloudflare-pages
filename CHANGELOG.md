# github-actions-cloudflare-pages

## 4.0.1

### Patch Changes

- [#1095](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1095) [`d017f85`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/d017f856f211afb2a866cfb5dae5137c59ff5283) Thanks [@andykenward](https://github.com/andykenward)! - The delete action sends its GitHub deletions one at a time, a second apart, as GitHub asks of clients to stay under its secondary rate limit, and deletes at most 200 deployments a run (was 500), which takes about 3.5 to 4.5 minutes; set the job's `timeout-minutes` to 10. A GitHub deletion with no reply within 30 seconds fails its row and the rest carry on; a GitHub rate limit, or three deletions in a row with no reply, stops the run, and the deployments it didn't get to are failed rows that a re-run deletes. A GitHub error now gives GitHub's reason after the status, so a secondary rate limit no longer reads as a missing permission.

- [#1096](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1096) [`d31c54e`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/d31c54e8e11dd7636d87631fe7ce5ae1179c107a) Thanks [@andykenward](https://github.com/andykenward)! - When Wrangler fails, or is stopped by a cancel, a failed check or the 30-minute limit, the step log now shows what it wrote by then. Before, a failed run showed only Wrangler's error, and a stopped run showed nothing.

## 4.0.0

### Major Changes

- [#1070](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1070) [`b9f300e`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/b9f300ecf3074d3a1fa7dd9f7780ac77d8d073b8) Thanks [@andykenward](https://github.com/andykenward)! - **Breaking:** the deploy and workers actions now refuse to deploy a commit from a fork. A `pull_request` or `workflow_run` run whose commit is in another repository, or in one that was deleted, fails before Wrangler starts, even with `pr-number` or `branch` set, because the fork's code would run with your Cloudflare API token. Skip the job for forks, as the README's "Pull requests from forks" shows.

### Patch Changes

- [#1072](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1072) [`71a0d41`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/71a0d411985e1c5cb626b925ac3bf9dfedf3e4b6) Thanks [@andykenward](https://github.com/andykenward)! - Fix deploys that kept uploading after the action stopped them, and handle a cancelled job:

  - When a check fails (such as a missing GitHub Environment) or the upload times out, Wrangler is now really stopped. Before, only `npx` was, so the step failed but the deployment could still go live. If Cloudflare already had the deployment by then, the action now records it too, as below. It does the same if the deploy step hits an internal error.
  - When the job is cancelled, the action stops Wrangler. If Cloudflare already had the deployment, the action records it as a GitHub Deployment with an error status, so the delete action can remove it, and warns. Before, nothing recorded it. If it can't be recorded, the warning links to it in the Cloudflare dashboard. A Workers Preview that Wrangler hasn't reported yet is only found when `cloudflare-worker-name` is set, and otherwise the action warns that one may be left; a Workers production deployment isn't looked up, and the action warns that one may be live.
  - A job cancelled while the action comments or records the GitHub Deployment finishes both. GitHub has 3 seconds to take each. Before, a GitHub that didn't answer the comment left the deployment unrecorded, with no warning.

- [#1070](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1070) [`b9f300e`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/b9f300ecf3074d3a1fa7dd9f7780ac77d8d073b8) Thanks [@andykenward](https://github.com/andykenward)! - Fix which pull request a deploy comments on, and comments lost to long output:

  - `workflow_run` ignores pull requests that merge your branch into someone's fork. Their numbers belong to the fork, so the deploy failed or commented on an unrelated pull request.
  - `workflow_dispatch` no longer comments on a fork's pull request whose branch has the same name, and a run on a tag no longer comments on a pull request from a branch named like it.
  - A `workflow_run` started by a push, whose branch has no pull request, deploys without a comment instead of failing. It still fails when the branch, or its pull request, has moved on to another commit, so an older build never replaces a newer one.
  - When the Wrangler output is too long for a comment, the comment keeps the end of it. Before, GitHub refused the whole comment.

- [#1059](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1059) [`53a7b43`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/53a7b438cfa6d9d3ec474d0ea08188eb2e7966cc) Thanks [@andykenward](https://github.com/andykenward)! - Fix the delete action deleting the live deployment on `main` with `keep-latest`. `keep-latest` now counts each Cloudflare product in each GitHub Environment separately, so a preview recorded on `main` (such as a fork pull request's `workflow_run` deploy) no longer pushes out the newest production deployment. Environment names are compared ignoring case, as GitHub does. Deployments another tool made on the same branch (GitHub Pages, Vercel) are skipped, logged with a count, and no longer take a `keep-latest` slot or fail the step with "Payload is not valid". A payload of the deploy actions' shape that no longer decodes, or that records an empty Cloudflare id or name, is skipped the same way, with a warning that names up to 10 of them; the deploy actions no longer write such a payload. A deployment GitHub lists twice, when a deploy lands while the action pages through the list, is now counted and deleted once. With `keep-latest: 0` and no `github-environment`, a Workers Preview the branch deploys to is now always deleted whole, even when it holds deployments GitHub has no record of or ones another branch made through the `branch` input; with `github-environment` set, a Preview holding the branch's deployments from another environment is kept, with a warning. A Preview listing exactly 100 deployments, all deleted by this run, is no longer kept.

- [#1070](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1070) [`b9f300e`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/b9f300ecf3074d3a1fa7dd9f7780ac77d8d073b8) Thanks [@andykenward](https://github.com/andykenward)! - Security: the delete action no longer deletes your deployments for a run whose commit is in a fork. It takes the branch from the event, and a fork chooses its branch's name, so a pull request from a fork's `main` made a `workflow_run` cleanup delete the deployments of your `main`, all but the newest `keep-latest`. For a `pull_request` or `workflow_run` from a fork, or from a repository that was deleted, it now deletes nothing and warns.

- [#1091](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1091) [`1994418`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/1994418d1daa5b0238a9b54e0c15c2978a2e332a) Thanks [@andykenward](https://github.com/andykenward)! - Fix what the delete action says about each deployment. A deployment GitHub refuses to delete now fails its row and the step, even when its status was set; before, the row was ✅ and the log said it was deleted. A deployment that is gone now passes, whether another run deleted it first or only its status couldn't be set. The job summary's Error column names what is left, `Still on GitHub: the deployment and its comment: …`, in place of `Updating GitHub deployment status failed`, `Deleting GitHub deployment failed` and `Deleting the GitHub deployment or its comment failed`, or says that GitHub can't find the comment, which is already gone or hidden from `github-token`. A failed row keeps its URL and comment id when GitHub gives no reply, or when a legacy payload needs an account or project input that isn't set.

- [#1069](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1069) [`1e39440`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/1e3944069728b09ed8fae8ea3b6d6f6809ae47fd) Thanks [@andykenward](https://github.com/andykenward)! - Security: the README no longer shows how to deploy pull requests from forks, which is not supported. Its "Deploy PR Preview (Fork Safe)" example checked out the fork's code in a `workflow_run` job that holds your secrets, so anyone opening a pull request from a fork could read your Cloudflare API token. If you copied it, add the `head_repository` check from the new `workflow_run` example, and replace the token if the workflow has run for someone you don't trust.

- [#1061](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1061) [`a6bb14b`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/a6bb14bf7245269f37f871dcf471c02df79f52e1) Thanks [@andykenward](https://github.com/andykenward)! - Fix the deploy action failing a finished Pages deploy while it waits for Cloudflare. A status request with no reply now gives up after 30 seconds and is retried on the next poll; before, one request could hang for up to 5 minutes and use up the 10-minute window. Polling by deployment id, a 404 saying the deployment does not exist (`8000009`) is now retried too: Cloudflare sometimes answers that for a deployment it has just created, which failed a finished deploy. After a 429 or a 5xx, the next poll now waits as long as Cloudflare's `Retry-After` asks. Polling by id, a reply for another deployment now fails the step at once instead of reporting it. When the window runs out while Cloudflare keeps failing, the timeout message now ends with `Last error: …` naming Cloudflare's last answer. With a `wrangler-version` too old to report the deployment id, the action now takes the newest deployment of the commit on the deployed branch, so a preview job no longer reports a production deployment of the same commit.

- [#1068](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1068) [`7bf603b`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/7bf603b3bf30e9b0b2f909144f1544ffe01c6c86) Thanks [@andykenward](https://github.com/andykenward)! - Fix the delete action counting a deployment as one product and deleting it as the other. A payload that fits both the Workers shape and a Pages shape (V2's `cloudflare.projectName`, or V1's `cloudflareId`) was counted as Workers for `keep-latest` and `cloudflare-product`, then deleted with a Pages `DELETE`. A payload's `cloudflare` must now hold exactly its product's keys, so such a payload, which only an edit by hand or another tool writes, records no product: it's skipped with the malformed-payload warning, like other payloads the action can't read. The same goes for a `cloudflare` with any other key, and the deploy actions refuse to write one, and for a payload with both a `cloudflare` and a legacy `cloudflareId`.

  A required input that is only whitespace now fails with `Input required and not supplied: <input>`, as an empty one does, in all three actions; a blank optional input takes its default. The delete action's `keep-latest` is the exception: set but empty or only whitespace (an unset variable, say), it now fails with `Input required and not supplied: keep-latest` instead of meaning `0` and deleting every deployment. Omitting it still means `0`. Before, it was trimmed to an empty value and used, so a blank `cloudflare-project-name` read a legacy deployment payload with an empty project name.

- [#1065](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1065) [`e13de49`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/e13de49ab893193b77b462b1cf3396c56965f906) Thanks [@andykenward](https://github.com/andykenward)! - Fix the delete action on a `push` that deletes a branch or tag. GitHub runs that push on the default branch, so the action took the default branch as the one to clean up, and with `keep-latest: 0` deleted its production deployments. The branch now comes from the push's `ref`, as it already did for a `delete` event. The delete README now lists the events the action runs on.

  The deploy actions still fail on such a push, as before, because the deleted branch has no ref to check the GitHub Environment against. A `push` whose `ref` names no branch now fails with `context: no branch` instead of building an empty branch, which the delete action would have sent as no branch filter at all.

  The context now builds only for `pull_request`, `push`, `create`, `delete`, `workflow_dispatch` and `workflow_run`. `code_scanning_alert`, which is not a workflow trigger, now fails the delete action with `GitHub Action event name 'code_scanning_alert' not supported.`, the message the deploy actions already gave it. A `pull_request` run's branch is read from the payload's head, so a local run without `GITHUB_HEAD_REF` now gets the pull request's branch instead of its merge ref.

  For a run about a tag (a pushed, created, deleted or dispatched tag), the delete action now deletes nothing and warns. GitHub lists deployments by short name, so a tag's list also holds the deployments of a branch with the same name, which it would have deleted.

- [#1090](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1090) [`6cf6aea`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/6cf6aeaec6f16b7f6c83c8c6eb7c81afe47b41e6) Thanks [@andykenward](https://github.com/andykenward)! - Workers: report a custom domain that sets `previews_enabled` or `enabled` as the production `url` instead of the Cloudflare dashboard, and skip one with `enabled: false`, which serves Previews only. The error for a Preview without a URL now also names `previews_enabled` on a custom domain.

- [#1057](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1057) [`ac052a9`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/ac052a931d1f2551b44f9b7ce43a14a9d0d6c83b) Thanks [@dependabot](https://github.com/apps/dependabot)! - The default Wrangler is now 4.176.2, which needs Node.js 22.19 or later on the runner's `PATH` (was 22.12). Wrangler runs through `npx` on the runner's Node, not the action's own. On a runner with older Node, upgrade Node or pin `wrangler-version` to 4.171.1.

## 3.7.1

### Patch Changes

- [#1047](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1047) [`fa83ee2`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/fa83ee237cbd024e34c7c8492be0b17e6cc541f8) Thanks [@andykenward](https://github.com/andykenward)! - A `workflow_dispatch` deploy with no open pull request on its branch, such as a production deploy from the default branch, now goes ahead without a pull request comment and logs a notice, instead of failing the step with `No pull request node id found for workflow_dispatch event`. Applies to both the Pages and `/workers` actions; the GitHub Deployment is still recorded.

## 3.7.0

### Minor Changes

- [#1014](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1014) [`4369859`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/4369859e8b1769d7dbd820b7a2a147aa798fe800) Thanks [@andykenward](https://github.com/andykenward)! - `wrangler-version` must now be an exact version such as `4.160.0`. A tag or range (`latest`, `^4`) or another npm spec (`npm:…`, `github:…`, a URL) fails the step before anything is installed, because `npx` would run it with the Cloudflare API token in its environment. `npx` also installs Wrangler with lifecycle scripts disabled, so no dependency's `postinstall` sees the token.

- [#1027](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1027) [`ff49bf6`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/ff49bf684c10c25aea6540608bdfe03f0b5910c8) Thanks [@andykenward](https://github.com/andykenward)! - Add the `/workers` action, which deploys a Cloudflare Worker (static assets included) with `wrangler deploy`, or with `wrangler preview` to a Preview named after the branch, then comments on the pull request and records a GitHub Deployment like the Pages action. `/delete` now deletes Workers preview deployments too, keeps `keep-latest` deployments of each product rather than in total, and takes a new `cloudflare-product` input to delete only `pages` or `workers` deployments. It also counts a deleted Pages project as already deleted, rather than failing. Upgrade `/delete` before, or together with, adding `/workers`: older versions fail on Workers deployments.

- [#959](https://github.com/andykenward/github-actions-cloudflare-pages/pull/959) [`f5cdf2c`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/f5cdf2c3967629eade5b12ce4fa0732637c2d130) Thanks [@dependabot](https://github.com/apps/dependabot)! - Default Wrangler is now 4.171.1, which needs Node.js 22.12 or later on the runner's `PATH` (it was 22.0). It also picks up Wrangler's patched undici (GHSA-xjj6-f33q-929c). To keep an older Node.js, set `wrangler-version: 4.158.0`.

### Patch Changes

- [#945](https://github.com/andykenward/github-actions-cloudflare-pages/pull/945) [`2e4d756`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/2e4d756b70f6e50a6e6d5a8caeba26e34aa00821) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump `effect` from 4.0.1 to 4.2.1

- [#1024](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1024) [`f8421ff`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/f8421ff6fc45b5c7d208b99a81468664fdbe7ca3) Thanks [@andykenward](https://github.com/andykenward)! - Fix two problems with Wrangler's output. A deploy no longer fails when Wrangler prints more than 1 MiB (the limit is now 64 MiB, and passing it says so). Wrangler output containing a line of three backticks no longer breaks out of its code block in the pull request comment.

- [#1032](https://github.com/andykenward/github-actions-cloudflare-pages/pull/1032) [`73b2666`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/73b2666d217dd9dcdac27d7ce5eea951d4a35884) Thanks [@andykenward](https://github.com/andykenward)! - Make the actions much smaller to download: each run fetches about 0.25 MB instead of about 16 MB. The bundles in `dist/` are about 37% smaller, and the download now holds only the actions, their bundles, the agent skill and the licence.

## 3.6.1

### Patch Changes

- [#933](https://github.com/andykenward/github-actions-cloudflare-pages/pull/933) [`8571857`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/85718574a10a79fe529b420e14976dced2b74d9f) Thanks [@andykenward](https://github.com/andykenward)! - When posting the pull request comment fails after a successful deploy, warn and still record the GitHub Deployment instead of failing the step. Without that record the delete action could never find and remove the Cloudflare deployment.

- [#929](https://github.com/andykenward/github-actions-cloudflare-pages/pull/929) [`83d0ff2`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/83d0ff242e1d603f6ebabfb64faba4eff5e034f2) Thanks [@andykenward](https://github.com/andykenward)! - On a `delete` event, take the branch from the event payload. The run is on the default branch, so the delete action deleted the default branch's deployments instead of the deleted branch's.

- [#919](https://github.com/andykenward/github-actions-cloudflare-pages/pull/919) [`c2eadd5`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/c2eadd542b1789d6259d708404c8bd2850800a2b) Thanks [@andykenward](https://github.com/andykenward)! - Call the Cloudflare API with Effect's HTTP client, generated by `@effect/openapi-generator`, instead of the discontinued `openapi-fetch` / `openapi-typescript`

- [#919](https://github.com/andykenward/github-actions-cloudflare-pages/pull/919) [`c2eadd5`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/c2eadd542b1789d6259d708404c8bd2850800a2b) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps): bump `effect` from 4.0.0-rc.112 to the stable 4.0.0

- [#938](https://github.com/andykenward/github-actions-cloudflare-pages/pull/938) [`6f52718`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/6f527186db5a4ae6192a84c46e73aabe31a75980) Thanks [@andykenward](https://github.com/andykenward)! - While waiting for a Cloudflare Pages deployment, also retry a 429 or 5xx that Cloudflare answers with a JSON error envelope, not only one without a body. Wrangler retries the same statuses.

- [#932](https://github.com/andykenward/github-actions-cloudflare-pages/pull/932) [`cb2f8bc`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/cb2f8bc27ed5d664773d0dac85f40be979fcfee4) Thanks [@andykenward](https://github.com/andykenward)! - While waiting for a Cloudflare Pages deployment, retry a transient failure (no response, or a 5xx without a JSON body) on the same one-second schedule instead of failing the step after a successful upload. An error Cloudflare answers with still fails at once.

- [#916](https://github.com/andykenward/github-actions-cloudflare-pages/pull/916) [`b247422`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/b247422d036a24e1d096c1a28bddf37a4b5d7dd0) Thanks [@andykenward](https://github.com/andykenward)! - Fail a deploy as soon as Cloudflare reports the build `skipped`, with Cloudflare's skip reason and the build log link, instead of polling until the 10-minute timeout.

- [#931](https://github.com/andykenward/github-actions-cloudflare-pages/pull/931) [`c460269`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/c4602692e36636ce1b7728d3e5e84f81427e9bf2) Thanks [@andykenward](https://github.com/andykenward)! - Log wrangler's stderr on a successful deploy, so its warnings (for example a deprecated flag or a Node version notice) reach the step log instead of being dropped.

## 3.6.0

### Minor Changes

- [#884](https://github.com/andykenward/github-actions-cloudflare-pages/pull/884) [`165b8a4`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/165b8a407273bffc2d8d584f700042c9cb62a282) Thanks [@andykenward](https://github.com/andykenward)! - Every wait now has a fixed bound. The deploy action stops a `wrangler pages deploy` still running after 30 minutes (`Wrangler: timed out after 30m`) and polls Cloudflare at most 1000 times as well as for at most 10 minutes. The delete action follows at most 100 pages of GitHub's deployment listing and deletes at most the oldest 500 deployments per run, warning `delete - Deleting the oldest 500 of <n> deployments; re-run to delete the rest` when there are more.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix: failed deployments now fail the action. `run()` was called without being awaited, so a rejection became an unhandled promise rejection and the step exited `0` — a failed deploy reported success.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix: fail the step when the Cloudflare Pages build fails or is canceled. Previously the action reported success — it commented on the pull request and marked the GitHub Deployment `SUCCESS` for a broken deploy. The outputs and job summary are still written, the error links to the Cloudflare build log, and no pull request comment or GitHub Deployment is created.

- [#784](https://github.com/andykenward/github-actions-cloudflare-pages/pull/784) [`4a48332`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/4a48332c4abd4ac4224173d396a0acd5aa5f76c1) Thanks [@andykenward](https://github.com/andykenward)! - feat: use npm package openapi-fetch and generate TypeScript types from Cloudflare OpenAPI schema

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix(delete): the delete action now fails the step when any deployment could not be deleted. Previously it exited successfully even if every deletion failed, and the only sign was ❌ rows in the job summary. The remaining deployments are still deleted and the summary is still written. Per-deployment errors are now logged as warnings naming the deployment, instead of an `info` line that blamed the payload for every error.

- [#880](https://github.com/andykenward/github-actions-cloudflare-pages/pull/880) [`8f24699`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f24699a328c3d66a1be7d77fbd427e9362214ff) Thanks [@andykenward](https://github.com/andykenward)! - Add the `wrangler-comment-output` input to the deploy action. Set it to `false` to leave the Wrangler CLI output out of the pull request comment; the `wrangler` output and the job summary still have it. Defaults to `true`, so existing comments are unchanged.

### Patch Changes

- [#870](https://github.com/andykenward/github-actions-cloudflare-pages/pull/870) [`cb4b3b8`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/cb4b3b8c799e0d84e400ba0da049d274edae641c) Thanks [@andykenward](https://github.com/andykenward)! - fix: treat a whitespace-only optional input as not supplied, as before the move to Effect. `branch: ' '` ran wrangler with `--branch ''`, and a blank `wrangler-version` installed `wrangler@` instead of the default.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix: check the HTTP status of GitHub GraphQL responses. GitHub returns JSON for a 401, so an auth failure parsed cleanly and the caller silently received `data: undefined`.

- [#820](https://github.com/andykenward/github-actions-cloudflare-pages/pull/820) [`0e4ed5a`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/0e4ed5a33d13f3ad7afcad84ea9670b03c2b6907) Thanks [@dependabot](https://github.com/apps/dependabot)! - bump: wrangler from 4.86.0 to 4.113.0

- [#870](https://github.com/andykenward/github-actions-cloudflare-pages/pull/870) [`cb4b3b8`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/cb4b3b8c799e0d84e400ba0da049d274edae641c) Thanks [@andykenward](https://github.com/andykenward)! - fix: clearer error messages. A `pr-number` with no matching pull request fails with `No pull request node id found for pr-number input: <number>`, as documented, instead of GitHub's raw error JSON; an unset `github-environment` names the input; and a missing `GITHUB_EVENT_PATH` file names the file instead of failing with a `TypeError`.

- [#870](https://github.com/andykenward/github-actions-cloudflare-pages/pull/870) [`cb4b3b8`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/cb4b3b8c799e0d84e400ba0da049d274edae641c) Thanks [@andykenward](https://github.com/andykenward)! - fix: Cloudflare API errors now carry Cloudflare's reason in the failure message instead of separate annotations. A deployment the delete action finds already gone no longer leaves an error annotation on a successful run, and a non-JSON error response (e.g. an HTML 502 from Cloudflare's edge) reports its HTTP status instead of `Cannot read properties of undefined`.

- [#874](https://github.com/andykenward/github-actions-cloudflare-pages/pull/874) [`488ac73`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/488ac7341b8946ce410c3154e95f0bbf0ecf214c) Thanks [@andykenward](https://github.com/andykenward)! - fix: a Cloudflare request that is interrupted or times out now aborts the underlying fetch, and every Cloudflare failure message names the request: a `success: false` envelope without errors reports `A request to the Cloudflare API (<url>) failed.` instead of `Cloudflare Delete Deployment: fail`, an empty 2xx reply reports its status (`failed: 204 No Content`), and a missing `result` reports `failed: response missing 'result'`.

- [#875](https://github.com/andykenward/github-actions-cloudflare-pages/pull/875) [`5d41f36`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/5d41f36e58a937c2926f93d2f31111bc38386383) Thanks [@andykenward](https://github.com/andykenward)! - fix: the pull request comment puts Wrangler's output in a code block, so nothing in it is rendered as Markdown; interrupting or timing out a GitHub request now aborts it; the delete action's warnings say whether GitHub ran none of its mutations or only a later one failed.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - perf: the delete action marks each GitHub deployment inactive and deletes it (and its comment) in one GraphQL request instead of two.

- [#870](https://github.com/andykenward/github-actions-cloudflare-pages/pull/870) [`cb4b3b8`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/cb4b3b8c799e0d84e400ba0da049d274edae641c) Thanks [@andykenward](https://github.com/andykenward)! - fix: the delete action fails a row when GitHub rejects the whole delete request (e.g. a rate limit, or a request it rejects as invalid) with `Deleting GitHub deployment failed`. It was reported as deleted while the GitHub deployment remained.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix: check the GitHub Environment and find the pull request while wrangler uploads. A missing environment now stops wrangler and fails the step straight away, instead of failing after a full deploy and leaving an orphaned Cloudflare deployment.

- [#870](https://github.com/andykenward/github-actions-cloudflare-pages/pull/870) [`cb4b3b8`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/cb4b3b8c799e0d84e400ba0da049d274edae641c) Thanks [@andykenward](https://github.com/andykenward)! - fix: keep polling while Cloudflare's deploy stage is still `active`. The action treated `active` as finished, so it could record a successful GitHub Deployment before Cloudflare had finished deploying.

- [#878](https://github.com/andykenward/github-actions-cloudflare-pages/pull/878) [`9eb0336`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/9eb03368122c56da9d874502866979878373d3ba) Thanks [@andykenward](https://github.com/andykenward)! - List deployments with a plain `fetch` instead of Octokit, dropping the `@octokit-next/core` and `@octokit/plugin-paginate-rest` dependencies from the delete action. The listing now honours `GITHUB_API_URL`, so it works on GitHub Enterprise Server.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix: decode deployment payloads supplied as JSON strings. The payload was returned unparsed but typed as an object, so deletion silently read `undefined` fields.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix: escape the values written to the job summary tables. A commit message, branch name, wrangler output or delete error was inserted as raw HTML, so a pull request could inject markup into the summary; link targets are now percent-encoded, escaped, and only rendered for `http(s)` URLs.

- [#877](https://github.com/andykenward/github-actions-cloudflare-pages/pull/877) [`eb2cc71`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/eb2cc71ce07c207a9a51d5391edf8c597f86ff85) Thanks [@andykenward](https://github.com/andykenward)! - fix: the event payload in `GITHUB_EVENT_PATH` is now checked against the fields the action reads for that event, so a `pull_request` or `workflow_run` payload missing one fails the step naming the field (`GITHUB_EVENT_PATH <file> is not a <event> payload: …`) instead of failing later with an opaque error.

- [#885](https://github.com/andykenward/github-actions-cloudflare-pages/pull/885) [`962d7f5`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/962d7f51861b9bc965cea93fa00ba51f2f0da8a1) Thanks [@andykenward](https://github.com/andykenward)! - Failures that were silently tolerated are now reported. The deploy action fails when Wrangler's output file exists but cannot be read (a missing file still means an old Wrangler); the delete action's job summary shows why a deployment or comment was left behind after its status was set, and both actions keep the JSON parse error as the cause of a "non-JSON response" failure. `keep-latest` is capped at 10000 and `pr-number` at 2147483647.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - perf: bundled actions are ~70% smaller (808 KB → 233 KB each). The unused undici proxy code pulled in by `@actions/core`'s OIDC client is now tree-shaken.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix: deployment polling now gives up after 10 minutes instead of looping until the job timeout

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - security: register `cloudflare-api-token` and `github-token` with the runner's log masking. GitHub only masks values that come from `secrets.*` automatically, so a token passed from another step's output or an environment variable could previously appear unredacted in logs.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - refactor: build the action entrypoints, inputs and deployment polling on Effect

- [#870](https://github.com/andykenward/github-actions-cloudflare-pages/pull/870) [`cb4b3b8`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/cb4b3b8c799e0d84e400ba0da049d274edae641c) Thanks [@andykenward](https://github.com/andykenward)! - fix: a `github-environment` that doesn't exist fails with `GitHub Environment: Not created for <name>`, as documented. GitHub reports it as a `NOT_FOUND` error, which was shown as raw JSON that pointed at a missing permission instead.

- [#851](https://github.com/andykenward/github-actions-cloudflare-pages/pull/851) [`11bca1e`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/11bca1eb644f09d078bbcf01fbe41cdf1c47256b) Thanks [@andykenward](https://github.com/andykenward)! - chore: replace deprecated `@octokit/webhooks-schemas` / `@octokit/webhooks-types` with `@octokit/openapi-webhooks` / `@octokit/openapi-webhooks-types`

  Webhook event types now come from GitHub's official OpenAPI webhooks spec. `WorkflowEvent` and its payloads are derived from `@octokit/openapi-webhooks-types` at the type level rather than code generated, so `codegen:events` only emits the `EVENT_NAMES` runtime array. Nine event names GitHub has added since the old schema was last published are now recognised, including `projects_v2`, `repository_ruleset` and `sub_issues`.

  The new schema is stricter about nullability, so a `workflow_run` event with a `null` `head_branch` now fails with `context: no head_branch in workflow_run event` instead of silently producing an empty ref.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix: report the reason a Cloudflare deployment delete failed, instead of logging only the deployment id

- [#851](https://github.com/andykenward/github-actions-cloudflare-pages/pull/851) [`11bca1e`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/11bca1eb644f09d078bbcf01fbe41cdf1c47256b) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps): bump `@octokit/plugin-paginate-rest` from 14.0.0 to 15.0.0

- [#854](https://github.com/andykenward/github-actions-cloudflare-pages/pull/854) [`dbdba21`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/dbdba21e8e6fb1efa2a78aa5fd729d2ab8013ace) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps-dev): migrate changesets to v3 — bump `@changesets/cli` from 2.31.1 to 3.0.1 and `@changesets/changelog-github` from 0.7.0 to 1.0.0

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix: poll the deployment wrangler created, by its id, rather than the newest deployment for the commit. On a re-run for the same commit, the action could report the previous deployment's id, URL and status. Wranglers too old to write an output file fall back to the old lookup.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix: retry instead of failing when Cloudflare has not yet registered a deployment. The first poll after wrangler returns treated this expected race as fatal.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix: a failed step now reports a one-line error, e.g. `Input required and not supplied: cloudflare-api-token`, instead of a stack trace or (in the delete action) the whole error object serialised as JSON. The full error is still logged when step debug logging is enabled.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix: stop writing the Cloudflare API token into the global process environment. It is now scoped to the wrangler child process, and both API tokens are redacted.

- [#797](https://github.com/andykenward/github-actions-cloudflare-pages/pull/797) [`85ee7f4`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/85ee7f48befccb4a12dd5a60dbf03d7547f0b3d2) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): bump undici from 7.24.4 to 7.28.0

- [#847](https://github.com/andykenward/github-actions-cloudflare-pages/pull/847) [`aa08c78`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/aa08c782e5b06acb4af298c55bbf3a69bb4a835d) Thanks [@andykenward-pr-automation](https://github.com/apps/andykenward-pr-automation)! - GitHub GraphQL schema update

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix: a missing or misconfigured GitHub Environment no longer produces two identical error annotations.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix: bound concurrency to 5 when deleting deployments, rather than firing every deployment at Cloudflare and GitHub at once

- [#803](https://github.com/andykenward/github-actions-cloudflare-pages/pull/803) [`7bd6718`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/7bd671840bd5f43f500775ecea7852bb62fa96e1) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): bump graphql to 17.0.2 and the @graphql-codegen toolchain (cli 7.2.0, client-preset 6.1.0) — the newer codegen supports graphql-js v17, fixing the "spread.directives is not iterable" codegen failure

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - fix: validate the workflow event name and guard parsing of the event payload file

- [#873](https://github.com/andykenward/github-actions-cloudflare-pages/pull/873) [`1b6a22e`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/1b6a22e5caaa4ce6947ff6b445c8581a71ec438b) Thanks [@andykenward](https://github.com/andykenward)! - fix: validate inputs before anything runs, reporting each as `Input '<name>' is invalid: …`. `pr-number` must be a positive whole number (`12abc` was read as `12`), `keep-latest` must be `0` or more (`-1` deleted only the oldest deployment), a missing `working-directory` is an invalid input rather than a crash, and a missing `github-environment` fails the deploy before Wrangler uploads anything.

- [#853](https://github.com/andykenward/github-actions-cloudflare-pages/pull/853) [`8f2bdb0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8f2bdb033884cb8a2558b40c2177fa1a27cbee17) Thanks [@andykenward](https://github.com/andykenward)! - security: wrangler's output is now logged inside a `stop-commands` block with a random token, so a line in it that looks like a workflow command (`::…`) is printed rather than executed by the runner.

- [#803](https://github.com/andykenward/github-actions-cloudflare-pages/pull/803) [`7bd6718`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/7bd671840bd5f43f500775ecea7852bb62fa96e1) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore: @actions/core undici bump

- [#790](https://github.com/andykenward/github-actions-cloudflare-pages/pull/790) [`3428e72`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/3428e7229fb6950c6b0d503fc23794442f2bbc99) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): bump esbuild from 0.28.0 to 0.28.1

- [#876](https://github.com/andykenward/github-actions-cloudflare-pages/pull/876) [`8b8a18c`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8b8a18cd78fdc466d3367ee28b82f560cd4aab78) Thanks [@andykenward](https://github.com/andykenward)! - fix: a failed Wrangler upload fails the step with Wrangler's own error output rather than the `Command failed: npx …` line that preceded it; a job summary that cannot be written reports `Create Deployment: <reason>`; and a rejection that is a plain object is reported as JSON instead of `[object Object]`.

## 3.5.0

### Minor Changes

- [#776](https://github.com/andykenward/github-actions-cloudflare-pages/pull/776) [`b458526`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/b45852688a5ff934474b1dc7be2327ae66ec6944) Thanks [@anthropic-code-agent](https://github.com/apps/anthropic-code-agent)! - feat: Overwrite branch name for deployments to Cloudflare

### Patch Changes

- [#757](https://github.com/andykenward/github-actions-cloudflare-pages/pull/757) [`44b9e8f`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/44b9e8f2395fa4ad33f75ca7caa00a74483a76b0) Thanks [@andykenward](https://github.com/andykenward)! - fix: build failure now terminate polling

- [#760](https://github.com/andykenward/github-actions-cloudflare-pages/pull/760) [`06c6105`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/06c610523452c8c7b27f978331089bc99f8a4399) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): upgrade @graphql-codegen/client-preset from 5.3.0 to 6.0.0

- [#760](https://github.com/andykenward/github-actions-cloudflare-pages/pull/760) [`06c6105`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/06c610523452c8c7b27f978331089bc99f8a4399) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): bump graphql from 16.13.2 to 16.14.0

- [#746](https://github.com/andykenward/github-actions-cloudflare-pages/pull/746) [`5de31a3`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/5de31a3317793fffeb2ba429af27d20e88586ccf) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump @actions/core from 3.0.0 to 3.0.1

- [#753](https://github.com/andykenward/github-actions-cloudflare-pages/pull/753) [`4549d45`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/4549d45516bbadbd9147b5f73d755ad058f0002d) Thanks [@andykenward](https://github.com/andykenward)! - Update GitHub API GraphQL schema to latest using GitHub Action. The NPM package [@octokit/graphql-schema](https://github.com/octokit/graphql-schema) is outdated due to https://github.com/octokit/graphql-schema/issues/1030

- [#757](https://github.com/andykenward/github-actions-cloudflare-pages/pull/757) [`44b9e8f`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/44b9e8f2395fa4ad33f75ca7caa00a74483a76b0) Thanks [@andykenward](https://github.com/andykenward)! - refactor: setTimeout NODE_ENV check for tests

- [#760](https://github.com/andykenward/github-actions-cloudflare-pages/pull/760) [`06c6105`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/06c610523452c8c7b27f978331089bc99f8a4399) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): upgrade @graphql-codegen/cli from 6.3.1 to 7.0.0

- [#756](https://github.com/andykenward/github-actions-cloudflare-pages/pull/756) [`e3ed3ad`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/e3ed3ad56c43ff7d89b26b60b985b75243761b6e) Thanks [@andykenward](https://github.com/andykenward)! - refactor: graphql operations

- [#757](https://github.com/andykenward/github-actions-cloudflare-pages/pull/757) [`44b9e8f`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/44b9e8f2395fa4ad33f75ca7caa00a74483a76b0) Thanks [@andykenward](https://github.com/andykenward)! - refactor: switch from exec to execFile. Stops risk of spaces or special characters breaking the command.

## 3.4.0

### Minor Changes

- [#732](https://github.com/andykenward/github-actions-cloudflare-pages/pull/732) [`1c10be0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/1c10be0363ff8245ae5ae8f0587f8ffb793ffbfe) Thanks [@andykenward](https://github.com/andykenward)! - Added support for the GitHub workflow_run event to enable fork-safe preview deployments and pull request comments. [#729](https://github.com/andykenward/github-actions-cloudflare-pages/issues/729)

- [#737](https://github.com/andykenward/github-actions-cloudflare-pages/pull/737) [`e0a8f58`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/e0a8f589a2247d56806fb0a32979f406eebe3fe8) Thanks [@andykenward](https://github.com/andykenward)! - feat: support a input pr-number to override the event logic. Useful for forked PRs. [#729](https://github.com/andykenward/github-actions-cloudflare-pages/issues/729)

### Patch Changes

- [#738](https://github.com/andykenward/github-actions-cloudflare-pages/pull/738) [`5f1b2d8`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/5f1b2d84e92b6daa1e891021bdce8480468224d8) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): bump wrangler from 4.75.0 to 4.86.0

- [#736](https://github.com/andykenward/github-actions-cloudflare-pages/pull/736) [`947c9c2`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/947c9c21c3b9cc239063c7847cdad8f033d691aa) Thanks [@andykenward](https://github.com/andykenward)! - fix: delete action use node24

## 3.3.2

### Patch Changes

- [#704](https://github.com/andykenward/github-actions-cloudflare-pages/pull/704) [`2b7ebba`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/2b7ebba306d99a5916db821703a42e804f1ca25c) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps-dev): replace prettier with oxfmt for code formatting

- [#708](https://github.com/andykenward/github-actions-cloudflare-pages/pull/708) [`9c3e5b6`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/9c3e5b611f60cffad0ac9fdf68b755963f0905d8) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): bump undici from 7.22.0 to 7.24.0

- [#694](https://github.com/andykenward/github-actions-cloudflare-pages/pull/694) [`3dd06dc`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/3dd06dc75bbfb2d6aa40d9f5adf1b713c36d5906) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump wrangler from 4.67.0 to 4.71.0

- [#712](https://github.com/andykenward/github-actions-cloudflare-pages/pull/712) [`7790067`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/7790067297a7383fdca6ca3309c4f21a9f3b9f42) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump wrangler from 4.71.0 to 4.75.0

## 3.3.1

### Patch Changes

- [`3c5a8f2`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/3c5a8f218a2d3ebca6bafdcc261ac73ae3e40e25) Thanks [@andykenward](https://github.com/andykenward)! - @octokit/plugin-paginate-rest upgraded from 13.1.1 to 14.0.0

- [#693](https://github.com/andykenward/github-actions-cloudflare-pages/pull/693) [`0843ec3`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/0843ec35c607bf3c1717bdb0603a32986af0c976) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): upgrade @actions/core from 1.11.1 to 3.0.0 #693

- [#692](https://github.com/andykenward/github-actions-cloudflare-pages/pull/692) [`d306ffd`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/d306ffdacd172bd01e403e63b9fcf6cd8f54e6f5) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump wrangler from 4.59.1 to 4.67.0 #692

- [`6776129`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/6776129de15ac78164186d6826791e42462eb8de) Thanks [@andykenward](https://github.com/andykenward)! - throw errors with cause

- [#662](https://github.com/andykenward/github-actions-cloudflare-pages/pull/662) [`a1c26f2`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/a1c26f25aa0307e43196b0ba86c5fbfd0c7add4d) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): bump esbuild from 0.25.9 to 0.27.3 #662

## 3.3.0

### Minor Changes

- [#672](https://github.com/andykenward/github-actions-cloudflare-pages/pull/672) [`9679106`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/967910678874247accbefdc4860cde852187c1e2) Thanks [@dependabot](https://github.com/apps/dependabot)! - Upgrade default version of wrangler from 4.51.0 to 4.59.1 to fix https://github.com/andykenward/github-actions-cloudflare-pages/security/dependabot/64

## 3.2.0

### Minor Changes

- [`5cc518b`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/5cc518bcac1841380c90931298c080fe1bc5b46e) Thanks [@andykenward](https://github.com/andykenward)! - Use an exact version of wrangler as the default version. This avoids using a version published that may have a potential security issue.

## 3.1.0

### Minor Changes

- [#616](https://github.com/andykenward/github-actions-cloudflare-pages/pull/616) [`705addb`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/705addba382864cf22a0387da0712ef8dc9da02b) Thanks [@andykenward](https://github.com/andykenward)! - Upgrade action from node.js 20 to 24

### Patch Changes

- [#602](https://github.com/andykenward/github-actions-cloudflare-pages/pull/602) [`d7070e4`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/d7070e464556736c889cc4b476e57d7b8bfe494d) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump wrangler from 4.13.2 to 4.34.0

- [#589](https://github.com/andykenward/github-actions-cloudflare-pages/pull/589) [`ca8c960`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/ca8c9600f4b165747242bce4b1ec33177f69ab54) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump @octokit/plugin-paginate-rest from 13.0.1 to 13.1.0

- [#622](https://github.com/andykenward/github-actions-cloudflare-pages/pull/622) [`b47c847`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/b47c847cb72314c4a287b8e5ef14e7e73f7a1735) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): bump esbuild from 0.25.8 to 0.25.9

## 3.0.1

### Patch Changes

- [#571](https://github.com/andykenward/github-actions-cloudflare-pages/pull/571) [`9104c81`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/9104c81d805e2e3d546c2a9a53a56c0d834caeab) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump @octokit/plugin-paginate-rest from 12.0.0 to 13.0.1

- [#551](https://github.com/andykenward/github-actions-cloudflare-pages/pull/551) [`8c337dc`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/8c337dcf47b1939da9409c55b2a44f0f8451a2b7) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore: bump wrangler from ^4.6.0 to ^4.13.2

- [#574](https://github.com/andykenward/github-actions-cloudflare-pages/pull/574) [`d317ec0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/d317ec0c14b4da929c44910ce8ea0830114f4d76) Thanks [@dependabot](https://github.com/apps/dependabot)! - bump @octokit-next/core from 2.8.0 to 3.0.0

- [`7a65fea`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/7a65fea07373fb108f7892398ebc0c9bc2425478) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps): bump @octokit/plugin-paginate-rest from 11.6.0 to 12.0.0 in the octokit group (#548)

- [#567](https://github.com/andykenward/github-actions-cloudflare-pages/pull/567) [`b40b8e1`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/b40b8e1c4b680aaa34f9581c0356e9018c9d9040) Thanks [@andykenward](https://github.com/andykenward)! - feat: setup [knip](https://knip.dev) to help declutter project

## 3.0.0

### Major Changes

- [#535](https://github.com/andykenward/github-actions-cloudflare-pages/pull/535) [`a7f06d0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/a7f06d049e511b4482607c01a4cda7f6f54263e8) Thanks [@andykenward](https://github.com/andykenward)! - feat: upgrade default wrangler from ^3.107.2 to ^4.6.0

### Patch Changes

- [#535](https://github.com/andykenward/github-actions-cloudflare-pages/pull/535) [`a7f06d0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/a7f06d049e511b4482607c01a4cda7f6f54263e8) Thanks [@andykenward](https://github.com/andykenward)! - chore(dep): bump @octokit/plugin-paginate-rest from 11.4.3 to 11.6.0

- [#520](https://github.com/andykenward/github-actions-cloudflare-pages/pull/520) [`5379212`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/5379212d8b44abdc4b2583c3996bb19c66901f22) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): bump @octokit/graphql-schema from 15.25.0 to 15.26.0

- [#520](https://github.com/andykenward/github-actions-cloudflare-pages/pull/520) [`5379212`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/5379212d8b44abdc4b2583c3996bb19c66901f22) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump @octokit/plugin-paginate-reset from 11.4.1 to 11.4.3

## 2.5.1

### Patch Changes

- [`b540ab9`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/b540ab9467cb8ee59e7a90738c2368813e352a8b) Thanks [@dependabot[bot]](https://github.com/dependabot%5Bbot%5D)! - chore(deps): bump @octokit/endpoint in the npm_and_yarn group

- [#508](https://github.com/andykenward/github-actions-cloudflare-pages/pull/508) [`0c50a60`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/0c50a605286334decd18a6fd75d17c880bdd9762) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): bump @graphql-codegen/cli from 5.0.4 to 5.0.5

  chore(deps-dev): bump @graphql-codegen/client-preset from 4.6.1 to 4.6.2

- [#505](https://github.com/andykenward/github-actions-cloudflare-pages/pull/505) [`bccb816`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/bccb816671788005aa13d7a9e22109bc936fa6bc) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump @octokit/plugin-paginate-rest from 11.4.0 to 11.4.1 in the npm_and_yarn group

## 2.5.0

### Minor Changes

- [`d5efd99`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/d5efd9904385ec0f323c7557ea59c5aa474d01cc) Thanks [@andykenward](https://github.com/andykenward)! - bump wrangler default version from ^3.73.0 to ^3.107.2

### Patch Changes

- [`27caa51`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/27caa510d2fe19a69c77a34fe22e8fe2b7899eca) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps): bump undici

- [`c7ccb49`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/c7ccb49f6dec266d6f9b9293d673c30473a55547) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps-dev): bump esbuild from 0.24.2 to 0.25.0

- [`4ccc82d`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/4ccc82d2f2972febf56c97569cbf1ff56dda2a99) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps): bump @octokit/plugin-paginate-rest from 11.3.5 to 11.4.0

## 2.4.1

### Patch Changes

- [`cfb3898`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/cfb389840bd4d144429ad11df9b8540aa6bb660b) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps): bump `"@actions/core"` from `1.10.1` to `1.11.1`

## 2.4.0

### Minor Changes

- [#424](https://github.com/andykenward/github-actions-cloudflare-pages/pull/424) [`18cd3d0`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/18cd3d0e58403f13d6af98434234100301311059) Thanks [@andykenward](https://github.com/andykenward)! - support workflow_dispatch event. If the branch used for the action has an open pull request a comment be added.

## 2.3.3

### Patch Changes

- [#418](https://github.com/andykenward/github-actions-cloudflare-pages/pull/418) [`2be9de7`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/2be9de78d1d1f16756308985369477bd101bce3f) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump wrangler from 3.73.0 to 3.78.2

- [`7c27466`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/7c27466470ed5bfea184e89196bbaf52a62b46fa) Thanks [@andykenward](https://github.com/andykenward)! - feat: input of wrangler-version to override default version of wrangler used to deploy to cloudflare

## 2.3.2

### Patch Changes

- [`e70e809`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/e70e809757d3ceaa1ea86f81eb54d592452fbbc8) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps): bump @octokit/plugin-paginate-rest from 11.3.0 to 11.3.3

- [`c8017ea`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/c8017eaae35c6a7581f3711fa969a15184285dcf) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps): bump wrangler from 3.72.2 to 3.73.0

- [`926faf7`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/926faf722306ddebcb0e7df6460f9db3fe1a3546) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps): bump wrangler from 3.62.0 to 3.72.2

## 2.3.1

### Patch Changes

- [#384](https://github.com/andykenward/github-actions-cloudflare-pages/pull/384) [`47db26a`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/47db26ad73bc7f74cb61fe9bb0c1bd891b53a537) Thanks [@andykenward](https://github.com/andykenward)! - ESLint upgrade to 9

- [`4eb722c`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/4eb722c67d0559c629b168af5bf09de60df8c7d3) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps-dev): bump @octokit/graphql-schema from 15.15.0 to 15.18.0

- [#386](https://github.com/andykenward/github-actions-cloudflare-pages/pull/386) [`4f3fa1c`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/4f3fa1c418a0f0626dd67f53412284db47c5a74e) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump wrangler from 3.61.0 to 3.62.0

- [#379](https://github.com/andykenward/github-actions-cloudflare-pages/pull/379) [`3e64f3e`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/3e64f3e306515e5bc2e19b335835fb7c07d0b3e7) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump wrangler from 3.53.1 to 3.61.0

- [#383](https://github.com/andykenward/github-actions-cloudflare-pages/pull/383) [`4a04751`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/4a04751a6991f48d1514bb98e2ff77fd96a1951a) Thanks [@andykenward](https://github.com/andykenward)! - test: remove need for checking process.env in test environment.

- [`21b577d`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/21b577d78080e66009bd21627fada671d7c30d86) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps-dev): bump @octokit/graphql-schema from 15.22.0 to 15.23.0

- [#380](https://github.com/andykenward/github-actions-cloudflare-pages/pull/380) [`9bd64a6`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/9bd64a6d6a27a73c68b4d6c9bbd7947a444af788) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): bump @octokit/graphql-schema from 15.18.0 to 15.22.0

## 2.3.0

### Minor Changes

- [#352](https://github.com/andykenward/github-actions-cloudflare-pages/pull/352) [`1c3239a`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/1c3239ab32fe3b06261d7567552ef23bbfb0df3c) Thanks [@andykenward](https://github.com/andykenward)! - feat: delete workflow keep-latest number of deployments.

### Patch Changes

- [#351](https://github.com/andykenward/github-actions-cloudflare-pages/pull/351) [`4d75383`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/4d753837003958d92bb89c83e4edd8f62f343d84) Thanks [@dependabot](https://github.com/apps/dependabot)! - feat(deps): bump wrangler from 3.53.0 to 3.53.1

## 2.2.0

### Minor Changes

- [#341](https://github.com/andykenward/github-actions-cloudflare-pages/pull/341) [`d7aa1cd`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/d7aa1cdc2001eb319f0c75d13fb14531e307652f) Thanks [@andykenward](https://github.com/andykenward)! - refactor: replace [@unlike/github-actions-core](https://www.npmjs.com/package/@unlike/github-actions-core) with [@actions/core](https://www.npmjs.com/package/@actions/core) . It increases the bundle size from 30.6kb to 600.5kb because of [actions/toolkit#1436](https://github.com/actions/toolkit/issues/1436) & [actions/toolkit#1697](https://github.com/actions/toolkit/issues/1697). But we no longer want to maintain the fork of that repo. Rather they fix these issues.

### Patch Changes

- [`b5d3187`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/b5d3187554abb5073fbfea0a101b4ce221933f92) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps): bump @octokit/plugin-paginate-rest from 11.1.1 to 11.2.0

- [#346](https://github.com/andykenward/github-actions-cloudflare-pages/pull/346) [`44d1334`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/44d1334e30a8d8bbf7ab32dea17b5b6286ed11ff) Thanks [@andykenward](https://github.com/andykenward)! - feat(deps): bump @octokit/plugin-paginate-rest from 11.2.0 to 11.3.0

- [#346](https://github.com/andykenward/github-actions-cloudflare-pages/pull/346) [`5d78212`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/5d782129627c0f4b1abcd218582396f86d4cbde7) Thanks [@andykenward](https://github.com/andykenward)! - feat(deps): bump wrangler from 3.51.2 to 3.53.0

## 2.1.0

### Minor Changes

- [`41d9f3c`](https://github.com/andykenward/github-actions-cloudflare-pages/commit/41d9f3ce5375090c0a75cd0c4ec8cc2b91ca5943) Thanks [@andykenward](https://github.com/andykenward)! - rename unlike-ltd to andykenward. Transfer of repo owner.

## 2.0.0

### Major Changes

- [#291](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/291) [`824753d`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/824753d77273786b4e4dc36ef92ee596d0025fd3) Thanks [@andykenward](https://github.com/andykenward)! - - **BREAKING CHANGES:** use the sub-action `unlike-ltd/github-actions-cloudflare-pages/delete` to delete deployments. The main action `unlike-ltd/github-actions-cloudflare-pages` no longer deletes any deployments.
  - **BREAKING CHANGES:** new payload format saved to the GitHub deployments to allow for the sub-action `unlike-ltd/github-actions-cloudflare-pages/delete` to work. To support the older payload the action inputs of `cloudflare-account-id` & `cloudflare_project_name` are required. If an older payload is found and the action inputs are missing, it will silently error and continue; but output in the job summary the deployment.

### Patch Changes

- [`c8b06d3`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/c8b06d3bbdbe571ff33fc9ad5cd716e0cb4fd657) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps-dev): bump eslint dep

- [`fa7dc9d`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/fa7dc9df266d4fb4b3497100f856830c7965a50a) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps-dev): bump @octokit packages

- [`9ac63c7`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/9ac63c77ce83eed3db12dbef20ab98c7a7708465) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps): bump @unlike/github-actions-core from 1.1.1 to 1.1.2

- [`cd858e3`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/cd858e3b2a437604e7f7bbc17cd892e30df8f392) Thanks [@andykenward](https://github.com/andykenward)! - feat(deps): bump @unlike/github-actions-core from 1.0.0 to 1.1.1

- [#330](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/330) [`174129b`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/174129bd26a7667dd38e6186bd5e93d8a31340d5) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump wrangler from 3.37.0 to 3.51.2

- [`1660ebe`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/1660ebee8fe8faea03243e98070c1d2d663f3733) Thanks [@andykenward](https://github.com/andykenward)! - feat(deps): bump @octokit-next/core from 2.7.1 to 2.8.0

- [`09a25c6`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/09a25c6ee3c9cbfd91b93364e9afbb567fe3430f) Thanks [@andykenward](https://github.com/andykenward)! - feat(deps): upgrade @octokit/plugin-paginate-rest from 10.0.0 to 11.0.0

- [#331](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/331) [`a484fbd`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/a484fbd8db123e52ce63d4082c0dfe30b6ae6ed7) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump the octokit npm packages

## 1.3.2

### Patch Changes

- [#277](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/277) [`6a049b5`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/6a049b5e6d0d588443ef47cab80f662c6d6f99d8) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): bump @octokit/graphql-schema from 15.2.0 to 15.3.0
  chore(deps-dev): bump @octokit/webhooks-schemas from 7.3.2 to 7.4.0
  chore(deps-dev): bump @octokit/webhooks-types from 7.3.2 to 7.4.0

- [#281](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/281) [`3cb82ad`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/3cb82ad6d6ceb02c10e10471747847390ce6d3d9) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump wrangler from 3.32.0 to 3.37.0

- [#282](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/282) [`47de0c7`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/47de0c7017aaf3e6fd519b12a1c6ae2bc55ea458) Thanks [@andykenward](https://github.com/andykenward)! - feat: support input `working-directory` for `wrangler` cli command

## 1.3.1

### Patch Changes

- [#269](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/269) [`12ada06`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/12ada069b766d7129a6c92805c0394337ebcd331) Thanks [@andykenward](https://github.com/andykenward)! - feat: get GitHub deployments based on branch & environment

## 1.3.0

### Minor Changes

- [#256](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/256) [`eac850d`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/eac850d5ebd29a0f4152a1ab7d6a9d56cfb43a8a) Thanks [@andykenward](https://github.com/andykenward)! - feat: wrangler output shown in summary and PR comment

- [#252](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/252) [`4048f91`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/4048f91dba786d67c669738bbe6819dd35a429bd) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): Updates `wrangler` from 3.28.1 to 3.32.0

### Patch Changes

- [#255](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/255) [`21dce1a`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/21dce1a3e306226ff145f9a9998d096e5f44fad7) Thanks [@andykenward](https://github.com/andykenward)! - docs: permissions

- [#255](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/255) [`4627ef3`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/4627ef3085643829b237345e6a0f86daa6c668b9) Thanks [@andykenward](https://github.com/andykenward)! - feat: enable esbuild minifying

- [`75c03ec`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/75c03ec2a37dae5536cca1c13edf5deac0505a11) Thanks [@andykenward](https://github.com/andykenward)! - Error on unsupported GitHub Action event name

- [`fffd89b`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/fffd89b51399a3cfae646a2496604bc64510b75b) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps-dev): bump @graphql-codegen/client-preset from 4.2.2 to 4.2.4

- [#248](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/248) [`7c79d45`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/7c79d459deae6df8d39e8dd842ff4f1d5c0d786e) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): upgrade @octokit/plugin-paginate-rest from 9.1.5 to 10.0.0. Which is now [ESM](https://github.com/octokit/plugin-paginate-rest.js/pull/596) and we can tree shake.

  chore(deps-dev): bump @octokit/graphql-schema from 14.56.0 to 14.56.0

- [#255](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/255) [`19f26f7`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/19f26f7be493025857be5f7e816f4cd34823c551) Thanks [@andykenward](https://github.com/andykenward)! - feat: call setFailed for missing GitHub environments

- [#255](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/255) [`1814865`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/18148659a99d53bed9aed62d942d7dddcaa220ca) Thanks [@andykenward](https://github.com/andykenward)! - refactor: remove usage of barrel files

- [`3f3692c`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/3f3692c8409e8883cc98a94f45dce298343301c8) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps-dev): upgrade @octokit/graphql-schema from 14.58.0 to 15.2.0

- [`091175e`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/091175e145a592703139c426e6c558b656fa04da) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps-dev): bump esbuild from 0.20.0 to 0.20.1

- [#232](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/232) [`fcb1d78`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/fcb1d780fbb54c56bb32fb66cb6494a68dca573d) Thanks [@andykenward](https://github.com/andykenward)! - test: enable vitest reporter for github-action. Bump vitest from 1.3.0 to 1.3.1. Bump eslint-plugin-vitest from 0.3.22 to 0.3.24.

## 1.2.0

### Minor Changes

- [#223](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/223) [`e4ea179`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/e4ea17979d32e89b8713d272bc576b2fd27fa72b) Thanks [@andykenward](https://github.com/andykenward)! - Now polls the Cloudflare Pages API deployments endpoint every 1 second for the current status of the matching commit hash, if the status is not "idle" it will stop polling and continue the action. This fixes the issue #222 , where the PR comment would have the wrong preview URL.

  CLOSES #222

## 1.1.3

### Patch Changes

- [#216](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/216) [`88b82bc`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/88b82bcc14181e54262e91dcbed509a7489e5578) Thanks [@dependabot](https://github.com/apps/dependabot)! - Updates @octokit/graphql-schema from 14.46.0 to 14.55.1
  Updates @octokit/webhooks-schemas from 7.3.1 to 7.3.2
  Updates @octokit/webhooks-types from 7.3.1 to 7.3.2

- [#188](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/188) [`b6d3336`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/b6d333602ca07945ee7b2f912610f08442fc90a6) Thanks [@dependabot](https://github.com/apps/dependabot)! - bump the cloudflare from 3.22.1 to 3.22.4

- [#218](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/218) [`3e0e7d7`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/3e0e7d73d72e34001d635b51e638a25b9f72f4b7) Thanks [@dependabot](https://github.com/apps/dependabot)! - bump wrangler from 3.22.4 to 3.28.1

## 1.1.2

### Patch Changes

- [`ff5af80`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/ff5af80c1fca02633c244eb8fc3e765208d93140) Thanks [@andykenward](https://github.com/andykenward)! - chore(deps): bump @octokit/plugin-paginate-rest 9.1.2 to 9.1.5
  chore(deps): upgrade @unlike/github-actions-core 0.1.2 to 1.0.0
  chore(deps-dev): bump @octokit/graphql-schema 14.39.0 to 14.46.0

- [#174](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/174) [`f5b3e48`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/f5b3e4808f54b070ebe682561f6815103475867e) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump wrangler from 3.15.0 to 3.22.1

## 1.1.1

### Patch Changes

- [#139](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/139) [`8036be3`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/8036be3dfee4bf741fec80bbc2f8631f261a6f53) Thanks [@andykenward](https://github.com/andykenward)! - refactor usage of undici to use @types/node

- [#143](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/143) [`801be33`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/801be33d5cfd2ec2305542685a304b8abbe04907) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): upgrade @octokit/plugin-paginate-rest to 9.1.2

- [#142](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/142) [`4367350`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/4367350f471bab3298536bacbe7bbd0bc5876795) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps): bump wrangler from 3.8.0 to 3.15.0

## 1.1.0

### Minor Changes

- [#112](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/112) [`9a13d39`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/9a13d399548d0c1f37b9590e88f58e581bcd54a9) Thanks [@andykenward](https://github.com/andykenward)! - Use GitHub Action NodeJS 20 instead of actions/setup-node

## 1.0.0

### Major Changes

- [#110](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/110) [`983d2fc`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/983d2fc638e97131bcbdbaa349bb1502740ed169) Thanks [@andykenward](https://github.com/andykenward)! - Node 20

## 0.2.0

### Minor Changes

- [#86](https://github.com/unlike-ltd/github-actions-cloudflare-pages/pull/86) [`f8d42fb`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/f8d42fb953c8240fdf3bb942cd50820514c864dc) Thanks [@andykenward](https://github.com/andykenward)! - replace execa with exec from node:child_process

### Patch Changes

- [`3acff2f`](https://github.com/unlike-ltd/github-actions-cloudflare-pages/commit/3acff2f8996c29d144709f6862b7c7691f8641e6) Thanks [@andykenward](https://github.com/andykenward)! - bump wrangler to 3.5.0

## 0.1.1

### Patch Changes

- e05143d: refactor: use wrangler version from package.json
- 7db8360: chore(deps): bump @unlike/github-actions-core to 0.1.2
- fc5ad34: chore(deps-dev): bump @octokit/graphql-schema to 14.24.1
- 8c166b8: refactor: file & function naming convention. Improved usage of getInput & env mocking
- 9fc3d98: chore(deps): bump wrangler to 3.4.0
- c3e5e3e: chore(deps): bump execa to 7.2.0

## 0.1.0

### Minor Changes

- e1dbbb5: feat: production branch delete old deployments but latest 5

### Patch Changes

- 232de83: fix: get github deployments using branch instead of ref
- 77913d1: chore(deps-dev): bump @octokit-next/core to 2.7.1
- 1eea162: custom GitHub preview schema for types
- 23e11ac: feat: catch cloudflare manual deployment deletions so we delete github deployments

## 0.0.1

### Patch Changes

- 6984818: Add comment to pull request detailing the cloudflare pages deployment
- 50b305a: use node 18 along with built-in fetch
- 2e4d4d0: Use GitHub Environments & Deployments to sync with Cloudflare pages deployments
- 9e802bb: feat: add payload to github deployment that contains infomation to delete
- 52f8385: refactor: github action input keys
- 4d8f9b8: docs
