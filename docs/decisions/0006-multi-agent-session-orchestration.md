# ADR 0006: Session-based multi-agent orchestration

> Status: accepted (unreleased)

## Context

Task delegation alone is a one-shot RPC: a parent sends a prompt, waits, and receives a result. Real specialist work needs persistent sessions, mid-run messages, progress, questions, steering, approvals, and explicit ownership transfer.

## Decision

Use one `AgentSession` primitive with three modes:

1. **Task** — ephemeral session, one task message, wait, auto-close on terminal.
2. **Session** — persistent session with a mailbox; send, steer, ask, wait, resume, close.
3. **Handoff** — ownership transfer; the target becomes the active conversation agent.

Sessions exchange typed `AgentMessage` values through ordered mailboxes. Context transfer is explicit (`none`, `summary`, `lastN`, `all`). Budgets are reserved before spawn and rolled up on completion. Depth, fan-out, concurrency, handoff, message-size, and mailbox limits are enforced by the runtime.

The runtime owns the protocol, local sessions, policy, events, and replay-safe operation identity. The server owns the specialist registry, durable session store, active-agent routing, auth, billing, and transport. A2A is an adapter for remote sessions; MCP remains tools.

## Consequences

- Task delegation becomes a lifecycle mode, not a separate subsystem.
- Specialist sessions can be steered and can ask questions.
- Handoff is an outcome, not a tool result.
- The runtime stays embeddable; the server owns persistence and registry.
- Existing `createDelegationTool` remains a compatibility facade.

## Verification

- Task success/failure/pause and auto-close.
- Persistent session follow-up, steer, ask-parent, answer, resume, close.
- Handoff outcome, generated tools, context, authorization, and loop limits.
- Budget reservation and concurrency stress.
- Replay and session-store resume.
