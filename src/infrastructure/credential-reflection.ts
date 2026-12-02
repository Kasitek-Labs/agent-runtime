export function credentialReflectionVariants(secret: string): string[] {
  if (!secret || secret.length < 6) return [];
  const variants = new Set<string>([secret]);
  try {
    variants.add(encodeURIComponent(secret));
  } catch {
    // ignore
  }
  variants.add(Buffer.from(secret, "utf8").toString("base64"));
  variants.add(Buffer.from(secret, "utf8").toString("base64url"));
  const bearer = /^Bearer\s+(.+)$/i.exec(secret)?.[1];
  if (bearer && bearer.length >= 6) {
    for (const v of credentialReflectionVariants(bearer)) variants.add(v);
  }
  return [...variants].filter((v) => v.length >= 6);
}

export function containsCredentialReflection(text: string, secrets: readonly string[]): boolean {
  for (const secret of secrets) {
    const variants = credentialReflectionVariants(secret);
    if (variants.some((v) => text.includes(v))) return true;
  }
  return false;
}

/**
 * Sliding-window stream filter (Upgrade 3):
 * Allows real-time token delta emission while retaining only a small lookbehind tail
 * (maxTargetLength - 1 characters) so split secrets/credentials cannot cross chunk boundaries.
 */
export class StreamingCredentialFilter {
  private readonly blockedPatterns: string[];
  private readonly maxPatternLen: number;
  private buffer = "";
  private tripped = false;

  constructor(secrets: readonly string[], extraBlockedStrings: readonly string[] = []) {
    const patterns = new Set<string>();
    for (const secret of secrets) {
      for (const variant of credentialReflectionVariants(secret)) {
        patterns.add(variant);
      }
    }
    for (const extra of extraBlockedStrings) {
      if (extra && extra.length >= 4) patterns.add(extra);
    }
    this.blockedPatterns = [...patterns];
    this.maxPatternLen = this.blockedPatterns.reduce((max, s) => Math.max(max, s.length), 0);
  }

  get isTripped(): boolean {
    return this.tripped;
  }

  /** Push a delta chunk; returns safe prefix text that cannot contain any start of a blocked pattern. */
  push(chunk: string): { safeText: string; leaked: boolean } {
    if (this.tripped) return { safeText: "", leaked: true };
    if (!chunk) return { safeText: "", leaked: false };
    this.buffer += chunk;

    for (const pattern of this.blockedPatterns) {
      if (this.buffer.includes(pattern)) {
        this.tripped = true;
        this.buffer = "";
        return { safeText: "", leaked: true };
      }
    }

    if (this.maxPatternLen <= 1) {
      const out = this.buffer;
      this.buffer = "";
      return { safeText: out, leaked: false };
    }

    const hold = this.maxPatternLen - 1;
    if (this.buffer.length <= hold) {
      return { safeText: "", leaked: false };
    }
    const safeLen = this.buffer.length - hold;
    const safeText = this.buffer.slice(0, safeLen);
    this.buffer = this.buffer.slice(safeLen);
    return { safeText, leaked: false };
  }

  flush(): { safeText: string; leaked: boolean } {
    if (this.tripped) {
      this.buffer = "";
      return { safeText: "", leaked: true };
    }
    const remaining = this.buffer;
    this.buffer = "";
    for (const pattern of this.blockedPatterns) {
      if (remaining.includes(pattern)) {
        this.tripped = true;
        return { safeText: "", leaked: true };
      }
    }
    return { safeText: remaining, leaked: false };
  }
}
