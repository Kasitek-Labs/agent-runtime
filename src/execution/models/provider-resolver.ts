import type { Pool } from "pg";
import { PlatformError } from "../../contracts/primitives";
import type { AgentConfiguration } from "../../contracts/execution";
import type { ModelProtocol, ProviderAuth, ResolvedModelRoute } from "../../contracts/model-providers";
import type { RuntimeConfig } from "../../infrastructure/config";
import type { ConnectionVault, SecretEnvelope } from "../../infrastructure/vault";

export interface ResolvedModelTarget {
  route: ResolvedModelRoute;
  secret: string;
}

const PROVIDER_DEFAULTS: Record<string, { protocol: ModelProtocol; endpoint: string; auth: ProviderAuth }> = {
  openai: {
    protocol: "openai_chat_completions",
    endpoint: "https://api.openai.com/v1/chat/completions",
    auth: { kind: "bearer" },
  },
  anthropic: {
    protocol: "anthropic_messages",
    endpoint: "https://api.anthropic.com/v1/messages",
    auth: { kind: "header", headerName: "x-api-key" },
  },
  google: {
    protocol: "google_generate_content",
    endpoint: "https://generativelanguage.googleapis.com/v1beta",
    auth: { kind: "header", headerName: "x-goog-api-key" },
  },
};

export function normalizeEndpointForProtocol(baseOrFull: string, protocol: ModelProtocol): string {
  const clean = baseOrFull.replace(/\/+$/, "");
  if (protocol === "openai_chat_completions") {
    return clean.endsWith("/chat/completions") ? clean : `${clean}/chat/completions`;
  }
  if (protocol === "openai_responses") {
    return clean.endsWith("/responses") ? clean : `${clean}/responses`;
  }
  if (protocol === "anthropic_messages") {
    return clean.endsWith("/messages") ? clean : `${clean}/messages`;
  }
  return clean;
}

export class ModelProviderResolver {
  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
    private readonly vault: ConnectionVault,
    private readonly config: RuntimeConfig,
  ) {}

  async resolveForAgent(
    organizationId: string,
    configuration: AgentConfiguration,
  ): Promise<ResolvedModelTarget> {
    const sel = configuration.model.selection;

    if (sel.kind === "connection_model") {
      return this.resolveByConnection(organizationId, sel.connectionId, sel.modelId, configuration);
    }

    if (sel.kind === "organization_default") {
      const def = await this.pool.query<{ connection_id: string; model_id: string }>(
        `SELECT connection_id, model_id FROM ${this.schema}.model_provider_defaults WHERE organization_id = $1`,
        [organizationId],
      );
      if (def.rowCount) {
        return this.resolveByConnection(organizationId, def.rows[0]!.connection_id, def.rows[0]!.model_id, configuration);
      }

      // Check active connection in org if no explicit default row yet
      const activeConn = await this.pool.query<{ id: string; definition: Record<string, unknown> }>(
        `SELECT id, definition FROM ${this.schema}.model_provider_connections
         WHERE organization_id = $1 AND state = 'active'
         ORDER BY created_at DESC LIMIT 1`,
        [organizationId],
      );
      if (activeConn.rowCount) {
        const models = Array.isArray(activeConn.rows[0]!.definition?.models)
          ? (activeConn.rows[0]!.definition.models as Array<{ id?: string }>)
          : [];
        const modelId = models[0]?.id ?? this.config.DEFAULT_MODEL_ID;
        return this.resolveByConnection(organizationId, activeConn.rows[0]!.id, modelId, configuration);
      }

      // Day-1 happy-path fallback: environment API keys
      return this.resolveFromEnv(this.config.DEFAULT_MODEL_PROVIDER, this.config.DEFAULT_MODEL_ID, configuration);
    }

    // sel.kind === "inline_provider"
    return this.resolveFromEnv(
      sel.providerId,
      sel.modelId,
      configuration,
      sel.protocol,
      sel.endpoint,
    );
  }

  private async resolveByConnection(
    organizationId: string,
    connectionId: string,
    modelId: string,
    configuration: AgentConfiguration,
  ): Promise<ResolvedModelTarget> {
    const res = await this.pool.query<{
      id: string;
      provider_id: string;
      endpoint: string;
      protocol: ModelProtocol;
      credential_revision: number;
      definition: Record<string, unknown>;
      envelope: SecretEnvelope | null;
    }>(
      `SELECT mpc.id, mpc.provider_id, mpc.endpoint, mpc.protocol, mpc.credential_revision, mpc.definition,
              cred.envelope
       FROM ${this.schema}.model_provider_connections mpc
       LEFT JOIN ${this.schema}.model_provider_credentials cred
         ON cred.organization_id = mpc.organization_id
        AND cred.connection_id = mpc.id
        AND cred.revision = mpc.credential_revision
        AND cred.state = 'active'
       WHERE mpc.organization_id = $1 AND mpc.id = $2 AND mpc.state = 'active'`,
      [organizationId, connectionId],
    );
    if (!res.rowCount) {
      throw new PlatformError("MODEL_CONNECTION_NOT_FOUND", 404, "Model provider connection is missing or inactive");
    }
    const row = res.rows[0]!;
    let secret = "";
    if (row.envelope) {
      secret = this.vault.open(organizationId, row.id, row.credential_revision, row.envelope);
    } else if (typeof row.definition?.envFallbackKey === "string") {
      secret = process.env[row.definition.envFallbackKey] ?? "";
    }
    if (!secret) {
      throw new PlatformError("MODEL_CREDENTIAL_MISSING", 503, "No active credential found for model provider connection");
    }
    const auth = (row.definition?.auth as ProviderAuth | undefined)
      ?? PROVIDER_DEFAULTS[row.provider_id]?.auth
      ?? { kind: "bearer" };

    return {
      secret,
      route: {
        connectionId: row.id,
        providerId: row.provider_id,
        protocol: row.protocol,
        endpoint: normalizeEndpointForProtocol(row.endpoint, row.protocol),
        modelId,
        auth,
        credentialRevision: row.credential_revision,
        role: "primary",
        generation: configuration.model.selection.kind !== "organization_default"
          ? (configuration.model.selection.generation ?? {})
          : {},
        maxInputBytes: configuration.model.maxInputBytes,
        maxOutputTokens: configuration.model.maxOutputTokens,
        maxCallDurationMs: configuration.model.maxDurationSeconds * 1000,
        maxResponseBytes: 4 * 1024 * 1024,
      },
    };
  }

  private resolveFromEnv(
    providerId: string,
    modelId: string,
    configuration: AgentConfiguration,
    overrideProtocol?: ModelProtocol,
    overrideEndpoint?: string,
  ): ResolvedModelTarget {
    const key = providerId.toLowerCase();
    let secret = "";
    let baseEndpoint = overrideEndpoint;
    if (key === "anthropic") {
      secret = this.config.ANTHROPIC_API_KEY ?? "";
      baseEndpoint = baseEndpoint ?? this.config.ANTHROPIC_BASE_URL;
    } else if (key === "google") {
      secret = this.config.GOOGLE_API_KEY ?? "";
      baseEndpoint = baseEndpoint ?? this.config.GOOGLE_BASE_URL;
    } else {
      secret = this.config.OPENAI_API_KEY ?? "";
      baseEndpoint = baseEndpoint ?? this.config.OPENAI_BASE_URL;
    }

    if (!secret) {
      throw new PlatformError(
        "MODEL_PROVIDER_NOT_CONFIGURED",
        503,
        `No model provider connection configured for workspace and no env key present for '${providerId}'`,
      );
    }

    const defaults = PROVIDER_DEFAULTS[key] ?? PROVIDER_DEFAULTS.openai!;
    const protocol = overrideProtocol ?? defaults.protocol;
    const endpoint = normalizeEndpointForProtocol(baseEndpoint ?? defaults.endpoint, protocol);

    return {
      secret,
      route: {
        connectionId: null,
        providerId,
        protocol,
        endpoint,
        modelId,
        auth: defaults.auth,
        credentialRevision: 1,
        role: "primary",
        generation: configuration.model.selection.kind === "inline_provider"
          ? (configuration.model.selection.generation ?? {})
          : {},
        maxInputBytes: configuration.model.maxInputBytes,
        maxOutputTokens: configuration.model.maxOutputTokens,
        maxCallDurationMs: configuration.model.maxDurationSeconds * 1000,
        maxResponseBytes: 4 * 1024 * 1024,
      },
    };
  }
}
