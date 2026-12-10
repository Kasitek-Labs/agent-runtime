# Examples

Build the package once, then run any example with Node.js 24+:

```bash
pnpm install
pnpm build
node examples/streaming.mjs
```

| Example | What it shows |
|---|---|
| [`cli.mjs`](cli.mjs) | Tools, streaming, and an optional live OpenAI run (`pnpm cli -- --live`). |
| [`streaming.mjs`](streaming.mjs) | Consuming `text.delta` events from `runtime.stream()`. |
| [`tools-and-approvals.mjs`](tools-and-approvals.mjs) | A destructive tool that suspends at `Waiting` and resumes with an approval decision. |
| [`multi-agent.mjs`](multi-agent.mjs) | A supervisor delegating to a specialist with `createDelegationTool`. |

All examples except `cli.mjs --live` use the scripted model adapter, so they
run offline without API keys.
