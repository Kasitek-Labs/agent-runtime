# kasitek-agent-runtime

An open-source, embeddable TypeScript library for executing AI agents with explicit contracts, context assembly, policy/budget enforcement, and pluggable local or durable execution adapters.

> Design status: **proposed v0.1** — documentation baseline prior to clean-slate v2 implementation.

## Scope & Boundaries

- **Embeddable library:** Pure TypeScript npm package — zero HTTP server, zero database client, and zero mandatory external engine dependency.
- **Host- & backend-agnostic:** Runs in-process with a local adapter or delegates durability through an execution adapter port (e.g., [`kasitek-execution-engine`](../kasitek-execution-engine)).
- **Server layer:** Multi-tenancy, agent registry, conversations, REST/SSE APIs, and worker hosting live in [`kasitek-agent-server`](../kasitek-agent-server).

## Documentation

- [Documentation index](docs/README.md)
- [Offline architecture atlas](docs/atlas.html)
- [System context](docs/architecture/context.md)
- [Component architecture](docs/architecture/components.md)
- [Dependency rules](docs/architecture/dependencies.md)
- [Research plan](docs/research/plan.md)
- [Contributing](CONTRIBUTING.md)
