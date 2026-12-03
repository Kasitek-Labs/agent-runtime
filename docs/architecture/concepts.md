# Concepts and contracts

> Status: proposed v0.1. Validate against implementation as it evolves.

| Concept | Meaning |
|---|---|
| Agent definition | Instructions, model selection, capabilities and policy |
| Run | One logical execution of a definition against input |
| Strategy | Rules for choosing and sequencing agent operations |
| Step | A logical operation with a stable identity |
| Tool call | Model-requested invocation with arguments and call ID |
| Capability | Host-provided resource accessed through a scoped interface |
| Context | Bounded input assembled for one inference |
| Outcome | Completed, failed, cancelled or suspended logical result |

Public contracts should distinguish logical run identity from execution attempt identity. Stable operation IDs must survive backend recovery; model tool-call IDs correlate results within the model protocol. Define versioned serializable state, error classes and event semantics before integrating durable execution.

[Documentation index](../README.md)
