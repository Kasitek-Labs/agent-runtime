# Contributing to KasiTek Labs Agent Runtime

Thanks for your interest in contributing to **KasiTek Labs Agent Runtime**.

This project follows the [KasiTek Labs Code of Conduct](https://github.com/Kasitek-Labs/.github/blob/main/CODE_OF_CONDUCT.md).

## Finding something to work on

- Browse open issues on the [contribute page](https://github.com/Kasitek-Labs/agent-runtime/contribute) (`good first issue` and `help wanted`).
- For questions, architecture ideas, or larger proposals, start a thread in [KasiTek Labs Discussions](https://github.com/orgs/Kasitek-Labs/discussions) before writing a large PR.
- Comment on an issue before starting work so efforts aren't duplicated.

## Local setup

Requires **Node.js 24+** and **pnpm 10+**.

```bash
git clone https://github.com/Kasitek-Labs/agent-runtime.git
cd agent-runtime
pnpm install
pnpm build
```

## Verification

Run the full verification suite before opening a pull request:

```bash
pnpm verify
```

This runs boundary checks (`pnpm check:boundaries`), TypeScript typechecking (`pnpm typecheck`), build (`pnpm build`), Vitest unit tests (`pnpm test`), and package tarball verification (`pnpm pack:verify`).

You can also run the demo CLI:

```bash
pnpm cli           # scripted offline run
pnpm cli -- --live # live run using OPENAI_API_KEY
```

## Architecture & guidelines

- Keep core runtime code free of runtime dependencies, server frameworks, and database clients.
- See the [architecture documentation](docs/README.md) and [contributor documentation guide](docs/contributing/documentation.md) for module boundaries and ADRs.
- Keep pull requests focused on one logical change, include tests for behaviour changes, and update docs when public contracts change.

## Pull requests

1. Fork the repository and create a feature branch from `main`.
2. Make your changes and run `pnpm verify`.
3. Open a pull request against `main` describing what changed, why, and how you verified it.

## Security

Do not open public issues for security vulnerabilities. See [SECURITY.md](SECURITY.md).
