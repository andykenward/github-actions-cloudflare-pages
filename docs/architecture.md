# Architecture

How the code in [`src/`](../src/) fits together, for contributors. For using the actions, see [README.md](../README.md) (deploy), [workers/README.md](../workers/README.md) (workers) and [delete/README.md](../delete/README.md) (delete).

This repository ships three GitHub Actions from one codebase:

- **deploy** ([`action.yml`](../action.yml) → `src/deploy/`) uploads a directory to Cloudflare Pages with wrangler, waits for the build, comments on the pull request and records a GitHub Deployment.
- **workers** ([`workers/action.yml`](../workers/action.yml) → `src/workers/`) runs `wrangler deploy` or `wrangler preview` for a Cloudflare Worker, then comments and records a GitHub Deployment the same way.
- **delete** ([`delete/action.yml`](../delete/action.yml) → `src/delete/`) finds a branch's GitHub Deployments and deletes each one from Cloudflare (Pages or Workers) and GitHub.

The deploy actions write a payload onto every GitHub Deployment; the delete action reads it back to find the Cloudflare deployment. That payload is the only link between them.

> **Keep this file current.** A change to a flow, service, layer or module in `src/` updates the matching diagram and the [module index](#module-index) in the same pull request. Nothing checks it automatically.

## Module map

Who calls what. Paths are relative to `src/`; `common/` holds everything that isn't an entry point, including modules only one action uses.

```mermaid
flowchart LR
  subgraph deployAction["deploy action"]
    deployIndex["deploy/index.ts"]
    deployMain["deploy/main.ts<br/>run"]
    runDeploy["common/deploy.ts<br/>runDeploy"]
    cfCreate["common/cloudflare/deployment/create.ts<br/>createCloudflareDeployment"]
    wrangler["common/cloudflare/deployment/wrangler.ts<br/>wranglerPagesDeploy"]
    status["common/cloudflare/deployment/status.ts<br/>statusCloudflareDeployment"]
    cfGet["common/cloudflare/deployment/get.ts"]
    environment["common/github/environment.ts<br/>checkEnvironment"]
    comment["common/github/comment.ts<br/>pullRequestToComment, addComment"]
    ghCreate["common/github/deployment/create.ts<br/>createGitHubDeployment"]
  end

  subgraph workersAction["workers action"]
    workersIndex["workers/index.ts"]
    workersMain["workers/main.ts<br/>run"]
    workersCreate["common/cloudflare/workers/create.ts<br/>createWorkersDeployment"]
    workersWrangler["common/cloudflare/workers/wrangler.ts<br/>wranglerWorkers"]
  end

  subgraph deleteAction["delete action"]
    deleteIndex["delete/index.ts"]
    deleteMain["delete/main.ts<br/>run"]
    ghGet["common/github/deployment/get.ts<br/>getGitHubDeployments"]
    paginate["common/github/api/paginate.ts<br/>GitHubRestApi"]
    batchDelete["common/batch-delete.ts<br/>batchDelete"]
    payload["common/github/deployment/payload.ts<br/>getPayload"]
    cfDelete["common/cloudflare/deployment/delete.ts<br/>deleteCloudflareDeployment"]
    workersDelete["common/cloudflare/workers/delete.ts<br/>deleteWorkersDeployment"]
  end

  subgraph shared["shared"]
    runAction["common/run.ts<br/>runAction"]
    errors["common/errors.ts<br/>reportFailure"]
    githubApi["common/github/api/client.ts<br/>GitHubApi"]
    cloudflareApi["common/cloudflare/api/client.ts<br/>CloudflareApi"]
    summary["common/summary.ts + common/html.ts"]
    runWrangler["common/cloudflare/wrangler.ts<br/>runWrangler"]
  end

  deployIndex --> runAction
  workersIndex --> runAction
  deleteIndex --> runAction
  runAction --> errors

  deployIndex --> deployMain --> runDeploy
  deployMain -. "passes as the deploy step" .-> cfCreate
  runDeploy --> cfCreate
  runDeploy --> environment
  runDeploy --> comment
  runDeploy --> ghCreate
  cfCreate --> wrangler --> runWrangler
  cfCreate --> status --> cfGet --> cloudflareApi
  cfCreate --> summary
  environment --> githubApi
  comment --> githubApi
  ghCreate --> githubApi

  workersIndex --> workersMain --> runDeploy
  workersMain -. "passes as the deploy step" .-> workersCreate
  runDeploy --> workersCreate
  workersCreate --> workersWrangler --> runWrangler
  workersCreate --> summary

  deleteIndex --> deleteMain
  deleteMain --> ghGet --> paginate
  deleteMain --> batchDelete
  deleteMain --> summary
  batchDelete --> payload
  batchDelete --> cfDelete --> cloudflareApi
  batchDelete --> workersDelete --> cloudflareApi
  batchDelete --> githubApi

  classDef deploy fill:#dbeafe,stroke:#1d4ed8,color:#0b1f4d
  classDef delete fill:#fee2e2,stroke:#b91c1c,color:#4a0d0d
  classDef workers fill:#fef3c7,stroke:#b45309,color:#451a03
  classDef both fill:#dcfce7,stroke:#15803d,color:#0c3319
  class deployIndex,deployMain,runDeploy,cfCreate,wrangler,status,cfGet,environment,comment,ghCreate deploy
  class workersIndex,workersMain,workersCreate,workersWrangler workers
  class deleteIndex,deleteMain,ghGet,paginate,batchDelete,payload,cfDelete,workersDelete delete
  class runAction,errors,githubApi,cloudflareApi,summary,runWrangler both
```

`runDeploy` is product-neutral: it knows nothing about Pages. `src/deploy/main.ts` hands it `createCloudflareDeployment` as the deploy step, and that step returns a `Deployment` (`src/common/deployment.ts`) describing what was deployed. `src/workers/main.ts` does the same with `createWorkersDeployment`, so the environment check, pull request comment and GitHub Deployment are shared, and both steps run wrangler through `runWrangler`. The deploy-flow modules in the Pages box serve both deploy actions.

## Layers and services

Every dependency is an Effect service, built once per run from the action's inputs and the runner's environment. An entry point provides one layer; a missing or invalid input fails while that layer is built, before `run` starts.

```mermaid
flowchart TD
  subgraph env["Runner environment"]
    inputEnv["INPUT_* variables"]
    githubEnv["GITHUB_* variables<br/>and the event payload file"]
  end

  subgraph commonLayer["CommonLayer — common/layer.ts"]
    CommonInputs["CommonInputs<br/>the two API tokens"]
    GitHubContext["GitHubContext<br/>event, repo, branch, sha, ref"]
    GitHubApi["GitHubApi<br/>GraphQL request"]
    CloudflareApi["CloudflareApi<br/>result, success"]
  end

  subgraph deployLayer["DeployLayer — deploy/main.ts"]
    DeployInputs["DeployInputs"]
  end

  subgraph workersLayer["WorkersLayer — workers/main.ts"]
    WorkersInputs["WorkersInputs"]
  end

  subgraph deleteLayer["DeleteLayer — delete/main.ts"]
    DeleteInputs["DeleteInputs"]
    PayloadV1Inputs["PayloadV1Inputs<br/>read lazily, on the first V1 payload"]
    GitHubRestApi["GitHubRestApi<br/>paginate"]
  end

  inputEnv --> CommonInputs
  inputEnv --> DeployInputs
  inputEnv --> WorkersInputs
  inputEnv --> DeleteInputs
  inputEnv --> PayloadV1Inputs
  githubEnv --> GitHubContext

  CommonInputs --> GitHubApi
  GitHubContext --> GitHubApi
  CommonInputs --> CloudflareApi
  CommonInputs --> GitHubRestApi
  GitHubContext --> GitHubRestApi

  commonLayer --> deployLayer
  commonLayer --> workersLayer
  commonLayer --> deleteLayer
```

An arrow into a service means "is needed to build it". Inputs are read through `readInputs` (`src/common/config/provider.ts`). `GitHubContext` decodes the event with the `WorkflowEvent` schema (`src/common/github/workflow-event/types.ts`, read by `src/common/github/workflow-event/workflow-event.ts`).

## Deploy

`runDeploy` (`src/common/deploy.ts`) with the Pages step `createCloudflareDeployment` (`src/common/cloudflare/deployment/create.ts`).

```mermaid
sequenceDiagram
  autonumber
  participant Runner as GitHub runner
  participant Action as deploy action
  participant Wrangler as wrangler (npx)
  participant Cloudflare as Cloudflare API
  participant GitHub as GitHub GraphQL API

  Runner->>Action: inputs, GITHUB_* env, event payload
  Note over Action: Build DeployLayer. Fail here on a missing or invalid input,<br/>or an event payload that doesn't decode.
  Note over Action: runDeploy starts. Fail here on an event other than<br/>push, pull_request, workflow_dispatch, workflow_run.

  par Deploy step
    Action->>Wrangler: pages deploy (token in the child env only, 30 min limit)
    Wrangler->>Cloudflare: upload
    Wrangler-->>Action: stdout, deployment id in the output file
    loop every 1s or Retry-After, up to 10 min and 1000 requests, 30s each
      Action->>Cloudflare: get deployment
      Cloudflare-->>Action: latest stage
    end
    Note over Action: Set outputs id, url, environment, alias, wrangler.<br/>Write the job summary.
  and Environment check
    Action->>GitHub: GetEnvironmentAndRef
    GitHub-->>Action: environment, ref id
  and Pull request lookup
    Action->>GitHub: find the pull request to comment on
    GitHub-->>Action: pull request id, or none
  end

  Note over Action: Any branch failing interrupts the others, which stops wrangler.<br/>What it had deployed is recorded, as it is after a timeout or a crash,<br/>but not when the deploy step reports a failure.<br/>A build that ended failure, canceled or skipped fails here,<br/>after the outputs and summary.

  opt a pull request was found
    Action->>GitHub: AddPullRequestComment
    GitHub-->>Action: comment id
    Note over Action: Output too long for a comment keeps its end.<br/>A failed comment only warns.
  end

  Action->>GitHub: CreateGitHubDeployment (payload: Cloudflare ids, url, comment id)
  Action->>GitHub: CreateGitHubDeploymentStatus SUCCESS
  Action-->>Runner: exit 0, or setFailed with one line
```

The GitHub Deployment is created even when the comment fails: without it the delete action could never find the Cloudflare deployment.

A cancelled job (`SIGINT`, then `SIGTERM` 7.5 s later) interrupts the run in `runAction`. A failed environment check or pull request lookup interrupts only the deploy step, and is then handled the same way (`recordStopped`), except that the step fails with the check's reason. So is a deploy step that crashes, or whose wrangler runs past `WranglerTimeout` (`WranglerTimeoutError`); any other failure of the deploy step records nothing. The record uses the environment check's answer, and asks GitHub again only when that check failed or was still waiting:

```mermaid
flowchart TD
  signal(["SIGINT or SIGTERM"]) --> phase{"Deploy step over?"}
  phase -- yes --> finish["Finish the comment, 3s,<br/>then the GitHub Deployment, 3s"]
  phase -- no --> stop["Stop wrangler's process group:<br/>SIGTERM, SIGKILL after 2s,<br/>close its output 0.1s later"]
  stop --> reported{"Did wrangler report<br/>a deployment?"}
  reported -- no --> lookup{"Ask Cloudflare: one from this run?<br/>3 tries, 1s apart, 4s in all"}
  lookup -- no --> exit(["Exit 130 or 143"])
  lookup -- "no answer, no Worker name,<br/>or Workers production" --> warn["Warn: one may be left"]
  warn --> exit
  lookup -- yes --> record
  reported -- yes --> record["CreateGitHubDeployment,<br/>status ERROR, and warn.<br/>3s for all GitHub requests"]
  record -- "refused, or no answer" --> page["Warn with its dashboard page"]
  page --> exit
  record --> exit
  finish -- "recorded" --> exit
  finish -- "record refused, or no answer" --> page
```

Those times add up to less than the 10 seconds a cancelled job has. Past the deploy step, `reportThroughCancel` runs the comment and the record in a fiber that a cancel doesn't stop, and tells `timeLimitedGitHubApi` when the cancel came; a run that isn't cancelled waits for GitHub without a limit. For a Worker with containers, wrangler starts `docker build` outside its process group, where no signal reaches it, and docker holds wrangler's output open; closing that output is what lets `execFileAsync` go on without waiting for docker.

The deploy step tells `runDeploy` how to find its deployment through the `TrackDeployment` reference: first a lookup on Cloudflare (`trackCreatedDeployment`), then the deployment itself once wrangler has written it, which `runWrangler` passes on however wrangler ended. The lookup covers Pages, and a Workers Preview when `cloudflare-worker-name` is set; not Workers production, whose versions the delete action never deletes, so a warning says that one may be live.

### Workers deploy step

`createWorkersDeployment` (`src/common/cloudflare/workers/create.ts`) takes the place of the Pages step in the flow above. It runs wrangler and doesn't poll: `wrangler deploy` and `wrangler preview` return once the Worker is live.

```mermaid
flowchart TD
  start(["createWorkersDeployment"]) --> env{"cloudflare-environment"}
  env -- preview --> name{"Preview name valid?<br/>at most 256 of A-Z a-z 0-9 - _ / . + ="}
  name -- no --> fail["Fail: WorkersDeploymentError"]
  name -- yes --> run["wrangler preview --name branch, or wrangler deploy<br/>--tag sha, 30 min limit"]
  env -- production --> run
  run --> entry{"Entry in the output file?"}
  entry -- no --> fail
  entry -- preview --> url{"Preview has a URL?"}
  url -- no --> fail
  url -- yes --> record["Deployment: id is the deployment id,<br/>alias the Preview URL"]
  entry -- deploy --> record2["Deployment: id is the version id,<br/>url the first target that is a URL serving production,<br/>or the dashboard"]
  record --> report(["Outputs and job summary"])
  record2 --> report

  classDef bad fill:#fee2e2,stroke:#b91c1c,color:#4a0d0d
  class fail bad
```

A Worker with no name in the config or the `cloudflare-worker-name` input fails too, since the payload needs it.

### Deployment polling

`statusCloudflareDeployment` (`src/common/cloudflare/deployment/status.ts`) polls the deployment wrangler created — by the id from wrangler's output file, or, for a wrangler too old to write one, the newest deployment for the commit and branch (`src/common/cloudflare/deployment/get.ts`).

```mermaid
stateDiagram-v2
  [*] --> Polling
  Polling --> Polling: stage pending, or a transient error. Wait 1s, or Retry-After
  Polling --> Success: deploy stage is success
  Polling --> BuildEnded: any stage is failure, canceled or skipped
  Polling --> TimedOut: 10 minutes or 1000 requests passed, a reply at 10 minutes too
  Polling --> Mismatch: by id, a reply for another deployment
  Polling --> RequestFailed: any other CloudflareApiError

  Success --> [*]: outputs and summary, then the comment and GitHub Deployment
  BuildEnded --> [*]: outputs and summary, then CreateDeploymentError
  TimedOut --> [*]: DeploymentPollTimeoutError
  Mismatch --> [*]: DeploymentMismatchError
  RequestFailed --> [*]: CloudflareApiError
```

A transient error is one the next poll may not repeat: no response at all, no reply within 30s, a 429, a 5xx, or, polling by id, a 404 with code `8000009` (Cloudflare at times doesn't find a deployment created a moment before). Not yet finding the deployment counts as pending. Any retried failure's `Retry-After` can lengthen the wait. The timeout message names the last transient error. A reply due at the 10-minute mark is too late; a request that reaches its own 30s at that mark has finished, and is named.

### Pull request to comment on

`pullRequestToComment` (`src/common/github/comment.ts`) runs while wrangler uploads. A red box fails the whole deploy; "no comment" does not. `runDeploy` has already refused a run whose commit is in a fork.

```mermaid
flowchart TD
  start(["pullRequestToComment"]) --> hasInput{"pr-number input set?"}
  hasInput -- yes --> lookup["Look up that pull request's node id"]
  lookup -- found --> use(["Comment on it"])
  lookup -- "not found" --> fail["Fail: CommentError"]

  hasInput -- no --> event{"Event"}
  event -- pull_request --> closed{"action is closed?"}
  closed -- yes --> none(["No comment"])
  closed -- no --> use

  event -- workflow_dispatch --> tag{"run on a tag?"}
  tag -- "yes: notice" --> none
  tag -- no --> open["First open pull request<br/>headed by this repository's branch<br/>(of the first 100, forks' skipped)"]
  open -- found --> use
  open -- "none: notice" --> none

  event -- workflow_run --> match["This repository's pull_requests entries<br/>matching head_branch and head_sha"]
  match -- "exactly one" --> lookup
  match -- "none, nor at another commit,<br/>and a push started it" --> tip{"is head_sha still<br/>the branch's commit?"}
  tip -- "yes, or no such branch (a tag)" --> none
  tip -- "no: out of date" --> fail
  match -- "none otherwise, or several" --> fail

  event -- "push, anything else" --> none

  classDef bad fill:#fee2e2,stroke:#b91c1c,color:#4a0d0d
  class fail bad
```

## Delete

`run` (`src/delete/main.ts`) lists and selects; `batchDelete` (`src/common/batch-delete.ts`) deletes one deployment and never fails — it returns a row saying what happened, so one bad deployment doesn't stop the rest. Only a GitHub rate limit, or three GitHub requests in a row with no reply, does: `runDelete` then starts no more, and `runPacedGitHubApi` sends no more.

```mermaid
flowchart TD
  fork{"delete/main.ts<br/>runList<br/>commit in a fork?"}
  fork -- "yes: warn, list none" --> keep
  fork -- no --> tag
  tag{"common/github/deployment/get.ts<br/>getGitHubDeployments<br/>context tag?"}
  tag -- "yes: warn, list none" --> keep
  tag -- no --> list
  list["REST list for the branch, newest first<br/>up to 100 pages of 100"] --> keep["runDeploymentsToDelete<br/>skip other tools' deployments, count each id once<br/>skip the newest keep-latest<br/>of each product in each GitHub Environment"]
  keep --> product["Keep only cloudflare-product's, if set"]
  product --> cap["Take the oldest 200<br/>warn if there were more"]
  cap --> any{"Any left?"}
  any -- no --> emptySummary(["Summary: no deployments to delete"])
  any -- yes --> each["For each, 5 at a time: batchDelete<br/>its GraphQL request one at a time, 1s apart,<br/>30s for a reply (runPacedGitHubApi)<br/>after a GitHub rate limit, or 3 without a reply in a row:<br/>a failed row, not tried<br/>(runDelete)"]

  subgraph one["batchDelete — one deployment"]
    decode{"getPayload"}
    decode -- "Pages V2" --> cfDelete["Pages DELETE deployment, force"]
    decode -- "Pages V1: account and project<br/>from the inputs" --> cfDelete
    decode -- Workers --> workersDelete["deleteWorkersDeployment"]
    decode -- invalid --> rowFail(["Row: failed"])

    cfDelete -- "deleted, 8000009 not found,<br/>or V2 and 8000007 project gone" --> mutation["One GraphQL request:<br/>status INACTIVE, delete deployment,<br/>delete comment if recorded"]
    cfDelete -- "any other error" --> rowFail
    workersDelete -- "deleted, gone, or production kept" --> mutation
    workersDelete -- "any other error" --> rowFail

    mutation -- "no usable reply, or<br/>the deployment is still there" --> rowFail
    mutation -- "only the comment is still there,<br/>or it is NOT_FOUND" --> rowWarn(["Row: ok, with a warning"])
    mutation -- "deleted, or the deployment<br/>is NOT_FOUND" --> rowOk(["Row: ok"])
  end

  each --> decode
  rowFail --> table["Summary table, one row each"]
  rowWarn --> table
  rowOk --> table
  table --> failed{"Any row failed?"}
  failed -- yes --> deleteError["Fail: DeleteError"]
  failed -- no --> done(["Done"])

  classDef bad fill:#fee2e2,stroke:#b91c1c,color:#4a0d0d
  class rowFail,deleteError bad
```

Payload versions are in `src/common/github/deployment/types.ts`: Pages V2 embeds the Cloudflare account and project, legacy V1 only the deployment id, and a Workers payload the account, Worker and, for a preview, the Preview id. Both deploy actions write through the same `Payload` schema `getPayload` (`src/common/github/deployment/payload.ts`) reads. Each `cloudflare` holds exactly its product's keys, on write and on read, so no payload fits both Pages and Workers. A V1 payload doesn't tolerate `8000007`: its project comes from an input, where a typo gives the same error.

### Workers delete

`deleteWorkersDeployment` (`src/common/cloudflare/workers/delete.ts`). `run` provides `DeletingDeploymentIds`, the Workers deployment ids it selected, so a Preview shared with another branch (through the `branch` input) is never deleted from under it. At `keep-latest: 0` without `github-environment` it also sets `DeleteWholePreviews`, so a Preview goes whole whatever else it holds.

```mermaid
flowchart TD
  start(["deleteWorkersDeployment"]) --> env{"environment"}
  env -- production --> kept(["Kept on Cloudflare for rollback<br/>no request"])
  env -- preview --> del["DELETE Preview deployment"]
  del -- deleted --> ok(["Deleted"])
  del -- "10339: the Preview's latest" --> list["List the Preview's deployments<br/>one page of 100"]
  list -- "all in DeletingDeploymentIds" --> whole["DELETE the whole Preview, force"]
  list -- "others, keep-latest 0,<br/>no github-environment" --> whole
  list -- "others, otherwise" --> keptPreview(["Preview kept, warn"])
  whole -- deleted --> ok
  del -- "10071, 10025 or 10007 not found" --> gone(["Already gone, warn"])
  list -- "10025 or 10007 not found" --> gone
  whole -- "10025 or 10007 not found" --> gone
  del -- "any other error" --> fail["CloudflareApiError"]
  list -- "any other error" --> fail
  whole -- "any other error" --> fail

  classDef bad fill:#fee2e2,stroke:#b91c1c,color:#4a0d0d
  class fail bad
```

## Cloudflare error reasons

Every Cloudflare request goes through `CloudflareApi` (`src/common/cloudflare/api/client.ts`), which calls the generated client and checks the `{success, result, errors}` envelope (`src/common/cloudflare/api/fetch-result.ts`). A failure is always a `CloudflareApiError` (`src/common/cloudflare/api/error.ts`) whose `reason` says which kind — callers branch on `reason._tag`, never on the message.

```mermaid
flowchart LR
  request["CloudflareApi.result / success"] --> response{"Got a response?"}
  response -- no --> RequestError["RequestError<br/>network error or aborted fetch"]
  response -- yes --> envelope{"Body is an envelope?"}
  envelope -- no --> HttpError["HttpError<br/>e.g. an HTML 502"]
  envelope -- yes --> ok{"2xx and success: true?"}
  ok -- no --> ApiErrors["ApiErrors<br/>Cloudflare's own errors, any status"]
  ok -- yes --> wanted{"result wanted and present?"}
  wanted -- "wanted, missing" --> MissingResult["MissingResult"]
  wanted -- yes --> value(["result"])
  wanted -- "not wanted (success)" --> void(["void"])

  classDef bad fill:#fee2e2,stroke:#b91c1c,color:#4a0d0d
  class RequestError,HttpError,ApiErrors,MissingResult bad
```

Who tolerates what: the poll retries `RequestError` and a 429 / 5xx; the Pages delete treats `ApiErrors` with code `8000009` (deployment not found) as already deleted, and `batchDelete` does the same for `8000007` (project not found) on a V2 payload; for the Workers delete, see [above](#workers-delete).

## Module index

Every module in `src/`, and which action uses it (`all` means all three).

| Module                                               | What it holds                                                                                                                                                  | Used by         |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `src/deploy/index.ts`                                | Entry point: provides `DeployLayer`, calls `runAction`                                                                                                         | deploy          |
| `src/deploy/main.ts`                                 | `run`, `DeployLayer`                                                                                                                                           | deploy          |
| `src/deploy/inputs.ts`                               | `DeployInputs`                                                                                                                                                 | deploy          |
| `src/workers/index.ts`                               | Entry point: provides `WorkersLayer`, calls `runAction`                                                                                                        | workers         |
| `src/workers/main.ts`                                | `run`, `WorkersLayer`                                                                                                                                          | workers         |
| `src/workers/inputs.ts`                              | `WorkersInputs`                                                                                                                                                | workers         |
| `src/delete/index.ts`                                | Entry point: provides `DeleteLayer`, calls `runAction`                                                                                                         | delete          |
| `src/delete/main.ts`                                 | `run`, `DeleteLayer`, `keep-latest` per product and environment, the summary table                                                                             | delete          |
| `src/delete/inputs.ts`                               | `DeleteInputs`                                                                                                                                                 | delete          |
| `src/common/run.ts`                                  | `runAction`: run to an exit, interrupt on a cancel signal, report a failure                                                                                    | all             |
| `src/common/errors.ts`                               | `errorMessage`, `reportFailure`                                                                                                                                | all             |
| `src/common/layer.ts`                                | `CommonLayer`                                                                                                                                                  | all             |
| `src/common/inputs.ts`                               | `CommonInputs`, `PayloadV1Inputs`, the wrangler version default                                                                                                | all             |
| `src/common/config/provider.ts`                      | `readInputs`, `input`, `optionalInput`, `BooleanInput`                                                                                                         | all             |
| `src/common/summary.ts`                              | `writeSummary`                                                                                                                                                 | all             |
| `src/common/html.ts`                                 | Escaping and builders for summary table cells                                                                                                                  | all             |
| `src/common/json.ts`                                 | `parseJson`                                                                                                                                                    | all             |
| `src/common/utils.ts`                                | `logVerbatim`, `raise`, `hasCode`, `execFileAsync`                                                                                                             | all             |
| `src/common/deploy.ts`                               | `runDeploy`, the product-neutral deploy flow                                                                                                                   | deploy, workers |
| `src/common/deploy-inputs.ts`                        | `deployConfigShared`, the inputs any deploy action takes                                                                                                       | deploy, workers |
| `src/common/deployment.ts`                           | `Deployment`, the product-neutral result of a deploy step; `setDeploymentOutputs`, `deploymentSummaryGitRows`; `TrackDeployment`, how a run cut short finds it | deploy, workers |
| `src/common/batch-delete.ts`                         | `batchDelete`: delete one deployment everywhere                                                                                                                | delete          |
| `src/common/cloudflare/types.ts`                     | `Envelope`, `FetchError`, `PagesDeployment`                                                                                                                    | all             |
| `src/common/cloudflare/api/client.ts`                | `CloudflareApi`                                                                                                                                                | all             |
| `src/common/cloudflare/api/fetch-result.ts`          | `unwrap`, `unwrapSuccess`, `operationFailure`                                                                                                                  | all             |
| `src/common/cloudflare/api/error.ts`                 | `CloudflareApiError` and its reasons                                                                                                                           | all             |
| `src/common/cloudflare/api/endpoints.ts`             | The Cloudflare dashboard log URLs, Pages and Workers                                                                                                           | all             |
| `src/common/cloudflare/deployment/create.ts`         | `createCloudflareDeployment`, the Pages deploy step                                                                                                            | deploy          |
| `src/common/cloudflare/wrangler.ts`                  | `runWrangler`, `wranglerEntry`: run wrangler, read its output file                                                                                             | deploy, workers |
| `src/common/cloudflare/created.ts`                   | `trackCreatedDeployment`: ask Cloudflare what a run cut short created                                                                                          | deploy, workers |
| `src/common/cloudflare/deployment/wrangler.ts`       | `wranglerPagesDeploy`: run `wrangler pages deploy`                                                                                                             | deploy          |
| `src/common/cloudflare/deployment/status.ts`         | `statusCloudflareDeployment`: poll to a terminal stage                                                                                                         | deploy          |
| `src/common/cloudflare/deployment/get.ts`            | Get a deployment by id, or the newest for a commit                                                                                                             | deploy          |
| `src/common/cloudflare/deployment/delete.ts`         | `deleteCloudflareDeployment`, `PROJECT_NOT_FOUND_CODE`                                                                                                         | delete          |
| `src/common/cloudflare/workers/create.ts`            | `createWorkersDeployment`, the Workers deploy step                                                                                                             | workers         |
| `src/common/cloudflare/workers/get.ts`               | `findWorkersPreviewDeployment`, by Preview name and tag                                                                                                        | workers         |
| `src/common/cloudflare/workers/wrangler.ts`          | `wranglerWorkers`: `wrangler deploy` or `wrangler preview`, and their output entries                                                                           | workers         |
| `src/common/cloudflare/workers/delete.ts`            | `deleteWorkersDeployment`, `DeletingDeploymentIds`, `DeleteWholePreviews`                                                                                      | delete          |
| `src/common/github/context.ts`                       | `GitHubContext`                                                                                                                                                | all             |
| `src/common/github/workflow-event/types.ts`          | `WorkflowEvent` schema                                                                                                                                         | all             |
| `src/common/github/workflow-event/workflow-event.ts` | `getWorkflowEvent`: read and decode the event file                                                                                                             | all             |
| `src/common/github/workflow-event/fork.ts`           | `isForkEvent`: whether the run's commit is in another repository                                                                                               | all             |
| `src/common/github/api/client.ts`                    | `GitHubApi`, `GitHubApiError`                                                                                                                                  | all             |
| `src/common/github/api/paginate.ts`                  | `GitHubRestApi`, the one REST call                                                                                                                             | delete          |
| `src/common/github/environment.ts`                   | `checkEnvironment`                                                                                                                                             | deploy, workers |
| `src/common/github/comment.ts`                       | `pullRequestToComment`, `addComment`                                                                                                                           | deploy, workers |
| `src/common/github/deployment/create.ts`             | `createGitHubDeployment`                                                                                                                                       | deploy, workers |
| `src/common/github/deployment/deployment-status.ts`  | `deploymentStatusInput`                                                                                                                                        | all             |
| `src/common/github/deployment/types.ts`              | `Payload`, `PayloadV1`, `PayloadV2`, `PayloadWorkers`, `GitHubDeployment` schemas                                                                              | all             |
| `src/common/github/deployment/get.ts`                | `getGitHubDeployments`                                                                                                                                         | delete          |
| `src/common/github/deployment/payload.ts`            | `getPayload`, `payloadProduct`, `payloadDetails`, `isMalformedPayload`                                                                                         | delete          |

GraphQL operations sit beside the module that sends them, as `.graphql` files (`src/common/github/comment.graphql`, `src/common/github/environment.graphql`, `src/common/github/deployment/create.graphql`, `src/common/github/deployment/delete.graphql`); `pnpm run codegen` turns them into typed documents.
