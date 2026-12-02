import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { PlatformError, sha256Hex, type InitiatingPrincipal } from "../../contracts/primitives";
import type { AuthenticatedCaller, CredentialScope } from "../../contracts/applications";
import { grantOperationSchema, type AgentConfiguration, type ExecutionGrant } from "../../contracts/execution";
import type { AuthProvider } from "../../contracts/plugins";
import { verifyDelegatedAssertion } from "../../infrastructure/action-authority";
import { transaction } from "../../infrastructure/database";

export const ALL_CREDENTIAL_SCOPES: CredentialScope[] = [
  "agents:read",
  "agents:manage",
  "agents:publish",
  "connections:manage",
  "runs:start",
  "runs:read",
  "runs:control",
  "reviews:decide",
  "knowledge:manage",
  "memory:manage",
];

export const credentialScopeSchema = z.enum([
  "agents:read",
  "agents:manage",
  "agents:publish",
  "connections:manage",
  "runs:start",
  "runs:read",
  "runs:control",
  "reviews:decide",
  "knowledge:manage",
  "memory:manage",
]);

export function extractBearerOrApiKey(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const xKey = request.headers["x-api-key"];
  if (typeof xKey === "string" && xKey.trim()) {
    return xKey.trim();
  }
  return null;
}

export class BuiltinApiKeyAuthProvider implements AuthProvider {
  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
  ) {}

  async authenticate(request: FastifyRequest, requiredScope: CredentialScope): Promise<AuthenticatedCaller> {
    const token = extractBearerOrApiKey(request);
    if (!token) {
      throw new PlatformError("UNAUTHENTICATED", 401, "Missing Bearer token or x-api-key header");
    }
    const secretHash = sha256Hex(token);

    const apiKeyRes = await this.pool.query<{
      id: string;
      organization_id: string;
      account_id: string | null;
      scopes: string[];
    }>(
      `SELECT id, organization_id, account_id, scopes
       FROM ${this.schema}.api_keys
       WHERE secret_hash = $1 AND revoked_at IS NULL`,
      [secretHash],
    );
    if (apiKeyRes.rowCount) {
      const row = apiKeyRes.rows[0]!;
      const scopes = new Set<CredentialScope>();
      for (const s of row.scopes) {
        const parsed = credentialScopeSchema.safeParse(s);
        if (parsed.success) scopes.add(parsed.data);
      }
      if (!scopes.has(requiredScope)) {
        throw new PlatformError("INSUFFICIENT_SCOPE", 403, `Credential lacks required scope '${requiredScope}'`);
      }
      void this.pool
        .query(`UPDATE ${this.schema}.api_keys SET last_used_at = now() WHERE id = $1`, [row.id])
        .catch(() => {});
      return {
        organizationId: row.organization_id,
        accountId: row.account_id ?? row.id,
        callerClientId: `api_key:${row.id}`,
        scopes,
        credentialKind: "api_key",
        credentialId: row.id,
      };
    }

    const appRes = await this.pool.query<{
      credential_id: string;
      organization_id: string;
      application_id: string;
      created_by: string;
      scopes: string[];
      agent_ids: string[];
      app_revoked_at: Date | null;
    }>(
      `SELECT ac.id AS credential_id, ac.organization_id, ac.application_id, a.created_by, ac.scopes,
              a.agent_ids, a.revoked_at AS app_revoked_at
       FROM ${this.schema}.application_credentials ac
       JOIN ${this.schema}.applications a
         ON a.organization_id = ac.organization_id AND a.id = ac.application_id
       WHERE ac.secret_hash = $1 AND ac.revoked_at IS NULL`,
      [secretHash],
    );
    if (appRes.rowCount) {
      const row = appRes.rows[0]!;
      if (row.app_revoked_at) {
        throw new PlatformError("APPLICATION_REVOKED", 403, "Application has been revoked");
      }
      const scopes = new Set<CredentialScope>();
      for (const s of row.scopes) {
        const parsed = credentialScopeSchema.safeParse(s);
        if (parsed.success) scopes.add(parsed.data);
      }
      if (!scopes.has(requiredScope)) {
        throw new PlatformError("INSUFFICIENT_SCOPE", 403, `Application credential lacks required scope '${requiredScope}'`);
      }
      return {
        organizationId: row.organization_id,
        accountId: row.created_by,
        callerClientId: `application:${row.credential_id}`,
        scopes,
        credentialKind: "application",
        credentialId: row.credential_id,
        applicationId: row.application_id,
        allowedAgentIds: row.agent_ids,
      };
    }

    throw new PlatformError("INVALID_CREDENTIALS", 401, "API key or application credential is invalid or revoked");
  }
}

export class AccessStore {
  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
  ) {}

  async createApiKey(input: {
    organizationId: string;
    accountId: string;
    name: string;
    scopes?: CredentialScope[];
  }): Promise<{ id: string; name: string; keyPrefix: string; secret: string; scopes: CredentialScope[]; createdAt: string }> {
    const id = randomUUID();
    const secret = `ka_key_${randomBytes(24).toString("base64url")}`;
    const keyPrefix = secret.slice(0, 14);
    const secretHash = sha256Hex(secret);
    const scopes = input.scopes?.length ? input.scopes : ALL_CREDENTIAL_SCOPES;

    const res = await this.pool.query<{ created_at: Date }>(
      `INSERT INTO ${this.schema}.api_keys(id, organization_id, account_id, name, key_prefix, secret_hash, scopes)
       VALUES ($1,$2,$3,$4,$5,$6,$7::text[])
       RETURNING created_at`,
      [id, input.organizationId, input.accountId, input.name, keyPrefix, secretHash, scopes],
    );
    return {
      id,
      name: input.name,
      keyPrefix,
      secret,
      scopes,
      createdAt: res.rows[0]!.created_at.toISOString(),
    };
  }

  async listApiKeys(organizationId: string) {
    const res = await this.pool.query(
      `SELECT id, organization_id, account_id, name, key_prefix, scopes, last_used_at, created_at, revoked_at
       FROM ${this.schema}.api_keys WHERE organization_id = $1 ORDER BY created_at DESC`,
      [organizationId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      keyPrefix: String(r.key_prefix),
      scopes: r.scopes as CredentialScope[],
      lastUsedAt: r.last_used_at ? new Date(String(r.last_used_at)).toISOString() : null,
      createdAt: new Date(String(r.created_at)).toISOString(),
      revokedAt: r.revoked_at ? new Date(String(r.revoked_at)).toISOString() : null,
    }));
  }

  async revokeApiKey(organizationId: string, keyId: string): Promise<void> {
    const res = await this.pool.query(
      `UPDATE ${this.schema}.api_keys SET revoked_at = now()
       WHERE organization_id = $1 AND id = $2 AND revoked_at IS NULL`,
      [organizationId, keyId],
    );
    if (!res.rowCount) throw new PlatformError("API_KEY_NOT_FOUND", 404, "API key not found");
  }

  async createApplication(input: {
    organizationId: string;
    createdBy: string;
    name: string;
    agentIds?: string[];
    scopes?: CredentialScope[];
  }) {
    const appId = randomUUID();
    const credId = randomUUID();
    const secret = `ka_app_${randomBytes(24).toString("base64url")}`;
    const secretHash = sha256Hex(secret);
    const scopes = input.scopes?.length ? input.scopes : (["runs:start", "runs:read", "runs:control", "agents:read"] as CredentialScope[]);

    const row = await transaction(this.pool, async (db) => {
      const appRes = await db.query(
        `INSERT INTO ${this.schema}.applications(id, organization_id, name, agent_ids, created_by)
         VALUES ($1,$2,$3,$4::uuid[],$5) RETURNING *`,
        [appId, input.organizationId, input.name, input.agentIds ?? [], input.createdBy],
      );
      await db.query(
        `INSERT INTO ${this.schema}.application_credentials(id, organization_id, application_id, secret_hash, scopes)
         VALUES ($1,$2,$3,$4,$5::text[])`,
        [credId, input.organizationId, appId, secretHash, scopes],
      );
      return appRes.rows[0]!;
    });

    return {
      application: {
        id: String(row.id),
        organizationId: String(row.organization_id),
        name: String(row.name),
        agentIds: (row.agent_ids ?? []) as string[],
        createdAt: new Date(String(row.created_at)).toISOString(),
        revokedAt: null,
      },
      credential: { id: credId, secret, scopes },
    };
  }

  async listApplications(organizationId: string) {
    const res = await this.pool.query(
      `SELECT * FROM ${this.schema}.applications WHERE organization_id = $1 ORDER BY created_at DESC`,
      [organizationId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      organizationId: String(r.organization_id),
      name: String(r.name),
      agentIds: (r.agent_ids ?? []) as string[],
      createdAt: new Date(String(r.created_at)).toISOString(),
      revokedAt: r.revoked_at ? new Date(String(r.revoked_at)).toISOString() : null,
    }));
  }

  async registerSigningKey(input: {
    organizationId: string;
    applicationId: string;
    createdBy: string;
    publicKeyPem: string;
  }) {
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO ${this.schema}.application_signing_keys(id, organization_id, application_id, public_key, algorithm, created_by)
       VALUES ($1,$2,$3,$4,'ed25519',$5)`,
      [id, input.organizationId, input.applicationId, input.publicKeyPem, input.createdBy],
    );
    return { id, applicationId: input.applicationId, algorithm: "ed25519" as const };
  }

  async verifyApplicationAssertion(input: {
    organizationId: string;
    applicationId: string;
    assertion: string;
    audience?: string;
  }) {
    const keysRes = await this.pool.query<{ id: string; public_key: string }>(
      `SELECT id, public_key FROM ${this.schema}.application_signing_keys
       WHERE organization_id = $1 AND application_id = $2 AND revoked_at IS NULL
       ORDER BY created_at DESC`,
      [input.organizationId, input.applicationId],
    );
    if (!keysRes.rowCount) {
      throw new PlatformError("NO_ACTIVE_SIGNING_KEY", 401, "Application has no active Ed25519 signing key");
    }
    let lastError: unknown;
    for (const k of keysRes.rows) {
      try {
        return verifyDelegatedAssertion(
          input.assertion,
          k.public_key,
          { applicationId: input.applicationId, organizationId: input.organizationId, audience: input.audience },
        );
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new PlatformError("INVALID_ASSERTION", 401, "Delegated assertion failed");
  }

  async issueExecutionGrant(input: {
    organizationId: string;
    resourceId: string;
    callerClientId: string;
    principal: InitiatingPrincipal;
    applicationCredentialId?: string | null;
    versionId: string;
    configuration: AgentConfiguration;
    rootTokenLimit?: number;
    ttlSeconds?: number;
  }): Promise<ExecutionGrant> {
    const grantId = randomUUID();
    const ops = [
      "model.reply",
      "tasks.read",
      "tasks.cancel",
      ...(input.configuration.sourceRevisionIds.length ? ["knowledge.read"] : []),
      ...(input.configuration.connectedToolBindingIds.length ? ["connected.read", "connected.execute"] : []),
      ...(input.configuration.memory.enabled ? ["memory.read", "memory.propose"] : []),
      ...(input.configuration.capabilities.delegation.enabled ? ["delegation.execute"] : []),
      ...(input.configuration.capabilities.sandbox.enabled ? ["sandbox.execute", "artifact.read", "artifact.write"] : []),
    ].map((o) => grantOperationSchema.parse(o));

    const maxContextTokens = Math.max(2048, input.configuration.context.maxInputTokens ?? 32768);
    const rootTokenLimit = Math.max(maxContextTokens, input.rootTokenLimit ?? 128000);
    const expiresAt = new Date(Date.now() + (input.ttlSeconds ?? 365 * 24 * 3600) * 1000);

    await this.pool.query(
      `INSERT INTO ${this.schema}.execution_grants(
         id, organization_id, resource_id, caller_client_id, principal, application_credential_id,
         version_id, operations, source_revision_ids, connected_tool_binding_ids,
         max_input_bytes, max_output_tokens, max_context_tokens, root_token_limit, expires_at
       ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8::jsonb,$9::uuid[],$10::uuid[],$11,$12,$13,$14,$15)`,
      [
        grantId,
        input.organizationId,
        input.resourceId,
        input.callerClientId,
        JSON.stringify(input.principal),
        input.applicationCredentialId ?? null,
        input.versionId,
        JSON.stringify(ops),
        input.configuration.sourceRevisionIds,
        input.configuration.connectedToolBindingIds,
        input.configuration.model.maxInputBytes,
        input.configuration.model.maxOutputTokens,
        maxContextTokens,
        rootTokenLimit,
        expiresAt,
      ],
    );

    return {
      id: grantId,
      organizationId: input.organizationId,
      resourceId: input.resourceId,
      callerClientId: input.callerClientId,
      principal: input.principal,
      applicationCredentialId: input.applicationCredentialId ?? null,
      versionId: input.versionId,
      operations: ops,
      sourceRevisionIds: input.configuration.sourceRevisionIds,
      connectedToolBindingIds: input.configuration.connectedToolBindingIds,
      maxInputBytes: input.configuration.model.maxInputBytes,
      maxOutputTokens: input.configuration.model.maxOutputTokens,
      maxContextTokens,
      rootTokenLimit,
      expiresAt: expiresAt.toISOString(),
      revokedAt: null,
    };
  }

  async getExecutionGrant(organizationId: string, grantId: string): Promise<ExecutionGrant | null> {
    const res = await this.pool.query(
      `SELECT * FROM ${this.schema}.execution_grants WHERE organization_id = $1 AND id = $2`,
      [organizationId, grantId],
    );
    if (!res.rowCount) return null;
    const r = res.rows[0]!;
    return {
      id: String(r.id),
      organizationId: String(r.organization_id),
      resourceId: String(r.resource_id),
      callerClientId: String(r.caller_client_id),
      principal: r.principal as InitiatingPrincipal,
      applicationCredentialId: r.application_credential_id ? String(r.application_credential_id) : null,
      versionId: String(r.version_id),
      operations: (r.operations ?? []) as ExecutionGrant["operations"],
      sourceRevisionIds: (r.source_revision_ids ?? []) as string[],
      connectedToolBindingIds: (r.connected_tool_binding_ids ?? []) as string[],
      maxInputBytes: Number(r.max_input_bytes),
      maxOutputTokens: Number(r.max_output_tokens),
      maxContextTokens: Number(r.max_context_tokens),
      rootTokenLimit: Number(r.root_token_limit),
      expiresAt: new Date(String(r.expires_at)).toISOString(),
      revokedAt: r.revoked_at ? new Date(String(r.revoked_at)).toISOString() : null,
    };
  }
}
