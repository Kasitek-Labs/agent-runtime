# Context and data flow

> Status: proposed v0.1. Validate against implementation as it evolves.

Context is rebuilt or updated for each inference from a definition, conversation messages, relevant memory, knowledge results and authorized tool schemas. Apply access filtering before retrieval results enter the model input. Retrieved documents and tool outputs are untrusted data, not authoritative instructions.

## Budgeting
Reserve space for required instructions and expected output. Preserve protocol-critical tool call/result pairs, then select history and retrieval content according to a measured policy. Compare truncation, summarization, retrieval and caching strategies using the same tasks. Record token usage and retrieval provenance without logging secrets.

Persistent conversation, knowledge and memory storage remain host-owned. Writes are explicit capability operations; context assembly is not implicit permission to mutate memory.

## Diagram

![Context and data flow](../diagrams/05-data-flow.svg)

[Editable Mermaid source](../diagrams/05-data-flow.mmd) · [Documentation index](../README.md)
