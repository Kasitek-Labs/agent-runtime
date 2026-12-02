import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { PlatformError, requestDigest } from "../../contracts/primitives";
import { agentConfigurationSchema, type AgentConfiguration } from "../../contracts/execution";
import { transaction } from "../../infrastructure/database";

export interface AgentRecord {
  id: string;
  organizationId: string;
  name: string;
  purpose: string;
  draft: AgentConfiguration;
  draftRevision: number;
  defaultVersionId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentVersionRecord {
  id: string;
  organizationId: string;
  agentId: string;
  number: number;
  draftRevision: number;
  executionKind: "agent" | "business" | "workspace";
  configuration: AgentConfiguration;
  compositionDigest: string;
  createdBy: string;
  createdAt: string;
}

export class AgentStore {
  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
  ) {}

  async createAgent(input: {
    organizationId: string;
    createdBy: string;
    name: string;
    purpose?: string;
    configuration: AgentConfiguration;
    autoPublish?: boolean;
  }): Promise<{ agent: AgentRecord; publishedVersion: AgentVersionRecord | null }> {
    const parsedConfig = agentConfigurationSchema.parse(input.configuration);
    const agentId = randomUUID();

    return transaction(this.pool, async (db) => {
      const inserted = await db.query(
        `INSERT INTO ${this.schema}.agents(id, organization_id, name, purpose, draft, draft_revision, created_by)
         VALUES ($1,$2,$3,$4,$5::jsonb,1,$6)
         RETURNING *`,
        [agentId, input.organizationId, input.name.trim(), (input.purpose ?? "").trim(), JSON.stringify(parsedConfig), input.createdBy],
      );

      let publishedVersion: AgentVersionRecord | null = null;
      if (input.autoPublish ?? true) {
        publishedVersion = await this.publishInTx(db, {
          organizationId: input.organizationId,
          agentId,
          createdBy: input.createdBy,
          setDefault: true,
        });
      }

      const reloaded = await db.query(`SELECT * FROM ${this.schema}.agents WHERE id = $1`, [agentId]);
      return {
        agent: mapAgent(reloaded.rows[0] ?? inserted.rows[0]!),
        publishedVersion,
      };
    });
  }

  async getAgent(organizationId: string, agentId: string): Promise<AgentRecord> {
    const res = await this.pool.query(
      `SELECT * FROM ${this.schema}.agents WHERE organization_id = $1 AND id = $2`,
      [organizationId, agentId],
    );
    if (!res.rowCount) throw new PlatformError("AGENT_NOT_FOUND", 404, "Agent not found");
    return mapAgent(res.rows[0]!);
  }

  async listAgents(organizationId: string): Promise<AgentRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM ${this.schema}.agents WHERE organization_id = $1 ORDER BY updated_at DESC`,
      [organizationId],
    );
    return res.rows.map(mapAgent);
  }

  async updateAgentDraft(input: {
    organizationId: string;
    agentId: string;
    name?: string;
    purpose?: string;
    configuration: AgentConfiguration;
  }): Promise<AgentRecord> {
    const parsed = agentConfigurationSchema.parse(input.configuration);
    const res = await this.pool.query(
      `UPDATE ${this.schema}.agents
       SET name = COALESCE($3, name),
           purpose = COALESCE($4, purpose),
           draft = $5::jsonb,
           draft_revision = draft_revision + 1,
           updated_at = now()
       WHERE organization_id = $1 AND id = $2
       RETURNING *`,
      [input.organizationId, input.agentId, input.name ?? null, input.purpose ?? null, JSON.stringify(parsed)],
    );
    if (!res.rowCount) throw new PlatformError("AGENT_NOT_FOUND", 404, "Agent not found");
    return mapAgent(res.rows[0]!);
  }

  async publishVersion(input: {
    organizationId: string;
    agentId: string;
    createdBy: string;
    setDefault?: boolean;
  }): Promise<AgentVersionRecord> {
    return transaction(this.pool, (db) =>
      this.publishInTx(db, {
        organizationId: input.organizationId,
        agentId: input.agentId,
        createdBy: input.createdBy,
        setDefault: input.setDefault ?? true,
      }),
    );
  }

  private async publishInTx(
    db: PoolClient,
    input: { organizationId: string; agentId: string; createdBy: string; setDefault: boolean },
  ): Promise<AgentVersionRecord> {
    const agentRes = await db.query<{ draft: unknown; draft_revision: number }>(
      `SELECT draft, draft_revision FROM ${this.schema}.agents
       WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
      [input.organizationId, input.agentId],
    );
    if (!agentRes.rowCount) throw new PlatformError("AGENT_NOT_FOUND", 404, "Agent not found");

    const draftConfig = agentConfigurationSchema.parse(agentRes.rows[0]!.draft);
    const draftRevision = Number(agentRes.rows[0]!.draft_revision);
    const compositionDigest = requestDigest(draftConfig);

    const maxRes = await db.query<{ max_num: string | null }>(
      `SELECT MAX(number)::text AS max_num FROM ${this.schema}.agent_versions WHERE agent_id = $1`,
      [input.agentId],
    );
    const nextNumber = (maxRes.rows[0]?.max_num ? Number(maxRes.rows[0].max_num) : 0) + 1;
    const versionId = randomUUID();

    const ins = await db.query(
      `INSERT INTO ${this.schema}.agent_versions(
         id, organization_id, agent_id, number, draft_revision, execution_kind,
         configuration, composition_digest, tool_bindings, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb,$10)
       RETURNING *`,
      [
        versionId,
        input.organizationId,
        input.agentId,
        nextNumber,
        draftRevision,
        draftConfig.executionKind,
        JSON.stringify(draftConfig),
        compositionDigest,
        JSON.stringify(draftConfig.connectedToolBindingIds),
        input.createdBy,
      ],
    );

    if (input.setDefault) {
      await db.query(
        `UPDATE ${this.schema}.agents SET default_version_id = $2, updated_at = now() WHERE id = $1`,
        [input.agentId, versionId],
      );
    }

    return mapVersion(ins.rows[0]!);
  }

  async getVersion(organizationId: string, agentId: string, versionId: string): Promise<AgentVersionRecord> {
    const res = await this.pool.query(
      `SELECT * FROM ${this.schema}.agent_versions WHERE organization_id = $1 AND agent_id = $2 AND id = $3`,
      [organizationId, agentId, versionId],
    );
    if (!res.rowCount) throw new PlatformError("AGENT_VERSION_NOT_FOUND", 404, "Agent version not found");
    return mapVersion(res.rows[0]!);
  }

  async listVersions(organizationId: string, agentId: string): Promise<AgentVersionRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM ${this.schema}.agent_versions WHERE organization_id = $1 AND agent_id = $2 ORDER BY number DESC`,
      [organizationId, agentId],
    );
    return res.rows.map(mapVersion);
  }
}

function mapAgent(r: Record<string, unknown>): AgentRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    name: String(r.name),
    purpose: String(r.purpose ?? ""),
    draft: agentConfigurationSchema.parse(r.draft),
    draftRevision: Number(r.draft_revision),
    defaultVersionId: r.default_version_id ? String(r.default_version_id) : null,
    createdBy: String(r.created_by),
    createdAt: new Date(String(r.created_at)).toISOString(),
    updatedAt: new Date(String(r.updated_at)).toISOString(),
  };
}

function mapVersion(r: Record<string, unknown>): AgentVersionRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    agentId: String(r.agent_id),
    number: Number(r.number),
    draftRevision: Number(r.draft_revision),
    executionKind: r.execution_kind as AgentVersionRecord["executionKind"],
    configuration: agentConfigurationSchema.parse(r.configuration),
    compositionDigest: String(r.composition_digest),
    createdBy: String(r.created_by),
    createdAt: new Date(String(r.created_at)).toISOString(),
  };
}
