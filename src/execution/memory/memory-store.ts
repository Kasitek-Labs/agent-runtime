import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { buildSearchTsQuery, PlatformError, sha256Hex } from "../../contracts/primitives";
import { transaction } from "../../infrastructure/database";
import type { MemoryToolBackend } from "../../capabilities/memory-tools";

export interface MemoryRecord {
  id: string;
  scopeId: string;
  kind: "semantic" | "episodic";
  status: "candidate" | "accepted" | "forgotten";
  content: string;
  revision: number;
  sourceTaskId: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export class MemoryStore implements MemoryToolBackend {
  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
  ) {}

  private async ensureScope(
    db: PoolClient,
    organizationId: string,
    agentId: string,
    accountId: string,
    lock = false,
  ): Promise<{ id: string; generation: number }> {
    const scopeId = randomUUID();
    await db.query(
      `INSERT INTO ${this.schema}.memory_scopes(id, organization_id, agent_id, account_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (organization_id, agent_id, account_id) DO NOTHING`,
      [scopeId, organizationId, agentId, accountId],
    );
    const res = await db.query<{ id: string; generation: string }>(
      `SELECT id, generation::text FROM ${this.schema}.memory_scopes
       WHERE organization_id = $1 AND agent_id = $2 AND account_id = $3
       ${lock ? "FOR UPDATE" : ""}`,
      [organizationId, agentId, accountId],
    );
    return { id: res.rows[0]!.id, generation: Number(res.rows[0]!.generation) };
  }

  async getScopeGeneration(
    db: PoolClient | Pool,
    organizationId: string,
    agentId: string,
    accountId: string,
  ): Promise<{ scopeId: string | null; generation: number }> {
    const res = await db.query<{ id: string; generation: string }>(
      `SELECT id, generation::text FROM ${this.schema}.memory_scopes
       WHERE organization_id = $1 AND agent_id = $2 AND account_id = $3`,
      [organizationId, agentId, accountId],
    );
    if (!res.rowCount) return { scopeId: null, generation: 0 };
    return { scopeId: res.rows[0]!.id, generation: Number(res.rows[0]!.generation) };
  }

  async propose(input: {
    organizationId: string;
    agentId: string;
    accountId: string;
    taskId?: string;
    kind: "semantic" | "episodic";
    content: string;
    ttlSeconds?: number;
    status?: "accepted" | "candidate";
  }): Promise<{ memoryId: string; status: string }> {
    const clean = input.content.trim();
    if (!clean || Buffer.byteLength(clean, "utf8") > 8192) {
      throw new PlatformError("INVALID_MEMORY_CONTENT", 400, "Memory content must be 1..8192 bytes");
    }
    const digest = sha256Hex(clean);
    const status = input.status ?? "accepted";
    const expiresAt = input.ttlSeconds ? new Date(Date.now() + input.ttlSeconds * 1000) : null;

    return transaction(this.pool, async (db) => {
      const scope = await this.ensureScope(db, input.organizationId, input.agentId, input.accountId, true);
      const existing = await db.query<{ id: string; status: string }>(
        `SELECT id, status FROM ${this.schema}.memories
         WHERE scope_id = $1 AND content_digest = $2 AND status <> 'forgotten'
         LIMIT 1`,
        [scope.id, digest],
      );
      if (existing.rowCount) {
        return { memoryId: existing.rows[0]!.id, status: existing.rows[0]!.status };
      }
      const memoryId = randomUUID();
      await db.query(
        `INSERT INTO ${this.schema}.memories(
           id, scope_id, kind, status, content, content_digest, revision, source_task_id, expires_at
         ) VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8)`,
        [memoryId, scope.id, input.kind, status, clean, digest, input.taskId ?? null, expiresAt],
      );
      await db.query(
        `INSERT INTO ${this.schema}.memory_revisions(memory_id, revision, content, content_digest, status)
         VALUES ($1, 1, $2, $3, $4)`,
        [memoryId, clean, digest, status],
      );
      await db.query(
        `UPDATE ${this.schema}.memory_scopes
         SET generation = generation + 1,
             next_expiry_at = CASE
               WHEN $2::timestamptz IS NULL THEN next_expiry_at
               WHEN next_expiry_at IS NULL OR $2::timestamptz < next_expiry_at THEN $2::timestamptz
               ELSE next_expiry_at
             END
         WHERE id = $1`,
        [scope.id, expiresAt],
      );
      return { memoryId, status };
    });
  }

  async recall(input: {
    organizationId: string;
    agentId: string;
    accountId: string;
    query?: string;
    limit?: number;
  }): Promise<Array<{ id: string; kind: string; content: string; createdAt: string }>> {
    const limit = Math.min(25, Math.max(1, input.limit ?? 10));
    const q = buildSearchTsQuery(input.query ?? "");
    const res = q
      ? await this.pool.query(
          `SELECT m.id, m.kind, m.content, m.created_at
           FROM ${this.schema}.memories m
           JOIN ${this.schema}.memory_scopes ms ON ms.id = m.scope_id
           WHERE ms.organization_id = $1 AND ms.agent_id = $2 AND ms.account_id = $3
             AND m.status = 'accepted'
             AND (m.expires_at IS NULL OR m.expires_at > now())
             AND to_tsvector('simple', m.content) @@ to_tsquery('simple', $4)
           ORDER BY ts_rank(to_tsvector('simple', m.content), to_tsquery('simple', $4)) DESC, m.created_at DESC
           LIMIT $5`,
          [input.organizationId, input.agentId, input.accountId, q, limit],
        )
      : await this.pool.query(
          `SELECT m.id, m.kind, m.content, m.created_at
           FROM ${this.schema}.memories m
           JOIN ${this.schema}.memory_scopes ms ON ms.id = m.scope_id
           WHERE ms.organization_id = $1 AND ms.agent_id = $2 AND ms.account_id = $3
             AND m.status = 'accepted'
             AND (m.expires_at IS NULL OR m.expires_at > now())
           ORDER BY m.created_at DESC
           LIMIT $4`,
          [input.organizationId, input.agentId, input.accountId, limit],
        );
    return res.rows.map((r) => ({
      id: String(r.id),
      kind: String(r.kind),
      content: String(r.content),
      createdAt: new Date(String(r.created_at)).toISOString(),
    }));
  }

  async list(input: { organizationId: string; agentId: string; accountId?: string; limit?: number }): Promise<MemoryRecord[]> {
    const limit = Math.min(100, Math.max(1, input.limit ?? 50));
    const params: unknown[] = [input.organizationId, input.agentId];
    let accountFilter = "";
    if (input.accountId) {
      params.push(input.accountId);
      accountFilter = `AND ms.account_id = $${params.length}`;
    }
    params.push(limit);
    const res = await this.pool.query(
      `SELECT m.* FROM ${this.schema}.memories m
       JOIN ${this.schema}.memory_scopes ms ON ms.id = m.scope_id
       WHERE ms.organization_id = $1 AND ms.agent_id = $2 ${accountFilter}
         AND m.status <> 'forgotten'
         AND (m.expires_at IS NULL OR m.expires_at > now())
       ORDER BY m.created_at DESC
       LIMIT $${params.length}`,
      params,
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      scopeId: String(r.scope_id),
      kind: r.kind as "semantic" | "episodic",
      status: r.status as MemoryRecord["status"],
      content: String(r.content),
      revision: Number(r.revision),
      sourceTaskId: r.source_task_id ? String(r.source_task_id) : null,
      expiresAt: r.expires_at ? new Date(String(r.expires_at)).toISOString() : null,
      createdAt: new Date(String(r.created_at)).toISOString(),
    }));
  }

  async forget(input: {
    organizationId: string;
    agentId: string;
    accountId?: string;
    memoryId: string;
  }): Promise<{ forgotten: boolean }> {
    return transaction(this.pool, async (db) => {
      const scopeRes = await db.query<{ scope_id: string; revision: number }>(
        `SELECT m.scope_id, m.revision
         FROM ${this.schema}.memories m
         JOIN ${this.schema}.memory_scopes ms ON ms.id = m.scope_id
         WHERE m.id = $1 AND ms.organization_id = $2 AND ms.agent_id = $3
           ${input.accountId ? "AND ms.account_id = $4" : ""}
         FOR UPDATE`,
        input.accountId ? [input.memoryId, input.organizationId, input.agentId, input.accountId] : [input.memoryId, input.organizationId, input.agentId],
      );
      if (!scopeRes.rowCount) return { forgotten: false };
      const { scope_id: scopeId, revision } = scopeRes.rows[0]!;
      const nextRev = Number(revision) + 1;
      await db.query(
        `UPDATE ${this.schema}.memories
         SET status = 'forgotten', content = '', content_digest = $2, revision = $3, updated_at = now()
         WHERE id = $1`,
        [input.memoryId, sha256Hex(""), nextRev],
      );
      await db.query(
        `INSERT INTO ${this.schema}.memory_revisions(memory_id, revision, content, content_digest, status, content_purged_at)
         VALUES ($1, $2, '', $3, 'forgotten', now())`,
        [input.memoryId, nextRev, sha256Hex("")],
      );
      await db.query(`UPDATE ${this.schema}.memory_scopes SET generation = generation + 1 WHERE id = $1`, [scopeId]);
      return { forgotten: true };
    });
  }
}
