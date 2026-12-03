# ADR 0001: Module Boundaries and Package Shape

> Status: accepted (v0.1)

## Context
`kasitek-agent-runtime` is an embeddable TypeScript library intended to run inside host applications, CLI runners, and `kasitek-agent-server` workers on both Node.js (24+/26+) and Bun. It must not bundle an HTTP server, database client, or mandatory external durable engine, and it must prevent coupling between core agent semantics and concrete provider/runtime implementations.

## Options
1. **Single flat source tree with dual ESM + CommonJS build:** Simple initial layout, but risks leaking provider/Node-specific imports into core logic and doubles build artifacts with dual-package hazards.
2. **ESM-only layered package with enforced DAG and Web-standard core:** Ships a single ESM output (`"type": "module"`), restricts core modules to Web-standard APIs (`fetch`, `AbortSignal`, `crypto`, `AsyncIterable`), and enforces module boundaries via CI script.

## Decision
Adopt **Option 2 (ESM-only layered package with enforced DAG)**:
- Package format is `"type": "module"` targeting `"node": ">=24"` and Bun, emitting compiled `.js` + `.d.ts` + sourcemaps to `dist/`.
- Explicit `package.json` `"exports"` expose `.` (full composition + core contracts), `./contracts`, `./adapters/local`, `./adapters/replay`, `./adapters/scripted-model`, and `./adapters/openai-fetch` (with no unexported internal deep imports).
- Source layering follows a strict acyclic dependency graph:
  - `src/contracts/` — zero internal or external imports (pure types, port interfaces, state/event schemas, typed errors).
  - `src/context/` and `src/policy/` — may import `src/contracts/` only.
  - `src/core/` — may import `src/contracts/`, `src/context/`, `src/policy/`.
  - `src/adapters/` — may import `src/contracts/` only; implements model, tool, and execution ports.
  - `src/composition/` — wires `core`, `context`, `policy`, and default `adapters` into `createAgentRuntime`, `runAgent`, and `streamAgent`.
- `src/contracts/`, `src/core/`, `src/context/`, and `src/policy/` forbid all external runtime dependencies, `node:*` imports, and `Bun.*` APIs.
- Hot-path event streaming inside core uses typed callbacks and `AsyncIterable` rather than `ReadableStream` / `TransformStream` to avoid WebStream allocation overhead across Node and Bun.

## Consequences
- **Benefits:** Zero runtime dependencies in core, minimal cold start and bundle size, identical execution on Node 24+/26+ and Bun, and clean adapter substitution without modifying core logic.
- **Costs:** Consumers on legacy Node ≤ 20 CommonJS without ESM support are out of scope; internal cross-layer shortcuts are rejected by CI.

## Verification
- `pnpm check:boundaries` statically verifies the DAG, absence of import cycles, absence of external/runtime-specific imports in core layers, and consistency of `package.json` exports.
- `pnpm pack` tarball is smoke-tested in an isolated consumer process importing public entrypoints.

[Architecture decisions](README.md) · [Dependency rules](../architecture/dependencies.md)
