# Component architecture

> Status: proposed v0.1. Validate against implementation as it evolves.

| Component | Responsibility |
|---|---|
| Run coordinator | Initialize, restore and terminate logical runs |
| Strategy | Decide the next agent step from state and model output |
| Context engine | Select, retrieve and budget model input |
| Model gateway | Normalize provider responses and streaming |
| Action executor | Validate, authorize and invoke tools or child runs |
| Policy and budget | Enforce grants, limits and cancellation at action boundaries |
| Execution adapter | Wrap operations in local or durable execution semantics |

Keep cross-cutting telemetry outside agent decisions. A strategy consumes typed outcomes rather than provider-specific response objects. The coordinator must be able to stop even when a strategy wants to continue.

## Initial implementation
Implement a single bounded tool-calling loop first. Establish a small typed run state and provider ports, then add alternative strategies only when experiments show a benefit.

## Diagram

![Component architecture](../diagrams/02-components.svg)

[Editable Mermaid source](../diagrams/02-components.mmd) · [Documentation index](../README.md)
