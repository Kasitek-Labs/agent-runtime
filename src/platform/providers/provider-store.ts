import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { PlatformError } from "../../contracts/primitives";
import type { ModelProtocol, ProviderAuth } from "../../contracts/model-providers";
import { transaction } from "../../infrastructure/database";
import type { ConnectionVault } from "../../infrastructure/vault";

export class ProviderStore {
  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
    private readonly vault: ConnectionVault,
  ) {}

  async createConnection(input: {
    organizationId: string;
    createdBy: string;
    providerId: string;
    name: string;
    endpoint: string;
    protocol: ModelProtocol;
    apiKey: string;
    models?: string[];
    auth?: ProviderAuth;
    setAsDefaultModel?: string;
  }) {
    const connectionId = randomUUID();
    const useGrantId = randomUUID();
    const auth = input.auth ?? (input.providerId === "anthropic" ? { kind: "header", headerName: "x-api-key" } : input.providerId === "google" ? { kind: "header", headerName: "x-goog-api-key" } : { kind: "bearer" });
    const models = (input.models?.length ? input.models : [input.setAsDefaultModel ?? "gpt-4o-mini"]).map((id) => ({ id }));
    const envelope = this.vault.seal(input.organizationId, connectionId, 1, input.apiKey);

    await transaction(this.pool, async (db) => {
      await db.query(
        `INSERT INTO ${this.schema}.model_provider_connections(
           id, organization_id, created_by, provider_id, name, endpoint, protocol, definition, verification
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'saved')`,
        [connectionId, input.organizationId, input.createdBy, input.providerId, input.name, input.endpoint, input.protocol, JSON.stringify({ auth, models })],
      );
      await db.query(
        `INSERT INTO ${this.schema}.model_provider_credentials(
           organization_id, connection_id, revision, endpoint, protocol, envelope, state
         ) VALUES ($1,$2,1,$3,$4,$5::jsonb,'active')`,
        [input.organizationId, connectionId, input.endpoint, input.protocol, JSON.stringify(envelope)],
      );
      await db.query(
        `INSERT INTO ${this.schema}.model_provider_use_grants(
           id, organization_id, connection_id, consumer, roles, model_ids
         ) VALUES ($1,$2,$3,'{"kind":"organization"}'::jsonb,'["primary","compaction","delegated"]'::jsonb,$4::jsonb)`,
        [useGrantId, input.organizationId, connectionId, JSON.stringify(models.map((m) => m.id))],
      );

      if (input.setAsDefaultModel) {
        await db.query(
          `INSERT INTO ${this.schema}.model_provider_defaults(
             organization_id, connection_id, model_id, use_grant_id, revision, updated_by
           ) VALUES ($1,$2,$3,$4,1,$5)
           ON CONFLICT (organization_id) DO UPDATE
           SET connection_id = EXCLUDED.connection_id,
               model_id = EXCLUDED.model_id,
               use_grant_id = EXCLUDED.use_grant_id,
               revision = model_provider_defaults.revision + 1,
               updated_by = EXCLUDED.updated_by,
               updated_at = now()`,
          [input.organizationId, connectionId, input.setAsDefaultModel, useGrantId, input.createdBy],
        );
      }
    });

    return { id: connectionId, providerId: input.providerId, name: input.name, endpoint: input.endpoint, protocol: input.protocol, useGrantId, models: models.map((m) => m.id) };
  }

  async listConnections(organizationId: string) {
    const res = await this.pool.query(
      `SELECT id, provider_id, name, endpoint, protocol, definition, credential_revision, state, verification, created_at
       FROM ${this.schema}.model_provider_connections
       WHERE organization_id = $1 AND state <> 'removed'
       ORDER BY created_at DESC`,
      [organizationId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      providerId: String(r.provider_id),
      name: String(r.name),
      endpoint: String(r.endpoint),
      protocol: String(r.protocol),
      definition: r.definition,
      credentialRevision: Number(r.credential_revision),
      state: String(r.state),
      verification: String(r.verification),
      createdAt: new Date(String(r.created_at)).toISOString(),
    }));
  }

  async setDefaultModel(input: { organizationId: string; updatedBy: string; connectionId: string; modelId: string }) {
    const grant = await this.pool.query<{ id: string }>(
      `SELECT id FROM ${this.schema}.model_provider_use_grants
       WHERE organization_id = $1 AND connection_id = $2 AND state = 'active' LIMIT 1`,
      [input.organizationId, input.connectionId],
    );
    if (!grant.rowCount) {
      throw new PlatformError("MODEL_CONNECTION_NOT_FOUND", 404, "Provider connection or active grant not found");
    }
    await this.pool.query(
      `INSERT INTO ${this.schema}.model_provider_defaults(
         organization_id, connection_id, model_id, use_grant_id, revision, updated_by
       ) VALUES ($1,$2,$3,$4,1,$5)
       ON CONFLICT (organization_id) DO UPDATE
       SET connection_id = EXCLUDED.connection_id,
           model_id = EXCLUDED.model_id,
           use_grant_id = EXCLUDED.use_grant_id,
           revision = model_provider_defaults.revision + 1,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
      [input.organizationId, input.connectionId, input.modelId, grant.rows[0]!.id, input.updatedBy],
    );
  }
}
