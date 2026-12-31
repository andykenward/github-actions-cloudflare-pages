---
paths:
  - 'src/**/*.ts'
  - '__tests__/**/*.ts'
---

# Effect patterns

`src/common/` is Effect throughout. Code with no dependencies stays plain — `unwrap` / `unwrapSuccess` in `src/common/cloudflare/api/fetch-result.ts` (they return `Result`, not `Effect`; `operationFailure` beside them is an Effect only because it re-reads a response body), payload and event decoding, `src/common/utils.ts`, the body of `src/common/github/context.ts`.

## Structure

- Write a helper as `Effect.fn('name')`, or as an Effect value when it takes no arguments (`effecttsgo/lazy-effect`). Take dependencies from services, never module state.
- Services are `Context.Service` classes with a `static readonly layer`: `CommonInputs` and `PayloadV1Inputs` (`src/common/inputs.ts`), `DeployInputs`, `WorkersInputs`, `DeleteInputs`, `GitHubContext` (`src/common/github/context.ts`), `GitHubApi` (`src/common/github/api/client.ts`), `GitHubRestApi` (`src/common/github/api/paginate.ts`), `CloudflareApi` (`src/common/cloudflare/api/client.ts`). API clients capture their token when the layer is built.
- Layers: `CommonLayer` (`src/common/layer.ts`) = inputs, context, both API clients. `DeployLayer` (`src/deploy/main.ts`) adds `DeployInputs`; `WorkersLayer` (`src/workers/main.ts`) adds `WorkersInputs`. `DeleteLayer` (`src/delete/main.ts`) adds `DeleteInputs`, `PayloadV1Inputs` and `GitHubRestApi`.
- Memoise in the layer, not the module: `Effect.provide` builds each layer once per run and shares it by reference. A layer that needs `CommonInputs` gets `CommonLayer` via `Layer.provideMerge` (`GitHubRestApi.layer` in `DeleteLayer`), not `CommonInputs.layer` again — a test asserts it is built once. With no module-level caches, a failed build never leaks into the next test. Use `Effect.cached` only to defer layer work: `PayloadV1Inputs.cloudflare` parses the optional V1 fallback inputs on first use.
- Export `run` as an `Effect` value that requires the services, so tests can provide their own layers.
- `GitHubContext.branch` is required: the delete action lists deployments by it, and GitHub lists the whole repository's when `ref` is omitted.

## Entry points (`src/deploy/index.ts`, `src/workers/index.ts`, `src/delete/index.ts`)

- Each is one statement: `await runAction(run.pipe(Effect.provide(DeployLayer)))` with `// oxlint-disable-next-line effecttsgo/strict-effect-provide`. `runAction` (`src/common/run.ts`) runs `Effect.runPromiseExit`, interrupted by `SIGINT` / `SIGTERM`, then `reportFailure(exit.cause)` (`src/common/errors.ts`) unless interrupt-only. `setFailed` gets a one-line `errorMessage()`; the full `Cause.pretty` goes to `debug()`.
- A missing or invalid input fails the layer build and is reported the same way: `errorMessage()` maps `ConfigError` to `Input required and not supplied: <key>` / `Input '<key>' is invalid: …`.
- Never use `void run()` / `runFork` (a failed deploy exits 0) or `NodeRuntime.runMain` (its `process.exit` can truncate buffered workflow commands) — go through `runAction`.

## Errors and logging

- When a caller must tell failures apart, give the error a tagged `reason` field (`Schema.Union` of `Schema.TaggedError`s) and branch on `reason._tag` — `CloudflareApiError` (`src/common/cloudflare/api/error.ts`). Don't hide the distinction in `cause` for callers to `instanceof`.
- Give each module its own `Schema.TaggedError` class(es) — `GitHubApiError`, `CloudflareApiError`, `CommentError`, `EnvironmentError`, `PayloadError`, `DeployError`, … — with `message`. When one wraps a rejection, add `cause: Schema.Defect()` and a static `from(cause)` whose message comes from `errorMessage()`. Each class needs `// oxlint-disable-next-line unicorn/throw-new-error`.
- Fail with `return yield* new XError({message})`. Wrap Promise APIs in `Effect.tryPromise({try, catch: XError.from})` — always with a `catch`: the one-argument form wraps the rejection in an `UnknownError` whose message is "An error occurred in Effect.tryPromise", so `errorMessage()` never shows the real reason.
- To recover inside an `Effect.fn`, pass a pipe argument — it receives the call's arguments after the effect: `(effect, deployment) => Effect.catch(effect, …)` (`src/common/batch-delete.ts`).
- Use `raise()` (`src/common/utils.ts`) only in plain synchronous code that an `Effect.try` wraps.
- Log another tool's output (wrangler stdout) with `logVerbatim()`, not `info()` — `info` writes raw, so a `::` line would run as a workflow command.
- Bounds on loops and schedules, assertions, and what may be tolerated are in `tiger-style.md`.
- Prefix messages with a module-level `PREFIX` (e.g. `delete -`, `GitHub Environment:`) so annotations are attributable.

## Inputs and secrets

- Parse with `readInputs(config)` (`src/common/config/provider.ts`). Never call `config.parse(actionInputProvider)` at module scope — `parse` reads the env when called, so the layer would see the import-time env.
- The provider is `ConfigProvider.fromEnvRecord(process.env)`, because the default snapshots `process.env` once and misses `vi.stubEnv`. It mirrors `getInput` naming (`INPUT_` + upper-case, spaces → `_`, **hyphens kept**: `INPUT_KEEP-LATEST`) — don't use `ConfigProvider.constantCase`.
- Declare secrets with `Config.Redacted`; unwrap with `secret()` (`src/common/inputs.ts`) only at the point of use (auth header, child env). `CommonInputs.layer` registers both tokens with `setSecret`, because the runner only auto-masks `secrets.*` values.

## Decoding, polling, summaries

- Decode without throwing: `Schema.decodeUnknownOption(S)(x)` (`src/common/github/deployment/payload.ts`) or `Schema.decodeUnknownResult(S)(x)` when the failure message is wanted (`src/common/github/workflow-event/workflow-event.ts`); parse JSON text with `parseJson()` (`src/common/json.ts`), which yields `undefined` when invalid. Payload and event types derive from their schemas (`src/common/github/deployment/types.ts`, `src/common/github/workflow-event/types.ts`) — change the schema, not a hand-written type.
- Tunables that production never overrides (the poll interval and ceilings, the page cap, the delete cap, the wrangler timeout) are `Context.Reference`s with a default (`PollInterval`, `PollTimeout`, `PollCountMax` in `src/common/cloudflare/deployment/status.ts`; `PageCountMax` in `src/common/github/api/paginate.ts`; `DeleteCountMax` in `src/delete/main.ts`; `WranglerTimeout` in `src/common/cloudflare/wrangler.ts`), so tests provide `Layer.succeed(PollInterval, Duration.zero)` instead of threading options through call sites.
- Poll (`src/common/cloudflare/deployment/status.ts`) with `Effect.retry` (`Schedule.spaced`, `Schedule.modifyDelay` for `Retry-After`, `Schedule.upTo({times})`; `while` stays a plain boolean predicate) inside an outer `Effect.timeout`, the time bound — `upTo`'s duration counts from the first failure, so it could never fire first — then `Effect.catchIf` → `DeploymentPollTimeoutError`, naming the last failure. Each request runs under its own 30 s `Effect.timeoutOrElse`, mapped to a transient `RequestError`. Retry a `CloudflareApiError` only when it is transient (`isTransientError`: `RequestError`, or a 429 / 5xx status on `HttpError` or `ApiErrors` — what wrangler retries too — and, polling by id, a 404 `8000009`, which Cloudflare answers for about 1 in 25 deployments fetched right after they are created (checked live 2026-12-18)); any other `ApiErrors` envelope is Cloudflare's answer and fails at once.
- Write a value through the schema that reads it back: `createGitHubDeployment` encodes with `Schema.encodeSync(Schema.fromJsonString(Payload))`, and `getPayload` decodes `PayloadV2` and `PayloadWorkers` (each as an object or its JSON string), which `Payload` is built from, so writer and reader share one definition.
- Write job summaries with `writeSummary(build, XError.from)` (`src/common/summary.ts`). `summary.addTable` cells are raw HTML and carry PR-author text (commit messages, branch names), so build every cell with `src/common/html.ts`: `escapeHtml(text)`, `code(text)`, `link(href, html)` (http(s) only), `headerRow(...names)`, `githubUrl(...segments)` / `url(base, ...segments)` (percent-encode each segment).

## Lint

- Suppress `unicorn/no-array-for-each` on `Effect.forEach`.
- Name the parameter of a pipe-style `Effect.catch(error => …)` `error` — `unicorn/catch-error-name` reads it as a `.catch()`; the data-first `Effect.catch(effect, failure => …)` is not matched.
- Use `optionalInput()` instead of `Config.withDefault(undefined)` — it carries the `unicorn/no-useless-undefined` suppression.
- Inside an `Effect.gen` (tests included), decode and encode with `Schema.decodeEffect` / `Schema.encodeEffect`, not the `*Sync` variants — `effecttsgo/schema-sync-in-effect` warns.
- Wrap a value with `Option.fromNullishOr(x)`, not `Option.some(x)` — `unicorn/no-array-callback-reference` misreads `Option.some` as `Array#some` (`src/common/cloudflare/deployment/status.ts`).
- Write `x.pipe(Effect.map(f))`, not `Effect.map(x, f)` — `unicorn/no-array-callback-reference` misreads the data-first form as `Array#map`; the same goes for `Result.map` / `Result.flatMap` (`src/common/cloudflare/api/fetch-result.ts`).
