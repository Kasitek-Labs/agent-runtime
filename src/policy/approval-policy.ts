import type {
  ApprovalAction,
  ApprovalEvaluation,
  ApprovalPolicy,
  ToolApprovalRequest,
  ApprovalRule,
  ApprovalScope,
  JsonObject,
  RunIdentity,
  ToolDefinition,
  ToolRisk,
  ToolSource,
} from "../contracts/index.js";

const SOURCE_ORDER: readonly ToolSource[] = [
  "mcp",
  "http",
  "builtin",
  "custom",
  "delegation",
  "handoff",
];

const READ_PATTERN = /(?:^|_)(?:list|get|search|read|find|count|browse|inspect|show)(?:_|$)/i;
const WRITE_PATTERN =
  /(?:^|_)(?:create|add|save|update|edit|move|rename|set|schedule|complete|reopen|append|promote|restore|send|post|put|patch)(?:_|$)/i;
const DESTRUCTIVE_PATTERN =
  /(?:^|_)(?:delete|remove|trash|archive|purge|cancel|stop|revoke|drop)(?:_|$)/i;
const FINANCIAL_PATTERN = /(?:^|_)(?:payment|refund|transfer|charge|invoice|billing|price)(?:_|$)/i;
const ADMIN_PATTERN = /(?:^|_)(?:admin|permission|role|tenant|secret|credential|key)(?:_|$)/i;
const IRREVERSIBLE_PATTERN =
  /(?:^|_)(?:permanently|forever|purge|empty_trash|hard_delete|wipe|unrecoverable)(?:_|$)/i;

/**
 * Irreversible tools need a human decision even when the policy mode would
 * otherwise auto-allow everything. Sticky approvals cannot satisfy this:
 * each permanent delete or purge gets its own one-off confirmation.
 */
export function isIrreversibleTool(tool: ToolDefinition): boolean {
  return IRREVERSIBLE_PATTERN.test(tool.name);
}

/**
 * Built-in hard-deny rules. These match before any user policy rule and cannot
 * be overridden by an approval or by full-access mode.
 */
const HARD_DENY_RULES: readonly ApprovalRule[] = [
  {
    id: "hard-deny-secrets",
    match: { tool: "*secret*" },
    action: "deny",
    reason: "Secret material cannot be read or modified by a tool call.",
  },
  {
    id: "hard-deny-credentials",
    match: { tool: "*credential*" },
    action: "deny",
    reason: "Credential material cannot be read or modified by a tool call.",
  },
  {
    id: "hard-deny-api-keys",
    match: { tool: "*api_key*" },
    action: "deny",
    reason: "API keys cannot be read or modified by a tool call.",
  },
  {
    id: "hard-deny-private-keys",
    match: { tool: "*private_key*" },
    action: "deny",
    reason: "Private keys cannot be read or modified by a tool call.",
  },
  {
    id: "hard-deny-drop-database",
    match: { tool: "*drop_database*" },
    action: "deny",
    reason: "Database drops are hard-denied by the host.",
  },
  {
    id: "hard-deny-drop-table",
    match: { tool: "*drop_table*" },
    action: "deny",
    reason: "Table drops are hard-denied by the host.",
  },
  {
    id: "hard-deny-delete-tenant",
    match: { tool: "*delete_tenant*" },
    action: "deny",
    reason: "Tenant deletion is hard-denied by the host.",
  },
  {
    id: "hard-deny-purge-system",
    match: { tool: ["*purge_system*", "*wipe_system*", "*factory_reset*"] },
    action: "deny",
    reason: "System purge operations are hard-denied by the host.",
  },
  {
    id: "hard-deny-admin-mutation",
    match: { tool: "*admin*", risk: ["write", "destructive"] },
    action: "deny",
    reason: "Admin mutations are hard-denied by the host.",
  },
  {
    id: "hard-deny-tenant-mutation",
    match: { tool: "*tenant*", risk: ["write", "destructive", "admin"] },
    action: "deny",
    reason: "Tenant mutations are hard-denied by the host.",
  },
  {
    id: "hard-deny-permission-mutation",
    match: { tool: "*permission*", risk: ["write", "destructive", "admin"] },
    action: "deny",
    reason: "Permission mutations are hard-denied by the host.",
  },
  {
    id: "hard-deny-role-mutation",
    match: { tool: "*role*", risk: ["write", "destructive", "admin"] },
    action: "deny",
    reason: "Role mutations are hard-denied by the host.",
  },
];

export function matchesGlob(value: string, pattern: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return value === pattern;
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`).test(value);
}

function asArray<T>(value: T | readonly T[] | undefined): readonly T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value as T];
}

export function resolveToolSource(tool: ToolDefinition): ToolSource {
  return tool.source ?? "custom";
}

export function inferToolRisk(tool: ToolDefinition): ToolRisk {
  if (tool.risk) return tool.risk;

  const annotations = tool.annotations;
  if (annotations?.destructiveHint) return "destructive";
  if (annotations?.readOnlyHint) return "read";
  if (annotations?.openWorldHint) return "external";

  const name = tool.name;
  if (ADMIN_PATTERN.test(name)) return "admin";
  if (FINANCIAL_PATTERN.test(name)) return "financial";
  if (DESTRUCTIVE_PATTERN.test(name)) return "destructive";
  if (WRITE_PATTERN.test(name)) return "write";
  if (READ_PATTERN.test(name)) return "read";

  // Unknown tools fail safe: they require review rather than auto-allowing.
  return "write";
}

function matchesAnyGlob(value: string, pattern: string | readonly string[] | undefined): boolean {
  const patterns = asArray(pattern);
  return patterns.length === 0 || patterns.some((item) => matchesGlob(value, item));
}

function matchesSource(rule: ApprovalRule, source: ToolSource): boolean {
  const sources = asArray(rule.match.source);
  return sources.length === 0 || sources.includes(source);
}

function matchesRisk(rule: ApprovalRule, risk: ToolRisk): boolean {
  const risks = asArray(rule.match.risk);
  return risks.length === 0 || risks.includes(risk);
}

function ruleMatches(
  rule: ApprovalRule,
  context: {
    tool: ToolDefinition;
    source: ToolSource;
    risk: ToolRisk;
  },
): boolean {
  if (!matchesSource(rule, context.source)) return false;
  if (!matchesRisk(rule, context.risk)) return false;
  if (!matchesAnyGlob(context.tool.name, rule.match.tool)) return false;
  if (!matchesAnyGlob(context.tool.connectionId ?? "", rule.match.connection)) return false;
  if (!matchesAnyGlob(context.tool.target ?? "", rule.match.target)) return false;
  return true;
}

function defaultAction(mode: ApprovalPolicy["mode"], risk: ToolRisk): ApprovalAction {
  switch (mode) {
    case "full":
      return "allow";
    case "ask":
      return risk === "read" ? "allow" : "ask";
    case "auto":
      return risk === "read" ? "allow" : "ask";
    case "custom":
      return "ask";
  }
}

function fallbackRequiresApproval(
  tool: ToolDefinition,
  args: JsonObject,
  identity: RunIdentity,
): boolean {
  if (tool.requiresApproval === undefined) return false;
  if (typeof tool.requiresApproval === "boolean") return tool.requiresApproval;
  try {
    return tool.requiresApproval(args, identity);
  } catch {
    // An approval predicate that cannot inspect the call must fail closed.
    return true;
  }
}

export function evaluateApproval(params: {
  tool: ToolDefinition;
  args: JsonObject;
  identity: RunIdentity;
  policy?: ApprovalPolicy;
}): ApprovalEvaluation {
  const source = resolveToolSource(params.tool);
  const risk = inferToolRisk(params.tool);
  const policy = params.policy;

  const hardDeny = HARD_DENY_RULES.find((rule) =>
    ruleMatches(rule, { tool: params.tool, source, risk }),
  );
  if (hardDeny) {
    return {
      action: "deny",
      risk,
      reason: hardDeny.reason ?? `Tool denied by hard-deny rule "${hardDeny.id}".`,
      matchedRuleId: hardDeny.id,
      autoReview: false,
      hardDenied: true,
    };
  }

  if (!policy) {
    const irreversible = isIrreversibleTool(params.tool);
    if (irreversible) {
      return {
        action: "ask",
        risk,
        reason:
          "This tool performs an irreversible operation. It always requires a one-off human confirmation.",
        autoReview: false,
        irreversible: true,
      };
    }
    const required = fallbackRequiresApproval(params.tool, params.args, params.identity);
    return {
      action: required ? "ask" : "allow",
      risk,
      reason: required ? "Tool requires approval." : "No approval policy configured.",
      autoReview: false,
    };
  }

  const matched = (policy.rules ?? []).filter((rule) =>
    ruleMatches(rule, { tool: params.tool, source, risk }),
  );
  const irreversible = isIrreversibleTool(params.tool);
  const deny = matched.find((rule) => rule.action === "deny");
  if (deny) {
    return {
      action: "deny",
      risk,
      reason: deny.reason ?? `Tool denied by policy rule "${deny.id}".`,
      matchedRuleId: deny.id,
      autoReview: false,
    };
  }
  const ask = matched.find((rule) => rule.action === "ask");
  if (ask) {
    return {
      action: "ask",
      risk,
      reason: ask.reason ?? `Tool requires approval by policy rule "${ask.id}".`,
      matchedRuleId: ask.id,
      autoReview: false,
      ...(irreversible ? { irreversible: true } : {}),
    };
  }
  if (irreversible) {
    return {
      action: "ask",
      risk,
      reason:
        "This tool performs an irreversible operation. It always requires a one-off human confirmation, even in full-access mode.",
      autoReview: false,
      irreversible: true,
    };
  }
  const allow = matched.find((rule) => rule.action === "allow");
  if (allow) {
    return {
      action: "allow",
      risk,
      reason: allow.reason ?? `Tool allowed by policy rule "${allow.id}".`,
      matchedRuleId: allow.id,
      autoReview: false,
    };
  }

  const action = defaultAction(policy.mode, risk);
  return {
    action,
    risk,
    reason:
      action === "allow"
        ? `Allowed by ${policy.mode} mode for ${risk} tools.`
        : `Approval required by ${policy.mode} mode for ${risk} tools.`,
    autoReview:
      action === "ask" &&
      policy.mode === "auto" &&
      policy.autoReview?.enabled !== false,
  };
}

export function approvalScopesFor(tool: ToolDefinition): readonly ApprovalScope[] {
  const scopes: ApprovalScope[] = ["once", "session", "agent"];
  if (tool.connectionId) scopes.push("connection");
  scopes.push("tool");
  if (tool.target) scopes.push("target");
  scopes.push("always");
  return scopes;
}

export function approvalScopeKey(request: ToolApprovalRequest, scope: ApprovalScope): string {
  const target = request.target ?? "*";
  switch (scope) {
    case "once":
      return `once:${request.id}`;
    case "session":
      return `session:${request.sessionId ?? request.runId}:${request.source}:${request.toolName}:${target}`;
    case "agent":
      return `agent:${request.agentId ?? request.runId}:${request.source}:${request.toolName}:${target}`;
    case "connection":
      return `connection:${request.source}:${request.connectionId ?? "*"}:${request.toolName}:${target}`;
    case "tool":
      return `tool:${request.source}:${request.toolName}`;
    case "target":
      return `target:${request.source}:${request.toolName}:${target}`;
    case "always":
      return `always:${request.source}:${request.toolName}:${target}`;
  }
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function approvalFingerprint(tool: ToolDefinition, args: JsonObject): Promise<string> {
  return sha256Hex(`${resolveToolSource(tool)}:${tool.name}:${canonicalJson(args)}`);
}

/**
 * Deterministic idempotency key for a tool call. Approving and resuming the
 * same call must reuse the same key so side effects are not repeated.
 */
export async function approvalIdempotencyKey(params: {
  runId: string;
  callId: string;
  tool: ToolDefinition;
  args: JsonObject;
}): Promise<string> {
  const fingerprint = await approvalFingerprint(params.tool, params.args);
  return sha256Hex(
    `${params.runId}:${params.callId}:${resolveToolSource(params.tool)}:${params.tool.name}:${fingerprint}`,
  );
}
