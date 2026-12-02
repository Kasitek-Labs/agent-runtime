import { Pool, type PoolClient, type PoolConfig } from "pg";
import { PlatformError } from "../contracts/primitives";

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,40}$/;

export function validateSchemaName(name: string): string {
  if (!SCHEMA_RE.test(name)) {
    throw new PlatformError("INVALID_SCHEMA_NAME", 500, `Invalid database schema identifier: ${name}`);
  }
  return name;
}

export function qualify(schema: string, table: string): string {
  const safeSchema = validateSchemaName(schema);
  if (!SCHEMA_RE.test(table)) {
    throw new PlatformError("INVALID_TABLE_NAME", 500, `Invalid table identifier: ${table}`);
  }
  return `${safeSchema}.${table}`;
}

export function createDatabasePool(connectionString: string, role = "runtime", overrides: PoolConfig = {}): Pool {
  return new Pool({
    connectionString,
    max: role === "worker" ? 16 : 12,
    application_name: `kasitek-agent-runtime-${role}`,
    connectionTimeoutMillis: 5000,
    statement_timeout: 20000,
    query_timeout: 25000,
    idleTimeoutMillis: 30000,
    ...overrides,
  });
}

export async function transaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await work(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await db.query("ROLLBACK");
    } catch {
      // Ignore rollback errors if connection already dropped
    }
    throw error;
  } finally {
    db.release();
  }
}
