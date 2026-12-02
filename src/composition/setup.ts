import { loadRuntimeConfig } from "../infrastructure/config";
import { createDatabasePool } from "../infrastructure/database";
import { setupRuntimeSchema } from "../infrastructure/migrate";

export async function main(): Promise<void> {
  const config = loadRuntimeConfig();
  const pool = createDatabasePool(config.DATABASE_URL, "setup");
  try {
    const res = await setupRuntimeSchema(pool, {
      schemaName: config.RUNTIME_DB_SCHEMA,
      bootstrapApiKey: config.RUNTIME_BOOTSTRAP_API_KEY,
    });
    console.log(JSON.stringify({ ok: true, schema: res.schema }));
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Failed to initialize runtime schema:", err);
    process.exit(1);
  });
}
