import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { canonicalJson, PlatformError } from "../contracts/primitives";

export interface SecretEnvelope {
  keyId: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

const unavailable = () => new PlatformError("CONNECTION_VAULT_UNAVAILABLE", 503, "Connection credentials are unavailable");

export class ConnectionVault {
  private readonly keys = new Map<string, Buffer>();

  constructor(readonly activeKeyId: string, keys: Record<string, string>) {
    for (const [id, encoded] of Object.entries(keys)) {
      const key = Buffer.from(encoded, "base64");
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || key.length !== 32) {
        throw unavailable();
      }
      this.keys.set(id, key);
    }
    if (!this.keys.has(activeKeyId)) throw unavailable();
  }

  private aad(org: string, id: string, revision: number): Buffer {
    return Buffer.from(canonicalJson({ organizationId: org, connectionId: id, credentialRevision: revision }));
  }

  seal(org: string, id: string, revision: number, secret: string, maxBytes = 65536): SecretEnvelope {
    if (Buffer.byteLength(secret) < 8 || Buffer.byteLength(secret) > maxBytes) {
      throw new PlatformError("CONNECTION_KEY_INVALID", 400, "Connection credential length is invalid");
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.keys.get(this.activeKeyId)!, iv);
    cipher.setAAD(this.aad(org, id, revision));
    const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    return {
      keyId: this.activeKeyId,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
  }

  open(org: string, id: string, revision: number, envelope: SecretEnvelope): string {
    try {
      const key = this.keys.get(envelope.keyId);
      if (!key) throw unavailable();
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
      decipher.setAAD(this.aad(org, id, revision));
      decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
      return Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "base64")), decipher.final()]).toString("utf8");
    } catch {
      throw unavailable();
    }
  }
}

export function connectionVaultFromEnvironment(env: NodeJS.ProcessEnv = process.env): ConnectionVault {
  if (env.AGENTS_CONNECTION_KEYS && env.AGENTS_CONNECTION_ACTIVE_KEY) {
    try {
      return new ConnectionVault(env.AGENTS_CONNECTION_ACTIVE_KEY, JSON.parse(env.AGENTS_CONNECTION_KEYS));
    } catch {
      throw unavailable();
    }
  }
  const master = env.RUNTIME_MASTER_KEY || "dev-master-key-change-me-32bytes!!";
  const derived = createHash("sha256").update(master).digest("base64");
  return new ConnectionVault("default", { default: derived });
}
