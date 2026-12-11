# Demo app: support-ticket agent

A small end-to-end agent built with the **published** `@kasitek/runtime`
package — no workspace links, no monorepo checkout needed.

It handles a support ticket: look an order up with a tool, then issue a
refund. The refund tool is marked `requiresApproval`, so the run suspends
at `Waiting` until an operator approves, then resumes.

## Run it (offline, no API key)

```bash
npm install
npm run dev
```

Offline mode uses a scripted model, so you can see the full
tool → approval → resume loop with zero setup.

## Run it live

```bash
cp .env.example .env
# set OPENAI_API_KEY=... in .env
npm run dev -- "Order ord-1042 arrived wrong. Please check it and refund me in full."
```

## Make it durable (optional)

The demo uses the in-process local execution adapter. For crash recovery,
run the [KasiTek Execution](https://github.com/Kasitek-Labs/execution) engine
(`ghcr.io/kasitek-labs/execution`) and swap in `DurableExecutionAdapter`
from `@kasitek/execution-client` — see the
[quickstart durable-execution section](https://github.com/Kasitek-Labs/runtime/blob/main/docs/guides/quickstart.md#make-runs-durable).

## Learn more

- [Quickstart](https://github.com/Kasitek-Labs/runtime/blob/main/docs/guides/quickstart.md)
- [API reference](https://github.com/Kasitek-Labs/runtime/blob/main/docs/api/README.md)
- [More examples](../README.md)
