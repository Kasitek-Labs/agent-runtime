import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildSearchTsQuery, PlatformError, sha256Hex } from "../../contracts/primitives";
import { transaction } from "../../infrastructure/database";

export function chunkText(content: string, maxChars = 1200, overlap = 120): Array<{ sectionTitle: string | null; text: string }> {
  const lines = content.split("\n");
  const sections: Array<{ title: string | null; body: string[] }> = [];
  let current: { title: string | null; body: string[] } = { title: null, body: [] };
  for (const line of lines) {
    const heading = line.match(/^#{1,3}\s+(.+)$/);
    if (heading) {
      if (current.body.length) sections.push(current);
      current = { title: heading[1]!.trim(), body: [] };
    } else {
      current.body.push(line);
    }
  }
  if (current.body.length || sections.length === 0) sections.push(current);

  const chunks: Array<{ sectionTitle: string | null; text: string }> = [];
  for (const sec of sections) {
    const joined = sec.body.join("\n").trim();
    if (!joined) continue;
    if (joined.length <= maxChars) {
      chunks.push({ sectionTitle: sec.title, text: joined });
      continue;
    }
    let idx = 0;
    while (idx < joined.length) {
      const slice = joined.slice(idx, idx + maxChars).trim();
      if (slice) chunks.push({ sectionTitle: sec.title, text: slice });
      if (idx + maxChars >= joined.length) break;
      idx += Math.max(1, maxChars - overlap);
    }
  }
  return chunks.length ? chunks : [{ sectionTitle: null, text: content.trim() }];
}

export class KnowledgeStore {
  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
  ) {}

  async createSource(input: {
    organizationId: string;
    createdBy: string;
    name: string;
    kind?: string;
    content: string;
    metadata?: Record<string, unknown>;
  }) {
    const clean = input.content.trim();
    if (!clean) throw new PlatformError("EMPTY_SOURCE_CONTENT", 400, "Knowledge source content cannot be empty");
    const sourceId = randomUUID();
    const revisionId = randomUUID();
    const contentDigest = sha256Hex(clean);
    const chunks = chunkText(clean);

    await transaction(this.pool, async (db) => {
      await db.query(
        `INSERT INTO ${this.schema}.sources(id, organization_id, name, kind, state, metadata, created_by)
         VALUES ($1,$2,$3,$4,'active',$5::jsonb,$6)`,
        [sourceId, input.organizationId, input.name.trim(), input.kind ?? "document", JSON.stringify(input.metadata ?? {}), input.createdBy],
      );
      await db.query(
        `INSERT INTO ${this.schema}.source_revisions(id, organization_id, source_id, revision, content_digest, state)
         VALUES ($1,$2,$3,1,$4,'ready')`,
        [revisionId, input.organizationId, sourceId, contentDigest],
      );
      for (const [ordinal, chunk] of chunks.entries()) {
        await db.query(
          `INSERT INTO ${this.schema}.source_chunks(
             id, organization_id, source_id, source_revision_id, ordinal, section_title, content, content_digest
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [randomUUID(), input.organizationId, sourceId, revisionId, ordinal, chunk.sectionTitle, chunk.text, sha256Hex(chunk.text)],
        );
      }
    });

    return { sourceId, revisionId, chunkCount: chunks.length, contentDigest };
  }

  async search(input: { organizationId: string; query: string; sourceRevisionIds?: string[]; limit?: number }) {
    const limit = Math.min(25, Math.max(1, input.limit ?? 8));
    const tsQuery = buildSearchTsQuery(input.query);
    if (!tsQuery) return [];
    const hasFilter = Boolean(input.sourceRevisionIds?.length);
    const res = await this.pool.query(
      `SELECT id, source_id, source_revision_id, ordinal, section_title, content,
              ts_rank(to_tsvector('simple', content), to_tsquery('simple', $2)) AS rank
       FROM ${this.schema}.source_chunks
       WHERE organization_id = $1
         ${hasFilter ? "AND source_revision_id = ANY($3::uuid[])" : ""}
         AND to_tsvector('simple', content) @@ to_tsquery('simple', $2)
       ORDER BY rank DESC, ordinal ASC
       LIMIT $${hasFilter ? 4 : 3}`,
      hasFilter
        ? [input.organizationId, tsQuery, input.sourceRevisionIds, limit]
        : [input.organizationId, tsQuery, limit],
    );
    return res.rows.map((r) => ({
      chunkId: String(r.id),
      sourceId: String(r.source_id),
      sourceRevisionId: String(r.source_revision_id),
      ordinal: Number(r.ordinal),
      sectionTitle: r.section_title ? String(r.section_title) : null,
      content: String(r.content),
      rank: Number(r.rank),
    }));
  }

  async listSources(organizationId: string) {
    const res = await this.pool.query(
      `SELECT s.id, s.name, s.kind, s.state, s.created_at,
              sr.id AS latest_revision_id, sr.revision AS latest_revision
       FROM ${this.schema}.sources s
       LEFT JOIN LATERAL (
         SELECT id, revision FROM ${this.schema}.source_revisions
         WHERE source_id = s.id ORDER BY revision DESC LIMIT 1
       ) sr ON true
       WHERE s.organization_id = $1 AND s.state <> 'deleted'
       ORDER BY s.created_at DESC`,
      [organizationId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      kind: String(r.kind),
      state: String(r.state),
      latestRevisionId: r.latest_revision_id ? String(r.latest_revision_id) : null,
      latestRevision: r.latest_revision ? Number(r.latest_revision) : null,
      createdAt: new Date(String(r.created_at)).toISOString(),
    }));
  }
}
