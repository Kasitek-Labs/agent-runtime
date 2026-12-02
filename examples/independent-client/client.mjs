import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const BASE_URL = (process.env.RUNTIME_URL || "http://localhost:4010").replace(/\/+$/, "");
const API_KEY = process.env.RUNTIME_API_KEY || "rt_dev_bootstrap_key_change_me";

async function api(path, init = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${API_KEY}`,
      ...(init.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${path}: ${JSON.stringify(body)}`);
  }
  return body;
}

async function main() {
  const agentPayload = JSON.parse(await readFile(join(here, "generic-agent.json"), "utf8"));
  const { agent, publishedVersion } = await api("/v1/agents", {
    method: "POST",
    body: JSON.stringify(agentPayload),
  });
  console.log("Created agent:", agent.id, "version:", publishedVersion?.id);

  const started = await api("/v1/runs", {
    method: "POST",
    body: JSON.stringify({
      agentId: agent.id,
      input: "Summarize why durable workflows matter for multi-step AI agents in 3 bullet points.",
    }),
  });
  console.log("Started run:", started.taskId);

  const sseRes = await fetch(`${BASE_URL}/v1/runs/${started.taskId}/events`, {
    headers: { authorization: `Bearer ${API_KEY}` },
  });
  const reader = sseRes.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const evt = frame.split("\n").find((l) => l.startsWith("event:"))?.slice(6).trim();
      const dataRaw = frame.split("\n").find((l) => l.startsWith("data:"))?.slice(5).trim();
      if (!dataRaw) continue;
      const data = JSON.parse(dataRaw);
      if (evt === "text.delta") process.stdout.write(data.delta);
      else if (evt === "run.settled") {
        console.log("\n\nSettled:", data.state, data.errorCode || "");
        return;
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
