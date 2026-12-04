import {
  TerminalRunError,
  type ModelGenerateOptions,
  type ModelProviderPort,
  type ModelRequest,
  type ModelResponse,
} from "../../contracts/index.js";
import {
  createProviderModelAdapter,
  type CreateProviderModelAdapterOptions,
} from "./providers.js";

export type ProviderRegistration =
  | ModelProviderPort
  | Omit<CreateProviderModelAdapterOptions, "provider"> & {
      provider?: CreateProviderModelAdapterOptions["provider"];
    };

export interface MultiProviderModelAdapterOptions {
  providers: Record<string, ProviderRegistration>;
  defaultProvider?: string;
}

function isModelProviderPort(value: ProviderRegistration): value is ModelProviderPort {
  return typeof (value as ModelProviderPort).generate === "function";
}

export class MultiProviderModelAdapter implements ModelProviderPort {
  readonly id = "multi-provider-router";
  private readonly adapters = new Map<string, ModelProviderPort>();
  private defaultProvider?: string;

  constructor(options: MultiProviderModelAdapterOptions) {
    this.defaultProvider = options.defaultProvider;
    for (const [id, reg] of Object.entries(options.providers)) {
      this.register(id, reg);
    }
    if (!this.defaultProvider && this.adapters.size === 1) {
      this.defaultProvider = this.adapters.keys().next().value;
    }
  }

  register(id: string, registration: ProviderRegistration): this {
    const adapter = isModelProviderPort(registration)
      ? registration
      : createProviderModelAdapter({
          ...registration,
          provider: registration.provider ?? id,
        });
    this.adapters.set(id, adapter);
    return this;
  }

  has(id: string): boolean {
    return this.adapters.has(id);
  }

  listProviders(): string[] {
    return [...this.adapters.keys()];
  }

  async generate(
    request: ModelRequest,
    options?: ModelGenerateOptions,
  ): Promise<ModelResponse> {
    let providerId = request.provider;
    let resolvedModel = request.model;

    // Support explicit "provider:model" shorthand without disturbing OpenRouter "org/model" slugs
    if (!providerId) {
      const colonIdx = request.model.indexOf(":");
      if (colonIdx > 0) {
        const prefix = request.model.slice(0, colonIdx);
        if (this.adapters.has(prefix)) {
          providerId = prefix;
          resolvedModel = request.model.slice(colonIdx + 1);
        }
      }
    }

    providerId = providerId ?? this.defaultProvider;
    if (!providerId) {
      throw new TerminalRunError(
        `No provider specified for model "${request.model}" and no defaultProvider configured`,
      );
    }

    const adapter = this.adapters.get(providerId);
    if (!adapter) {
      throw new TerminalRunError(
        `Model provider "${providerId}" is not registered (available: ${this.listProviders().join(", ")})`,
        { provider: providerId, available: this.listProviders() },
      );
    }

    return adapter.generate(
      {
        ...request,
        provider: providerId,
        model: resolvedModel,
      },
      options,
    );
  }
}

export function createMultiProviderModelAdapter(
  options: MultiProviderModelAdapterOptions,
): MultiProviderModelAdapter {
  return new MultiProviderModelAdapter(options);
}
