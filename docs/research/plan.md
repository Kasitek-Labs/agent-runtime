# Research plan

> Status: proposed v0.1. Validate against implementation as it evolves.

Study Mastra, LangGraph, OpenAI Agents SDK, Claude Agent SDK, Vercel AI SDK, Pi, Google ADK and Pydantic AI. Start with Mastra's component and provider boundaries, Claude/Pi harness design and OpenAI's execution integration. Compare source at pinned commits; verify reported issues rather than assuming current defects.

| Hypothesis | Experiment |
|---|---|
| Lean core reduces overhead | Mock model/tool loop; compare cold start, allocations and latency |
| Better context selection saves tokens | Same model and held-out tasks; compare success and cost |
| Bounded parallel tools reduce latency | Identical tool fixtures; measure tails and budget correctness |
| Durable adapter preserves semantics | Kill worker at operation boundaries and compare logical outputs |

## Research workflow
Record a question, competing designs, hypothesis, baseline, workload, acceptance criterion and result. Publish failures and limitations alongside improvements. No performance claim is accepted without reproducible measurements.

[Documentation index](../README.md)
