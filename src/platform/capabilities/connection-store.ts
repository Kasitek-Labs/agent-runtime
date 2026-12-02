import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { PlatformError, requestDigest } from "../../contracts/primitives";
import { discoverMcpTools } from "../../adapters/providers/mcp-client";
import { transaction } from "../../infrastructure/database";
import type { ConnectionVault, SecretEnvelope } from "../../infrastructure/vault";

export class CapabilityConnectionStore {
  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
    private readonly vault: ConnectionVault,
  ) {}

  async createConnection(input: {
    organizationId: string;
    createdBy: string;
    kind: "mcp" | "openapi" | "http";
    name: string;
    endpoint: string;
    authorizationSecret?: string;
    targetId?: string;
  }) {
    const connectionId = randomUUID();
    const targetId = input.targetId ?? input.name.toLowerCase().replace(/[^a-z0-9_-]/g, "-");

    await transaction(this.pool, async (db) => {
      await db.query(
        `INSERT INTO ${this.schema}.connections(
           id, organization_id, kind, name, target_id, endpoint, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [connectionId, input.organizationId, input.kind, input.name, targetId, input.endpoint, input.createdBy],
      );
      if (input.authorizationSecret) {
        const envelope = this.vault.seal(input.organizationId, connectionId, 1, input.authorizationSecret);
        await db.query(
          `INSERT INTO ${this.schema}.connection_credentials(connection_id, revision, envelope, state)
           VALUES ($1, 1, $2::jsonb, 'active')`,
          [connectionId, JSON.stringify(envelope)],
        );
      }
    });

    return { id: connectionId, kind: input.kind, name: input.name, endpoint: input.endpoint };
  }

  async listConnections(organizationId: string) {
    const res = await this.pool.query(
      `SELECT id, kind, name, target_id, endpoint, policy_revision, state, created_at
       FROM ${this.schema}.connections WHERE organization_id = $1 AND state <> 'removed' ORDER BY created_at DESC`,
      [organizationId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      kind: String(r.kind),
      name: String(r.name),
      targetId: String(r.target_id),
      endpoint: r.endpoint ? String(r.endpoint) : null,
      policyRevision: Number(r.policy_revision),
      state: String(r.state),
      createdAt: new Date(String(r.created_at)).toISOString(),
    }));
  }

  async discoverMcpAndCreateBindings(input: {
    organizationId: string;
    accountId: string;
    connectionId: string;
    toolsRequiringApproval?: string[];
  }) {
    const conn = await this.pool.query<{
      id: string;
      kind: string;
      endpoint: string | null;
      credential_revision: number;
      name: string;
      envelope: SecretEnvelope | null;
    }>(
      `SELECT c.id, c.kind, c.endpoint, c.credential_revision, c.name, cc.envelope
       FROM ${this.schema}.connections c
       LEFT JOIN ${this.schema}.connection_credentials cc
         ON cc.connection_id = c.id AND cc.revision = c.credential_revision AND cc.state = 'active'
       WHERE c.organization_id = $1 AND c.id = $2 AND c.state = 'active'`,
      [input.organizationId, input.connectionId],
    );
    if (!conn.rowCount || !conn.rows[0]!.endpoint) {
      throw new PlatformError("CONNECTION_NOT_FOUND", 404, "Active connection with endpoint not found");
    }
    const row = conn.rows[0]!;
    const auth = row.envelope ? this.vault.open(input.organizationId, row.id, row.credential_revision, row.envelope) : undefined;
    const discovered = await discoverMcpTools({
      endpoint: row.endpoint!,
      ...(auth ? { authorization: auth } : {}),
    });

    const approvalSet = new Set(input.toolsRequiringApproval ?? []);
    return transaction(this.pool, async (db) => {
      const revRes = await db.query<{ max_rev: string | null }>(
        `SELECT MAX(revision)::text AS max_rev FROM ${this.schema}.capability_catalogs WHERE connection_id = $1`,
        [row.id],
      );
      const nextRev = (revRes.rows[0]?.max_rev ? Number(revRes.rows[0].max_rev) : 0) + 1;
      const catalogId = randomUUID();
      const catalogJson = { tools: discovered };
      await db.query(
        `INSERT INTO ${this.schema}.capability_catalogs(
           id, organization_id, connection_id, account_id, revision, credential_revision, policy_revision, digest, catalog
         ) VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8::jsonb)`,
        [catalogId, input.organizationId, row.id, input.accountId, nextRev, row.credential_revision, requestDigest(catalogJson), JSON.stringify(catalogJson)],
      );

      const bindings: Array<{ id: string; alias: string; toolName: string; digest: string }> = [];
      for (const tool of discovered) {
        const bindingPayload = {
          toolName: `${row.name.toLowerCase().replace(/[^a-z0-9_]/g, "_")}.${tool.name}`,
          remoteToolName: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          requiresApproval: approvalSet.has(tool.name),
        };
        const digest = requestDigest(bindingPayload);
        const bindingId = randomUUID();
        await db.query(
          `INSERT INTO ${this.schema}.capability_bindings(
             id, organization_id, connection_id, catalog_id, account_id, alias, digest, binding
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
           ON CONFLICT (organization_id, alias) DO UPDATE
           SET catalog_id = EXCLUDED.catalog_id, digest = EXCLUDED.digest, binding = EXCLUDED.binding`,
          [bindingId, input.organizationId, row.id, catalogId, input.accountId, bindingPayload.toolName, digest, JSON.stringify(bindingPayload)],
        );
        const actual = await db.query<{ id: string }>(
          `SELECT id FROM ${this.schema}.capability_bindings WHERE organization_id = $1 AND alias = $2`,
          [input.organizationId, bindingPayload.toolName],
        );
        bindings.push({ id: actual.rows[0]!.id, alias: bindingPayload.toolName, toolName: tool.name, digest });
      }
      return { catalogId, revision: nextRev, bindings };
    });
  }

  async createHttpBinding(input: {
    organizationId: string;
    accountId: string;
    connectionId: string;
    alias: string;
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
    requiresApproval?: boolean;
  }) {
    const bindingPayload = {
      toolName: input.alias,
      method: input.method,
      path: input.path,
      description: input.description ?? `${input.method} ${input.path}`,
      inputSchema: input.inputSchema ?? { type: "object", properties: {} },
      requiresApproval: Boolean(input.requiresApproval),
    };
    const digest = requestDigest(bindingPayload);
    return transaction(this.pool, async (db) => {
      const cat = await db.query<{ id: string }>(
        `SELECT id FROM ${this.schema}.capability_catalogs WHERE connection_id = $1 ORDER BY revision DESC LIMIT 1`,
        [input.connectionId],
      );
      let catalogId = cat.rows[0]?.id;
      if (!catalogId) {
        const connInfo = await db.query<{ credential_revision: number; policy_revision: number }>(
          `SELECT credential_revision, policy_revision FROM ${this.schema}.connections WHERE organization_id = $1 AND id = $2`,
          [input.organizationId, input.connectionId],
        );
        if (!connInfo.rowCount) {
          throw new PlatformError("CONNECTION_NOT_FOUND", 404, "Capability connection not found");
        }
        catalogId = randomUUID();
        const catJson = { tools: [bindingPayload] };
        await db.query(
          `INSERT INTO ${this.schema}.capability_catalogs(
             id, organization_id, connection_id, account_id, revision, credential_revision, policy_revision, digest, catalog
           ) VALUES ($1,$2,$3,$4,1,$5,$6,$7,$8::jsonb)`,
          [
            catalogId,
            input.organizationId,
            input.connectionId,
            input.accountId,
            connInfo.rows[0]!.credential_revision,
            connInfo.rows[0]!.policy_revision,
            requestDigest(catJson),
            JSON.stringify(catJson),
          ],
        );
      }
      const bindingId = randomUUID();
      await db.query(
        `INSERT INTO ${this.schema}.capability_bindings(
           id, organization_id, connection_id, catalog_id, account_id, alias, digest, binding
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
        [bindingId, input.organizationId, input.connectionId, catalogId, input.accountId, input.alias, digest, JSON.stringify(bindingPayload)],
      );
      return { id: bindingId, alias: input.alias, digest, binding: bindingPayload };
    });
  }
}
