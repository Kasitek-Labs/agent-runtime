import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { z } from "zod";
import { PlatformError, requestDigest } from "../contracts/primitives";

const assertionPayloadSchema = z.strictObject({
  applicationId: z.uuid(),
  organizationId: z.uuid(),
  subject: z.string().min(1).max(256),
  audience: z.string().min(1).max(512),
  issuedAt: z.iso.datetime({ offset: true }),
  expiresAt: z.iso.datetime({ offset: true }),
});

export type DelegatedAssertionPayload = z.infer<typeof assertionPayloadSchema>;

export function signDelegatedAssertion(payload: DelegatedAssertionPayload, privateKeyPem: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = sign(null, Buffer.from(encoded, "utf8"), createPrivateKey(privateKeyPem)).toString("base64url");
  return `${encoded}.${sig}`;
}

export function verifyDelegatedAssertion(
  token: string,
  publicKeyPem: string,
  expected: { applicationId: string; organizationId: string; audience?: string },
  now = new Date(),
): DelegatedAssertionPayload & { assertionDigest: string } {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new PlatformError("INVALID_ASSERTION", 401, "Malformed delegated assertion");
  }
  const [encoded, sig] = parts;
  let validSig = false;
  try {
    validSig = verify(null, Buffer.from(encoded, "utf8"), createPublicKey(publicKeyPem), Buffer.from(sig, "base64url"));
  } catch {
    validSig = false;
  }
  if (!validSig) {
    throw new PlatformError("INVALID_ASSERTION", 401, "Delegated assertion signature failed verification");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new PlatformError("INVALID_ASSERTION", 401, "Invalid delegated assertion payload");
  }
  const parsed = assertionPayloadSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PlatformError("INVALID_ASSERTION", 401, "Delegated assertion schema validation failed");
  }
  const payload = parsed.data;
  if (payload.applicationId !== expected.applicationId || payload.organizationId !== expected.organizationId) {
    throw new PlatformError("ASSERTION_SCOPE_MISMATCH", 403, "Delegated assertion does not match caller workspace or application");
  }
  if (expected.audience && payload.audience !== expected.audience) {
    throw new PlatformError("ASSERTION_AUDIENCE_MISMATCH", 403, "Delegated assertion audience mismatch");
  }
  const issued = new Date(payload.issuedAt).getTime();
  const expires = new Date(payload.expiresAt).getTime();
  const nowMs = now.getTime();
  if (expires <= issued || nowMs > expires || issued > nowMs + 60_000) {
    throw new PlatformError("ASSERTION_EXPIRED", 401, "Delegated assertion expired or not yet valid");
  }
  return { ...payload, assertionDigest: requestDigest(payload) };
}

export function approvalRequestDigest(input: {
  toolName: string;
  bindingDigest: string;
  arguments: Record<string, unknown>;
}): string {
  return requestDigest({
    toolName: input.toolName,
    bindingDigest: input.bindingDigest,
    arguments: input.arguments,
  });
}
