import type { JsonValue, RedactionConfig } from "../contracts/index.js";

export const DEFAULT_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
];

export interface DeltaScrubber {
  push(chunk: string): void;
  flush(): void;
}

export interface SecretRedactor {
  readonly enabled: boolean;
  redactString(input: string): string;
  redactJson(value: JsonValue): JsonValue;
  createDeltaScrubber(emit: (cleanChunk: string) => void): DeltaScrubber;
}

function toGlobalRegex(pattern: RegExp): RegExp {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  return new RegExp(pattern.source, flags);
}

export function createSecretRedactor(config?: RedactionConfig): SecretRedactor {
  const secrets = (config?.secrets ?? []).filter((s) => s.length > 0);
  const patterns = (config?.patterns ?? []).map(toGlobalRegex);
  const replacement = config?.replacement ?? "[REDACTED]";
  const enabled = Boolean(config) && (secrets.length > 0 || patterns.length > 0);

  if (!enabled) {
    return {
      enabled: false,
      redactString: (input) => input,
      redactJson: (value) => value,
      createDeltaScrubber: (emit) => ({
        push: (chunk) => {
          if (chunk.length > 0) emit(chunk);
        },
        flush: () => {},
      }),
    };
  }

  const maxSecretLen = secrets.reduce((max, s) => Math.max(max, s.length), 0);
  const holdbackSize = Math.max(maxSecretLen, patterns.length > 0 ? 96 : 0);

  const redactString = (input: string): string => {
    let out = input;
    for (const secret of secrets) {
      if (out.includes(secret)) {
        out = out.split(secret).join(replacement);
      }
    }
    for (const pat of patterns) {
      pat.lastIndex = 0;
      out = out.replace(pat, replacement);
    }
    return out;
  };

  const redactJson = (value: JsonValue): JsonValue => {
    if (typeof value === "string") {
      return redactString(value);
    }
    if (Array.isArray(value)) {
      return value.map((item) => redactJson(item));
    }
    if (value !== null && typeof value === "object") {
      const out: Record<string, JsonValue> = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = redactJson(v);
      }
      return out;
    }
    return value;
  };

  const createDeltaScrubber = (emit: (cleanChunk: string) => void): DeltaScrubber => {
    let buffer = "";
    return {
      push(chunk: string) {
        if (!chunk) return;
        buffer += chunk;
        if (buffer.length > holdbackSize) {
          let cut = buffer.length - holdbackSize;
          if (patterns.length > 0) {
            while (cut > 0 && /[A-Za-z0-9_.-]/.test(buffer[cut - 1]!) && buffer.length - cut < 512) {
              cut -= 1;
            }
          }
          if (cut > 0) {
            const head = redactString(buffer.slice(0, cut));
            buffer = buffer.slice(cut);
            if (head.length > 0) {
              emit(head);
            }
          }
        }
      },
      flush() {
        if (buffer.length > 0) {
          const final = redactString(buffer);
          buffer = "";
          if (final.length > 0) {
            emit(final);
          }
        }
      },
    };
  };

  return {
    enabled: true,
    redactString,
    redactJson,
    createDeltaScrubber,
  };
}
