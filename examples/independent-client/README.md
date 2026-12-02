# Independent Client Example

Demonstrates authenticating with the runtime API key, creating an auto-published agent, starting a durable run, and streaming live `text.delta` SSE events until `run.settled`.

```bash
export RUNTIME_URL=http://localhost:4010
export RUNTIME_API_KEY=rt_dev_bootstrap_key_change_me
node examples/independent-client/client.mjs
```
