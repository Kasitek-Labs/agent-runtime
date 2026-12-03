# Benchmark methodology

> Status: proposed v0.1. Validate against implementation as it evolves.

Measure task completion, tool selection, memory precision/recall, tokens and cost per successful task. Separately measure cold start, package size, runtime-only latency, CPU, RSS, heap allocation, GC and concurrent runs. Use scripted models/tools for mechanical overhead and pinned real-model tasks for quality. Test prompt injection, budget enforcement and durable recovery as separate correctness gates.

## Reproducibility
Pin commits, runtime versions, hardware, deployment settings, dataset and random seeds where relevant. Warm up, repeat trials, report sample counts and distributions, and retain raw machine-readable results. Avoid comparing different guarantees or hiding error rates. Use a dedicated measurement environment for release claims; CI smoke checks are not authoritative performance measurements. Record results under `benchmarks/` only after an actual experiment.

[Documentation index](../README.md)
