import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";
import { validateSchemaName } from "./database";

export const DEFAULT_WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
export const DEFAULT_ACCOUNT_ID = "00000000-0000-4000-8000-000000000002";
export const DEFAULT_API_KEY_ID = "00000000-0000-4000-8000-000000000003";

export interface MigrationOptions {
  schemaName?: string;
  schemaDir?: string;
  bootstrapApiKey?: string;
}

export async function setupRuntimeSchema(pool: Pool, options: MigrationOptions = {}): Promise<{ schema: string }> {
  const schema = validateSchemaName(options.schemaName ?? process.env.RUNTIME_DB_SCHEMA ?? "agents_runtime");
  const schemaDir = options.schemaDir ?? join(__dirname, "../../schema");
  const rawSql = await readFile(join(schemaDir, "001_runtime_core.sql"), "utf8");
  const sql = rawSql.replace(/\{\{SCHEMA\}\}/g, schema);
  const checksum = createHash("sha256").update(sql).digest("hex");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(20261202, 1)");
    const existing = await client.query(
      `SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1`,
      [schema],
    );
    if (!existing.rowCount) {
      await client.query(sql);
      await client.query(
        `INSERT INTO ${schema}.schema_version(version, checksum) VALUES ('001_runtime_core', $1)`,
        [checksum],
      );
    } else {
      const sv = await client.query<{ version: string; checksum: string }>(
        `SELECT version, checksum FROM ${schema}.schema_version WHERE version = '001_runtime_core'`,
      );
      if (sv.rowCount !== 1) {
        throw new Error(`Unsupported schema state in '${schema}'`);
      }
      if (sv.rows[0]!.checksum !== checksum) {
        // Re-apply idempotent notify triggers & functions if safe; fail on incompatible core drift
        throw new Error(`Schema checksum mismatch for ${schema}.001_runtime_core`);
      }
    }

    // Seed default workspace + owner account
    await client.query(
      `INSERT INTO ${schema}.organizations(id, slug, name)
       VALUES ($1, 'default', 'Default Workspace')
       ON CONFLICT (id) DO NOTHING`,
      [DEFAULT_WORKSPACE_ID],
    );
    await client.query(
      `INSERT INTO ${schema}.accounts(id, email, display_name)
       VALUES ($1, 'admin@localhost', 'Workspace Admin')
       ON CONFLICT (id) DO NOTHING`,
      [DEFAULT_ACCOUNT_ID],
    );
    await client.query(
      `INSERT INTO ${schema}.memberships(organization_id, account_id, role)
       VALUES ($1, $2, 'owner')
       ON CONFLICT (organization_id, account_id) DO NOTHING`,
      [DEFAULT_WORKSPACE_ID, DEFAULT_ACCOUNT_ID],
    );

    const bootstrapKey = (options.bootstrapApiKey ?? process.env.RUNTIME_BOOTSTRAP_API_KEY)?.trim();
    if (bootstrapKey) {
      const hash = createHash("sha256").update(bootstrapKey).digest("hex");
      const prefix = bootstrapKey.slice(0, Math.min(12, bootstrapKey.length));
      await client.query(
        `INSERT INTO ${schema}.api_keys(id, organization_id, account_id, name, key_prefix, secret_hash)
         VALUES ($1, $2, $3, 'Bootstrap API Key', $4, $5)
         ON CONFLICT (id) DO UPDATE SET secret_hash = EXCLUDED.secret_hash, key_prefix = EXCLUDED.key_prefix, revoked_at = NULL`,
        [DEFAULT_API_KEY_ID, DEFAULT_WORKSPACE_ID, DEFAULT_ACCOUNT_ID, prefix, hash],
      );
    }

    await client.query("COMMIT");
    return { schema };
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore
    }
    throw error;
  } finally {
    client.release();
  }
}
