import { generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  agentConfigurationSchema,
  assertGrantAuthority,
  type ExecutionGrant,
} from "../src/contracts/execution";
import {
  approvalRequestDigest,
  signDelegatedAssertion,
  verifyDelegatedAssertion,
} from "../src/infrastructure/action-authority";

describe("Contracts, Execution Grants & Ed25519 Delegated Assertions", () => {
  const orgId = randomUUID();
  const versionId = randomUUID();
  const baseConfig = agentConfigurationSchema.parse({
    instructions: "Be helpful",
    memory: { enabled: true },
    capabilities: { delegation: { enabled: true }, sandbox: { enabled: false } },
  });

  const baseGrant: ExecutionGrant = {
    id: randomUUID(),
    organizationId: orgId,
    resourceId: "agent:a1",
    callerClientId: "api_key:k1",
    principal: { kind: "api_key", keyId: "k1", accountId: randomUUID() },
    applicationCredentialId: null,
    versionId,
    operations: ["model.reply", "memory.read", "memory.propose", "delegation.execute"],
    sourceRevisionIds: [],
    connectedToolBindingIds: [],
    maxInputBytes: 65536,
    maxOutputTokens: 8192,
    maxContextTokens: 32768,
    rootTokenLimit: 128000,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    revokedAt: null,
  };

  it("allows valid grant authority matching capabilities and limits", () => {
    expect(() =>
      assertGrantAuthority(
        baseGrant,
        {
          organizationId: orgId,
          resourceId: "agent:a1",
          callerClientId: "api_key:k1",
          principal: baseGrant.principal,
        },
        versionId,
        baseConfig,
      ),
    ).not.toThrow();
  });

  it("rejects expired, revoked, or escalated grants", () => {
    expect(() =>
      assertGrantAuthority(
        { ...baseGrant, revokedAt: new Date().toISOString() },
        { organizationId: orgId, resourceId: "agent:a1", callerClientId: "api_key:k1", principal: baseGrant.principal },
        versionId,
        baseConfig,
      ),
    ).toThrow(/expired or was revoked/);

    const sandboxConfig = agentConfigurationSchema.parse({
      instructions: "Run shell",
      capabilities: { delegation: { enabled: false }, sandbox: { enabled: true } },
    });
    expect(() =>
      assertGrantAuthority(
        baseGrant,
        { organizationId: orgId, resourceId: "agent:a1", callerClientId: "api_key:k1", principal: baseGrant.principal },
        versionId,
        sandboxConfig,
      ),
    ).toThrow(/exceeds granted capabilities/);
  });

  it("signs and verifies Ed25519 delegated assertions with strict audience/expiry checks", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const appId = randomUUID();
    const now = new Date();

    const token = signDelegatedAssertion(
      {
        applicationId: appId,
        organizationId: orgId,
        subject: "user-42",
        audience: "kasitek-agent-runtime",
        issuedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      },
      privPem,
    );

    const verified = verifyDelegatedAssertion(token, pubPem, {
      applicationId: appId,
      organizationId: orgId,
      audience: "kasitek-agent-runtime",
    });
    expect(verified.subject).toBe("user-42");
    expect(verified.assertionDigest).toHaveLength(64);

    expect(() =>
      verifyDelegatedAssertion(token, pubPem, {
        applicationId: appId,
        organizationId: orgId,
        audience: "wrong-audience",
      }),
    ).toThrow(/audience/);
  });

  it("computes order-independent canonical approval request digests", () => {
    const d1 = approvalRequestDigest({ toolName: "crm.update", bindingDigest: "a".repeat(64), arguments: { b: 2, a: 1 } });
    const d2 = approvalRequestDigest({ toolName: "crm.update", bindingDigest: "a".repeat(64), arguments: { a: 1, b: 2 } });
    expect(d1).toBe(d2);
    expect(d1).toHaveLength(64);
  });
});
