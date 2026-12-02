import { z } from "zod";

const boolEnv = z
  .string()
  .optional()
  .transform((v) => v === "1" || v === "true" || v === "TRUE");

const runtimeConfigSchema = z.object({
  DATABASE_URL: z.string().min(1).default("postgres://postgres:postgres@localhost:5432/agent_runtime"),
  RUNTIME_DB_SCHEMA: z
    .string()
    .regex(/^[a-z_][a-z0-9_]{0,40}$/)
    .default("agents_runtime"),
  HOST: z.string().min(1).default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4010),
  RESTATE_INGRESS_URL: z.string().url().default("http://localhost:8080"),
  RESTATE_ADMIN_URL: z.string().url().default("http://localhost:9070"),
  RESTATE_WORKER_PORT: z.coerce.number().int().min(1).max(65535).default(9080),
  RESTATE_SERVICE_URL: z.string().url().default("http://localhost:9080"),
  RUNTIME_MASTER_KEY: z.string().min(8).default("dev-master-key-change-me-32bytes!!"),
  RUNTIME_BOOTSTRAP_API_KEY: z.string().optional(),
  AGENTS_CONNECTION_KEYS: z.string().optional(),
  AGENTS_CONNECTION_ACTIVE_KEY: z.string().optional(),
  ALLOW_PRIVATE_MODEL_ENDPOINTS: boolEnv,
  OPENAI_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  GOOGLE_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: z.string().url().default("https://api.openai.com/v1"),
  ANTHROPIC_BASE_URL: z.string().url().default("https://api.anthropic.com/v1"),
  GOOGLE_BASE_URL: z.string().url().default("https://generativelanguage.googleapis.com"),
  DEFAULT_MODEL_PROVIDER: z.enum(["openai", "anthropic", "google"]).default("openai"),
  DEFAULT_MODEL_ID: z.string().min(1).default("gpt-4o-mini"),
  SANDBOX_DRIVER: z.enum(["noop", "local-container", "wal-executor"]).default("local-container"),
  EXECUTOR_ENDPOINT: z.string().optional(),
});

export type RuntimeConfig = z.infer<typeof runtimeConfigSchema>;

export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  return runtimeConfigSchema.parse({
    ...env,
    DATABASE_URL: env.DATABASE_URL || env.AGENTS_DATABASE_URL,
  });
}
