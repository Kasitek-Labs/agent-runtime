# kasitek-agent-runtime

An open-source runtime for building and executing AI agents, with tool execution, context management, memory, and multi-agent orchestration.

Originally developed to power KasiTek's business agents, the runtime is designed to be used independently across a wide range of agentic applications.

## Core Capabilities

- **Durable execution on PostgreSQL + Restate**: Every run, step, tool invocation, approval wake-up (`ctx.awakeable()`), and delegation tree survives worker crashes and replays deterministically.
- **No DB locks held across LLM I/O**: Short pre-call and post-call transactions reserve and settle budgets on `execution_roots`, while tokens stream live without holding row/connection locks.
- **Push-driven SSE & Outbox**: PostgreSQL `LISTEN/NOTIFY` triggers immediate outbox dispatch and real-time `text.delta` / `tool.*` / `run.settled` Server-Sent Events with `Last-Event-ID` cursor replay.
- **Streaming Credential Filter**: A sliding-window detector (`StreamingCredentialFilter`) scrubs secrets across arbitrary token-chunk boundaries and emits `text.retracted` on leak.
- **Human-in-the-Loop Digest-Pinned Approvals**: `toolsRequiringApproval` pauses execution durably until approved with matching SHA-256 request digest.
- **Memory, Knowledge & Delegation**: Scoped semantic/episodic memory, sectioned + full-text/pgvector knowledge retrieval, sub-agent budget delegation, and pluggable `SandboxDriver` (`NoopSandboxDriver`, `LocalContainerSandboxDriver`, or custom).
- **Composable Plugin Architecture**: Embed via `createAgentRuntime(plugins)` with custom `AuthProvider`, `EntitlementsPort`, `AnalyticsSink`, `CapabilityProvider`, `RedactionScopeProvider`, `KernelHooks`, and Fastify routes.

## Architecture

Layered dependency DAG (enforced by `npm run check:boundaries`):

```
contracts ─▶ infrastructure ─▶ observability ─▶ adapters ─▶ capabilities ─▶ execution ─▶ platform ─▶ integrations ─▶ composition
```

## Quick Start (Docker Compose)

1. Copy `.env.example` to `.env` and supply at least one model provider key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GOOGLE_API_KEY`).
2. Start PostgreSQL (with `pgvector`), Restate, API server, and worker:

```bash
docker compose up -d --build
```

3. Run the included standalone client example:

```bash
export RUNTIME_URL=http://localhost:4010
export RUNTIME_API_KEY=rt_dev_bootstrap_key_change_me
node examples/independent-client/client.mjs
```

## Local Development

```bash
pnpm install
pnpm setup:db
pnpm dev:api
pnpm dev:worker
```

Verification gates:

```bash
pnpm check:boundaries
pnpm typecheck
pnpm build
pnpm test
```

## HTTP API Overview (`/v1`)

| Area | Endpoints |
|---|---|
| Health | `GET /health`, `GET /ready`, `GET /v1/metrics` |
| Auth & Apps | `POST/GET/DELETE /v1/auth/keys`, `POST/GET /v1/applications`, `POST /v1/applications/:id/signing-keys` |
| Model Providers | `POST/GET /v1/providers`, `POST /v1/providers/default` |
| MCP & HTTP Tools | `POST/GET /v1/connections`, `POST /v1/connections/:id/discover`, `POST /v1/connections/:id/bindings` |
| Knowledge | `POST/GET /v1/knowledge`, `POST /v1/knowledge/search` |
| Memory | `GET/POST/DELETE /v1/agents/:id/memory` |
| Agents & Versions | `POST/GET/PATCH /v1/agents`, `POST /v1/agents/:id/publish`, `GET /v1/agents/:id/versions` |
| Runs & Approvals | `POST /v1/runs`, `GET /v1/runs/:id`, `GET /v1/runs/:id/events`, `POST /v1/runs/:id/cancel`, `GET /v1/runs/:id/pending`, `POST /v1/reviews/:id/decide` |

## License

Apache-2.0 — see [LICENSE](./LICENSE).

---

## Architecture & Documentation (Proposed v0.1)

The proposed next-generation embeddable runtime architecture lives under [`docs/`](docs/README.md) (server/API responsibilities move to [`kasitek-agent-server`](../kasitek-agent-server) and durable execution moves to [`kasitek-execution-engine`](../kasitek-execution-engine)):

- [Documentation index](docs/README.md)
- [Offline architecture atlas](docs/atlas.html)
- [System context](docs/architecture/context.md)
- [Contributing](CONTRIBUTING.md)
