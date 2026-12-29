---
'github-actions-cloudflare-pages': patch
---

Fix the delete action on a `push` that deletes a branch or tag. GitHub runs that push on the default branch, so the action took the default branch as the one to clean up, and with `keep-latest: 0` deleted its production deployments. The branch now comes from the push's `ref`, as it already did for a `delete` event. The delete README now lists the events the action runs on.

The deploy actions still fail on such a push, as before, because the deleted branch has no ref to check the GitHub Environment against. A `push` whose `ref` names no branch now fails with `context: no branch`.

The context now builds only for `pull_request`, `push`, `create`, `delete`, `workflow_dispatch` and `workflow_run`. `code_scanning_alert`, which is not a workflow trigger, now fails the delete action with `GitHub Action event name 'code_scanning_alert' not supported.`, the message the deploy actions already gave it. A `pull_request` run's branch is read from the payload's head, so a local run without `GITHUB_HEAD_REF` now gets the pull request's branch instead of its merge ref.

For a run about a tag (a pushed, created, deleted or dispatched tag), the delete action now deletes nothing and warns. GitHub lists deployments by short name, so a tag's list also holds the deployments of a branch with the same name, which it would have deleted. A `workflow_run` is the exception: its event doesn't say that the run was for a tag, so a cleanup there still deletes the deployments of the tag and of a branch with the same name. Cleaning up a branch also still deletes those of a tag named like it.
