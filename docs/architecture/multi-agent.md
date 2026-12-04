# Multi-agent orchestration

> Status: Phase 3 (unreleased). Implements ADR 0006.

## Modes

| Mode | Lifecycle | Parent handle | Ownership |
|---|---|---|---|
| Task | Ephemeral | No | Parent |
| Session | Persistent | Yes | Parent |
| Handoff | Persistent | No | Target |

All modes use `AgentSessionPort` and typed `AgentMessage` mailboxes.

## Runtime responsibilities

- Local session manager and in-memory store.
- Task/session/handoff lifecycles.
- Mailbox ordering, send, steer, ask, answer, wait, poll, resume, close.
- Context fork (`none`, `summary`, `lastN`, `all`).
- Depth, concurrency, handoff, message-size limits.
- Identity narrowing and target allowlists.
- Session events and replay-safe operation identity.

## Server responsibilities

- Specialist registry and versions.
- Durable `AgentSessionStore`.
- Conversation `activeAgentId` routing for handoff.
- Auth, tenancy, billing, UI, and remote A2A transport.

## Compatibility

`createDelegationTool` remains available for existing one-shot users. New code should use `createSessionTaskTool` or `AgentSessionPort` directly.

## Verification

```bash
pnpm test -- v03-multi-agent
pnpm bench:sessions
```
