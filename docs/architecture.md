# Architecture

How the code in [`src/`](../src/) fits together, for contributors. For using the actions, see [README.md](../README.md) (deploy) and [delete/README.md](../delete/README.md) (delete).

This repository ships two GitHub Actions from one codebase:

- **deploy** ([`action.yml`](../action.yml) → `src/deploy/`) uploads a directory to Cloudflare Pages with wrangler, waits for the build, comments on the pull request and records a GitHub Deployment.
- **delete** ([`delete/action.yml`](../delete/action.yml) → `src/delete/`) finds a branch's GitHub Deployments and deletes each one from Cloudflare and GitHub.

The deploy action writes a payload onto every GitHub Deployment; the delete action reads it back to find the Cloudflare deployment. That payload is the only link between the two.

> **Keep this file current.** A change to a flow, service, layer or module in `src/` updates the matching diagram and the [module index](#module-index) in the same pull request. `__tests__/scripts/architecture-docs.test.ts` fails when a module or service is missing from this file, or when this file names a path that no longer exists.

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

  subgraph deleteAction["delete action"]
    deleteIndex["delete/index.ts"]
    deleteMain["delete/main.ts<br/>run"]
    ghGet["common/github/deployment/get.ts<br/>getGitHubDeployments"]
    paginate["common/github/api/paginate.ts<br/>GitHubRestApi"]
    batchDelete["common/batch-delete.ts<br/>batchDelete"]
    payload["common/github/deployment/payload.ts<br/>getPayload"]
    cfDelete["common/cloudflare/deployment/delete.ts<br/>deleteCloudflareDeployment"]
  end

  subgraph shared["shared by both"]
    runAction["common/run.ts<br/>runAction"]
    errors["common/errors.ts<br/>reportFailure"]
    githubApi["common/github/api/client.ts<br/>GitHubApi"]
    cloudflareApi["common/cloudflare/api/client.ts<br/>CloudflareApi"]
    summary["common/summary.ts + common/html.ts"]
  end

  deployIndex --> runAction
  deleteIndex --> runAction
  runAction --> errors

  deployIndex --> deployMain --> runDeploy
  deployMain -. "passes as the deploy step" .-> cfCreate
  runDeploy --> cfCreate
  runDeploy --> environment
  runDeploy --> comment
  runDeploy --> ghCreate
  cfCreate --> wrangler
  cfCreate --> status --> cfGet --> cloudflareApi
  cfCreate --> summary
  environment --> githubApi
  comment --> githubApi
  ghCreate --> githubApi

  deleteIndex --> deleteMain
  deleteMain --> ghGet --> paginate
  deleteMain --> batchDelete
  deleteMain --> summary
  batchDelete --> payload
  batchDelete --> cfDelete --> cloudflareApi
  batchDelete --> githubApi

  classDef deploy fill:#dbeafe,stroke:#1d4ed8,color:#0b1f4d
  classDef delete fill:#fee2e2,stroke:#b91c1c,color:#4a0d0d
  classDef both fill:#dcfce7,stroke:#15803d,color:#0c3319
  class deployIndex,deployMain,runDeploy,cfCreate,wrangler,status,cfGet,environment,comment,ghCreate deploy
  class deleteIndex,deleteMain,ghGet,paginate,batchDelete,payload,cfDelete delete
  class runAction,errors,githubApi,cloudflareApi,summary both
```

`runDeploy` is product-neutral: it knows nothing about Pages. `src/deploy/main.ts` hands it `createCloudflareDeployment` as the deploy step, and that step returns a `Deployment` (`src/common/deployment.ts`) describing what was deployed. A second Cloudflare product would add its own step and reuse the rest.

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

  subgraph deleteLayer["DeleteLayer — delete/main.ts"]
    DeleteInputs["DeleteInputs"]
    PayloadV1Inputs["PayloadV1Inputs<br/>read lazily, on the first V1 payload"]
    GitHubRestApi["GitHubRestApi<br/>paginate"]
  end

  inputEnv --> CommonInputs
  inputEnv --> DeployInputs
  inputEnv --> DeleteInputs
  inputEnv --> PayloadV1Inputs
  githubEnv --> GitHubContext

  CommonInputs --> GitHubApi
  GitHubContext --> GitHubApi
  CommonInputs --> CloudflareApi
  CommonInputs --> GitHubRestApi
  GitHubContext --> GitHubRestApi

  commonLayer --> deployLayer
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
  Note over Action: Build DeployLayer. Fail here on a missing or invalid input,<br/>or an event other than push, pull_request,<br/>workflow_dispatch, workflow_run.

  par Deploy step
    Action->>Wrangler: pages deploy (token in the child env only, 30 min limit)
    Wrangler->>Cloudflare: upload
    Wrangler-->>Action: stdout, deployment id in the output file
    loop every 1s, up to 10 min and 1000 polls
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

  Note over Action: Any branch failing interrupts the others, which kills wrangler.<br/>A build that ended failure, canceled or skipped fails here,<br/>after the outputs and summary.

  opt a pull request was found
    Action->>GitHub: AddPullRequestComment
    GitHub-->>Action: comment id
    Note over Action: A failed comment only warns.
  end

  Action->>GitHub: CreateGitHubDeployment (payload: Cloudflare ids, url, comment id)
  Action->>GitHub: CreateGitHubDeploymentStatus SUCCESS
  Action-->>Runner: exit 0, or setFailed with one line
```

The GitHub Deployment is created even when the comment fails: without it the delete action could never find the Cloudflare deployment.

### Deployment polling

`statusCloudflareDeployment` (`src/common/cloudflare/deployment/status.ts`) polls the deployment wrangler created — by the id from wrangler's output file, or, for a wrangler too old to write one, the newest deployment for the commit (`src/common/cloudflare/deployment/get.ts`).

```mermaid
stateDiagram-v2
  [*] --> Polling
  Polling --> Polling: stage pending, or a transient error. Wait 1s
  Polling --> Success: deploy stage is success
  Polling --> BuildEnded: any stage is failure, canceled or skipped
  Polling --> TimedOut: 10 minutes or 1000 polls passed
  Polling --> RequestFailed: any other CloudflareApiError

  Success --> [*]: outputs and summary, then the comment and GitHub Deployment
  BuildEnded --> [*]: outputs and summary, then CreateDeploymentError
  TimedOut --> [*]: DeploymentPollTimeoutError
  RequestFailed --> [*]: CloudflareApiError
```

A transient error is one the next poll may not repeat: no response at all, a 429, or a 5xx. Not yet finding the deployment counts as pending.

### Pull request to comment on

`pullRequestToComment` (`src/common/github/comment.ts`) runs while wrangler uploads. A red box fails the whole deploy; "no comment" does not.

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

  event -- workflow_dispatch --> open["First open pull request<br/>headed by the branch"]
  open -- found --> use
  open -- none --> fail

  event -- workflow_run --> match["pull_requests entries matching<br/>head_branch and head_sha"]
  match -- "exactly one" --> lookup
  match -- "none or several" --> fail

  event -- "push, anything else" --> none

  classDef bad fill:#fee2e2,stroke:#b91c1c,color:#4a0d0d
  class fail bad
```

## Delete

`run` (`src/delete/main.ts`) lists and selects; `batchDelete` (`src/common/batch-delete.ts`) deletes one deployment and never fails — it returns a row saying what happened, so one bad deployment doesn't stop the rest.

```mermaid
flowchart TD
  list["getGitHubDeployments<br/>REST list for the branch, newest first<br/>up to 100 pages of 100"] --> keep["Skip the newest keep-latest"]
  keep --> cap["Take the oldest 500<br/>warn if there were more"]
  cap --> any{"Any left?"}
  any -- no --> emptySummary(["Summary: no deployments to delete"])
  any -- yes --> each["For each, 5 at a time: batchDelete"]

  subgraph one["batchDelete — one deployment"]
    decode{"getPayload"}
    decode -- V2 --> cfDelete["Cloudflare DELETE deployment, force"]
    decode -- "V1: account and project<br/>from the inputs" --> cfDelete
    decode -- invalid --> rowFail(["Row: failed"])

    cfDelete -- "deleted, or 8000009 not found" --> mutation["One GraphQL request:<br/>status INACTIVE, delete deployment,<br/>delete comment if recorded"]
    cfDelete -- "any other error" --> rowFail

    mutation -- "no data, or an error without a path" --> rowFail
    mutation -- "status mutation failed" --> rowFail
    mutation -- "a later mutation failed" --> rowWarn(["Row: ok, with a warning"])
    mutation -- "no errors" --> rowOk(["Row: ok"])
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

Payload versions are in `src/common/github/deployment/types.ts`: V2 embeds the Cloudflare account and project, legacy V1 only the deployment id. The deploy action writes V2 through the same schema `getPayload` (`src/common/github/deployment/payload.ts`) reads.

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

Who tolerates what: the poll retries `RequestError` and a 429 / 5xx; the delete treats `ApiErrors` with code `8000009` (deployment not found) as already deleted.

## Module index

Every module in `src/`, and which action uses it.

| Module                                               | What it holds                                                   | Used by |
| ---------------------------------------------------- | --------------------------------------------------------------- | ------- |
| `src/deploy/index.ts`                                | Entry point: provides `DeployLayer`, calls `runAction`          | deploy  |
| `src/deploy/main.ts`                                 | `run`, `DeployLayer`                                            | deploy  |
| `src/deploy/inputs.ts`                               | `DeployInputs`                                                  | deploy  |
| `src/delete/index.ts`                                | Entry point: provides `DeleteLayer`, calls `runAction`          | delete  |
| `src/delete/main.ts`                                 | `run`, `DeleteLayer`, the summary table                         | delete  |
| `src/delete/inputs.ts`                               | `DeleteInputs`                                                  | delete  |
| `src/common/run.ts`                                  | `runAction`: run to an exit, report a failure                   | both    |
| `src/common/errors.ts`                               | `errorMessage`, `reportFailure`                                 | both    |
| `src/common/layer.ts`                                | `CommonLayer`                                                   | both    |
| `src/common/inputs.ts`                               | `CommonInputs`, `PayloadV1Inputs`, the wrangler version default | both    |
| `src/common/config/provider.ts`                      | `readInputs`, `input`, `optionalInput`, `BooleanInput`          | both    |
| `src/common/summary.ts`                              | `writeSummary`                                                  | both    |
| `src/common/html.ts`                                 | Escaping and builders for summary table cells                   | both    |
| `src/common/json.ts`                                 | `parseJson`                                                     | both    |
| `src/common/utils.ts`                                | `logVerbatim`, `raise`, `execFileAsync`                         | both    |
| `src/common/deploy.ts`                               | `runDeploy`, the product-neutral deploy flow                    | deploy  |
| `src/common/deploy-inputs.ts`                        | `deployConfigShared`, the inputs any deploy action takes        | deploy  |
| `src/common/deployment.ts`                           | `Deployment`, the product-neutral result of a deploy step       | deploy  |
| `src/common/batch-delete.ts`                         | `batchDelete`: delete one deployment everywhere                 | delete  |
| `src/common/cloudflare/types.ts`                     | `Envelope`, `FetchError`, `PagesDeployment`                     | both    |
| `src/common/cloudflare/api/client.ts`                | `CloudflareApi`                                                 | both    |
| `src/common/cloudflare/api/fetch-result.ts`          | `unwrap`, `unwrapSuccess`, `operationFailure`                   | both    |
| `src/common/cloudflare/api/error.ts`                 | `CloudflareApiError` and its reasons                            | both    |
| `src/common/cloudflare/api/endpoints.ts`             | The Cloudflare dashboard log URL                                | both    |
| `src/common/cloudflare/deployment/create.ts`         | `createCloudflareDeployment`, the Pages deploy step             | deploy  |
| `src/common/cloudflare/deployment/wrangler.ts`       | `wranglerPagesDeploy`: run wrangler, read its output file       | deploy  |
| `src/common/cloudflare/deployment/status.ts`         | `statusCloudflareDeployment`: poll to a terminal stage          | deploy  |
| `src/common/cloudflare/deployment/get.ts`            | Get a deployment by id, or the newest for a commit              | deploy  |
| `src/common/cloudflare/deployment/delete.ts`         | `deleteCloudflareDeployment`                                    | delete  |
| `src/common/github/context.ts`                       | `GitHubContext`                                                 | both    |
| `src/common/github/workflow-event/types.ts`          | `WorkflowEvent` schema                                          | both    |
| `src/common/github/workflow-event/workflow-event.ts` | `getWorkflowEvent`: read and decode the event file              | both    |
| `src/common/github/api/client.ts`                    | `GitHubApi`, `GitHubApiError`                                   | both    |
| `src/common/github/api/paginate.ts`                  | `GitHubRestApi`, the one REST call                              | delete  |
| `src/common/github/environment.ts`                   | `checkEnvironment`                                              | deploy  |
| `src/common/github/comment.ts`                       | `pullRequestToComment`, `addComment`                            | deploy  |
| `src/common/github/deployment/create.ts`             | `createGitHubDeployment`                                        | deploy  |
| `src/common/github/deployment/deployment-status.ts`  | `deploymentStatusInput`                                         | both    |
| `src/common/github/deployment/types.ts`              | `PayloadV1`, `PayloadV2`, `GitHubDeployment` schemas            | both    |
| `src/common/github/deployment/get.ts`                | `getGitHubDeployments`                                          | delete  |
| `src/common/github/deployment/payload.ts`            | `getPayload`                                                    | delete  |

GraphQL operations sit beside the module that sends them, as `.graphql` files (`src/common/github/comment.graphql`, `src/common/github/environment.graphql`, `src/common/github/deployment/create.graphql`, `src/common/github/deployment/delete.graphql`); `pnpm run codegen` turns them into typed documents.
