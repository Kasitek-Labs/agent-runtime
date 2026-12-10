# Benchmarks

Baseline numbers for `@kasitek/runtime`, recorded 2026-12-10 at commit
`53253b4`. Raw machine-readable values: `benchmarks-baseline.json`.

## Environment & methodology

- Developer laptop (shared machine — treat numbers as indicative baselines
  for regression detection, not laboratory measurements)
- CPU: 12th Gen Intel Core i7-1255U, 16 GB RAM, Linux x86_64
- Node v26.8.1 (package supports Node ≥24; expect similar order of magnitude)
- All workloads use the scripted model adapter — they measure *runtime
  overhead* (loop, policy, adapters, events), **not** model inference latency
  or provider network time. Real-agent latency is dominated by your provider.

Suites (run them yourself):

```bash
pnpm build
pnpm bench           # cold start, sequential + concurrent runs
pnpm bench:context   # context assembly + compaction over a 2,000-message fixture
pnpm bench:sessions  # local session spawn/mailbox throughput
```

## Results

### Cold start (import + construct, 10 trials)

| Metric | p50 | p95 |
|---|---|---|
| ms | 39.12 | 46.20 |

### Sequential runs (500 iterations, 2-turn tool-loop agent)

| Execution adapter | Runs/sec | p50 ms | p95 ms | p99 ms |
|---|---|---|---|---|
| local | 4480 | 0.174 | 0.499 | 0.639 |
| replay-test | 4218 | 0.226 | 0.352 | 0.466 |

### Concurrent runs (RSS sampled around the batch)

| Concurrency | Runs/sec | Elapsed ms | RSS MB | RSS Δ MB |
|---|---|---|---|---|
| 100 | 6956 | 14.38 | 76.6 | 0.3 |
| 1000 | 7177 | 139.33 | 137.3 | 60.8 |

### Context assembly + compaction (2,000-message fixture)

| Metric | Value |
|---|---|
| Input tokens before | 1,023,900 |
| Input tokens after | 494,497 |
| Usage ratio | 0.549 |
| Turns dropped by compaction | 517 |
| Latency p50 / p95 | 37.66 ms / 63.46 ms |

### Local sessions (in-memory store)

| Metric | Value |
|---|---|
| Sequential 5 spawns p50 / p95 | 1.32 ms / 3.82 ms |
| Parallel 10 spawns p50 / p95 | 2.50 ms / 3.17 ms |
| Mailbox throughput | 68,199 messages/sec |

## Regression gate

The nightly `bench` workflow runs `scripts/bench-regression.mjs`, which
re-runs `scripts/bench.mjs` and fails if the local-adapter sequential
throughput drops by more than 50% or p95 latency grows by more than 4×
versus the baseline above. Tolerances are deliberately wide: CI runners are
shared and slower than the baseline laptop. The gate exists to catch
order-of-magnitude regressions, not to enforce laptop-grade numbers.

## What these numbers do not claim

- No comparison against other agent frameworks (none run here)
- No provider/network latency, token costs, or quality/eval results
- No durability guarantees — the replay adapter numbers measure the
  in-memory journal path, not a database-backed engine

For durable execution overhead, run the engine benchmarks in the
[execution repository](https://github.com/Kasitek-Labs/execution).
