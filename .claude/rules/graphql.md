---
paths:
  - 'src/**/*.graphql'
  - 'bin/**/*.graphql'
  - 'graphql.config.ts'
  - '__generated__/gql/**'
---

# GraphQL operations

Operations live in `.graphql` files beside the module that uses them (`src/common/github/comment.graphql` next to `comment.ts`). Codegen (`@graphql-codegen/client-preset`, `graphql.config.ts`) scans only `src/**/*.graphql` and `bin/**/*.graphql`, and emits into `__generated__/gql/graphql.ts` one `…Document` constant per operation plus its `…Query`/`…Mutation` and `…Variables` types. A `graphql()` template in a `.ts` file is not picked up.

## After editing a `.graphql` file

1. **`pnpm run codegen`** — the `…Document` constant and its types don't exist, or are stale, until you do. Formatting before or after is safe: code imports documents by name, so re-indenting a `.graphql` file can't break types. Run codegen after `pnpm run format` so the generated text matches the source.
2. **Use it**: import the `…Document` from `@/gql/graphql.js` and call `yield* github.request({query: XDocument, variables})` (the `GitHubApi` service, `src/common/github/api/client.ts`). A `bin/` script run with plain `node` can't import runtime values from `@/gql/` — read the `.graphql` file at runtime and import only types (see `bin/download/payloads/github-webhooks-payload-examples.ts`).
3. **Update every test mock** for the operation: `grep -rn XDocument __tests__/`. `interceptGithub` matches the request body exactly, so mock variables in the same key order the code sends them.
4. `pnpm run tsc:check` and `pnpm run test`; then `pnpm run build` and commit `dist/` — the bundles embed every generated `…Document`, including those of `bin/**/*.graphql`, so any new or edited operation changes `dist/` even when `src/` didn't.

## Writing operations

- **Name** each operation for what it does — `GetDeployTarget`, `AddPullRequestComment`, `CreateGitHubDeployment`. No `Query`/`Mutation` prefix: codegen appends `Document`, `Query`, `Mutation`.
- **Mutations take one input object per field** — `createDeployment(input: $input)` with `$input: CreateDeploymentInput!` — so the generated input type checks the variables. Constant flags (`autoMerge: false`) are set in code.
- **Variables** for every dynamic value, in camelCase.
- **Select only what the code reads**; include `id` on an object you use.
- **Fragments** only for a selection shared by two or more operations; put shared ones in a `fragments.graphql`. Codegen resolves `...FragmentName` spreads across all documents and inlines them into each `…Document`.
- **Several mutation fields in one operation** run in order, and an error in one doesn't stop the next. Check `errors[].path[0]` to tell which failed — see `src/common/github/deployment/delete.graphql` and `src/common/batch-delete.ts`.
- **Optional fields** in a shared query take an `@include(if: $flag)` and a nullable variable with a default (`$number: Int = 0`), so one request asks only for what this run needs — see `src/common/github/deploy-target.graphql`.
- **Mock what GitHub really sends** (checked live 2026-09-11, all HTTP 200):
  - A missing object you look up by name is `null` **plus** a `NOT_FOUND` error at its path — `environment: null` with `{type: 'NOT_FOUND', path: ['repository', 'environment']}`, likewise `pullRequest` — never `null` alone. A missing `ref(qualifiedName:)` is plain `ref: null`.
  - A request GitHub rejects as invalid (e.g. a removed field) has no `data`, and errors with no `type` whose `path` starts with the operation (`['mutation Name', …]`). A primary rate limit is a path-less `RATE_LIMITED` error. Treat both as "nothing ran" (`src/common/batch-delete.ts`).
  - Capture a new shape with a read-only query: `gh api -i graphql -f query='…'`. Never run a mutation against a real repo to find out.
- The schema is `schema/github/schema.graphql` (refreshed weekly). A scalar generated as `any` needs a mapping in `graphql.config.ts`. Never edit `__generated__/gql/`.
