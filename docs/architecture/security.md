# Security and trust

> Status: proposed v0.1. Validate against implementation as it evolves.

The model is not an authorization principal. Every tool invocation, retrieval and delegation must be constrained by host-supplied identity and grants. A child run receives only explicitly delegated authority, never the parent’s full credential set by default.

Validate tool arguments and results, prevent credential leakage in prompts or traces, and apply resource limits at action boundaries. Host-controlled sandbox and network policies are required for untrusted executable tools; the TypeScript package alone is not a security sandbox.

Test cross-tenant retrieval, prompt injection requesting forbidden actions, forged tool IDs, over-budget parallel calls and secret redaction. Document the threat model and residual risks before claiming security guarantees.

[Documentation index](../README.md)
