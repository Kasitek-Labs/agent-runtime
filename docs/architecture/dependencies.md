# Dependency rules

> Status: proposed v0.1. Validate against implementation as it evolves.

The public API composes a core and chosen adapters. Domain types and ports form the lowest-level dependency. Core logic imports contracts, never concrete provider SDKs, database clients or platform modules. Adapters implement contracts and may depend on external libraries.

## Enforcement
Use explicit package exports and dependency-boundary checks in CI. Keep test doubles behind the same interfaces used in production. Avoid exposing provider-specific types in public contracts unless deliberately versioned. Reject cycles and hidden global state.

A candidate module layout is `core`, `contracts`, `strategies`, `context`, `policy`, `adapters` and `composition`. These are conceptual boundaries, not claims about existing source directories.

## Diagram

![Dependency rules](../diagrams/06-dependencies.svg)

[Editable Mermaid source](../diagrams/06-dependencies.mmd) · [Documentation index](../README.md)
