# Contributing

Thanks for helping out! This covers setting up the repository, and what a pull request needs. User-facing docs live in [README.md](README.md) (deploy action), [workers/README.md](workers/README.md) (workers action) and [delete/README.md](delete/README.md) (delete action).

## Setup

The quickest route is the [dev container](.devcontainer/devcontainer.json): its image ships [mise], which installs Node and pnpm from [package.json](package.json) and [prek], [act] and [zizmor] from [mise.toml](mise.toml). It then runs `pnpm install` and `prek install`, and installs the `gh actions-lock` extension, for you.

To set up by hand, install the Node and pnpm versions from [package.json](package.json) (`engines` and `packageManager`), then run:

```sh
pnpm install # also patches TypeScript and oxlint with the Effect language service
prek install # formats and lints staged files on every commit
```

pnpm refuses package versions published less than 7 days ago (`minimumReleaseAge` in [pnpm-workspace.yaml](pnpm-workspace.yaml)), so a brand-new release failing to install is expected.

## Commands

| Command                        | What it does                                                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `pnpm run all`                 | Every check: version sync, knip, codegen, type-check, format, lint, tests, oracles and build                              |
| `pnpm run test` / `test:watch` | Run the tests once / in watch mode                                                                                        |
| `pnpm run test:coverage`       | Run the tests with V8 coverage of `src/`; the HTML report lands in `.cache/coverage/`                                     |
| `pnpm run test:oracle`         | Run the property-based oracles (`__tests__/**/*.oracle.ts`); a failure prints the `ORACLE_SEED=…` command that replays it |
| `pnpm run lint`                | Lint, including the Effect diagnostics                                                                                    |
| `pnpm run format`              | Format with oxfmt                                                                                                         |
| `pnpm run build`               | Bundle the actions into `dist/`                                                                                           |
| `pnpm run codegen`             | Regenerate the GraphQL types after editing a `.graphql` file                                                              |
| `pnpm run codegen:cloudflare`  | Regenerate the Cloudflare Pages and Workers client from Cloudflare's OpenAPI schema                                       |
| `pnpm run start`               | Run the built deploy action locally, with inputs from a `.env` file based on [.env.example](.env.example)                 |
| `pnpm run act:d`               | Run the delete workflow in Docker with [act], using the Cloudflare secrets from `.env` and your `gh` login                |
| `pnpm changeset`               | Describe your change for the changelog                                                                                    |

## Architecture

[docs/architecture.md](docs/architecture.md) maps `src/` with diagrams: who calls what, the services each action builds, and the deploy and delete flows step by step. Start there before changing a flow.

## Pull requests

- **Run `pnpm run all` before pushing.** CI doesn't run knip or check the generated event names for drift, so those are yours to catch.
- **Test what you change.** `pnpm run test:coverage --coverage.include=<file> --coverage.reporter=text` lists a file's uncovered lines; the test workflow also posts a coverage report on your pull request.
- **Commit `dist/`.** The action runs the committed bundle, and CI fails if it differs from a fresh `pnpm run build`.
- **Sign your commits.** Every branch requires [signed commits].
- **Record user-facing changes.** Add a changeset with `pnpm changeset`, and update that action's README ([deploy](README.md), [workers](workers/README.md) or [delete](delete/README.md)) when an input, output or behavior changes.
- **Lock workflow actions.** After adding a workflow or changing a `uses:` in `.github/workflows/`, run `gh actions-lock` and commit [`.github/workflows/actions.lock`](.github/workflows/actions.lock); CI checks it.
- **Keep the architecture diagrams current.** A change to a flow, service or module in `src/` updates the matching diagram and the module index in [docs/architecture.md](docs/architecture.md).
- **Follow TigerStyle.** Functions of at most 70 lines, a fixed bound on every loop, assertions on invariants, no swallowed errors — the adaptation is in [`.claude/rules/tiger-style.md`](.claude/rules/tiger-style.md); oxlint enforces what it can.
- **Don't hand-edit generated files** under `__generated__/` — regenerate them. The API response fixtures in `__generated__/responses/` are the exception.

## AI agents

Instructions for coding agents live in [.claude/CLAUDE.md](.claude/CLAUDE.md), with topic-specific rules in [.claude/rules/](.claude/rules/). Update them when a convention changes.

## Related docs

- [Architecture](docs/architecture.md) — diagrams of how `src/` fits together: the module map, layers, and the deploy and delete flows
- [Effect documentation](https://effect.website/docs)
- [TypeScript ESM Node](https://www.typescriptlang.org/docs/handbook/esm-node.html)

[mise]: https://mise.jdx.dev
[prek]: https://prek.j178.dev
[act]: https://github.com/nektos/act
[zizmor]: https://docs.zizmor.sh
[signed commits]: https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification
