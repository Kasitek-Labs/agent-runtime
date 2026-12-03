# Concurrency and recovery

> Status: proposed v0.1. Validate against implementation as it evolves.

Parallelize independent authorized tool calls only when the strategy and provider protocol permit it. Preserve deterministic result correlation and define whether partial results are retained on failure. Use bounded concurrency, deadlines and cancellation propagation; shared budget accounting must not allow concurrent overspend.

A local adapter has no durable recovery promise. A durable adapter must define operation identity, result recording, suspension and resume behavior. An external side effect can occur before its result is recorded; use stable idempotency keys or an explicit uncertain-outcome policy rather than assuming exactly-once effects.

Test parallel tool completion in different orders, parent cancellation, child failure, process termination before and after a committed step, and a backend returning a cached result.

[Documentation index](../README.md)
