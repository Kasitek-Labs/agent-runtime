import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { StreamingCredentialFilter } from "../src/infrastructure/credential-reflection";
import { ConnectionVault, connectionVaultFromEnvironment } from "../src/infrastructure/vault";

describe("ConnectionVault & StreamingCredentialFilter", () => {
  it("seals and opens encrypted secrets bound to organizationId/connectionId/revision AAD", () => {
    const key = randomBytes(32).toString("base64");
    const vault = new ConnectionVault("k1", { k1: key });
    const orgId = randomUUID();
    const connId = randomUUID();
    const secret = "sk-live-very-secret-token-123456";

    const envelope = vault.seal(orgId, connId, 1, secret);
    expect(envelope.keyId).toBe("k1");
    expect(vault.open(orgId, connId, 1, envelope)).toBe(secret);

    // Wrong revision or wrong org must fail GCM authentication
    expect(() => vault.open(orgId, connId, 2, envelope)).toThrow();
    expect(() => vault.open(randomUUID(), connId, 1, envelope)).toThrow();
  });

  it("derives deterministic vault from RUNTIME_MASTER_KEY", () => {
    const vault = connectionVaultFromEnvironment({ RUNTIME_MASTER_KEY: "test-master-secret-value-12345" });
    const orgId = randomUUID();
    const connId = randomUUID();
    const env = vault.seal(orgId, connId, 1, "secret-token-xyz");
    expect(vault.open(orgId, connId, 1, env)).toBe("secret-token-xyz");
  });

  it("scrubs and detects credentials split arbitrarily across streamed chunks", () => {
    const secret = "sk-supersecret-98765";
    const filter = new StreamingCredentialFilter([secret], ["blocked@secret.org"]);

    const safeChunks: string[] = [];
    let leaked = false;
    const stream = "Hello there, ";
    for (const ch of stream.split("")) {
      const res = filter.push(ch);
      if (res.leaked) leaked = true;
      safeChunks.push(res.safeText);
    }
    expect(leaked).toBe(false);

    // Now drip the secret 3 chars at a time across chunk boundaries
    for (let i = 0; i < secret.length; i += 3) {
      const res = filter.push(secret.slice(i, i + 3));
      if (res.leaked) leaked = true;
      safeChunks.push(res.safeText);
    }
    expect(leaked).toBe(true);
    expect(safeChunks.join("")).not.toContain(secret);
    expect(filter.flush().leaked).toBe(true);
  });

  it("flushes benign text intact without withholding characters after end of stream", () => {
    const filter = new StreamingCredentialFilter(["sk-secret-value-9999"]);
    const out: string[] = [];
    for (const part of ["All ", "systems ", "operational."]) {
      const r = filter.push(part);
      expect(r.leaked).toBe(false);
      out.push(r.safeText);
    }
    const end = filter.flush();
    expect(end.leaked).toBe(false);
    out.push(end.safeText);
    expect(out.join("")).toBe("All systems operational.");
  });
});
