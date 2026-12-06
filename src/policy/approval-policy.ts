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
  if (rule.match.tool && !matchesGlob(context.tool.name, rule.match.tool)) return false;
  if (
    rule.match.connection &&
    !matchesGlob(context.tool.connectionId ?? "", rule.match.connection)
  ) {
    return false;
  }
  if (rule.match.target && !matchesGlob(context.tool.target ?? "", rule.match.target)) {
    return false;
  }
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

  if (!policy) {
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
    autoReview: action === "ask" && policy.mode === "auto",
  };
}

export function approvalScopesFor(tool: ToolDefinition): readonly ApprovalScope[] {
  const scopes: ApprovalScope[] = ["once", "conversation", "agent"];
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
    case "conversation":
      return `conversation:${request.source}:${request.toolName}:${target}`;
    case "agent":
      return `agent:${request.source}:${request.toolName}:${target}`;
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

export async function approvalFingerprint(
  tool: ToolDefinition,
  args: JsonObject,
): Promise<string> {
  const data = new TextEncoder().encode(
    `${resolveToolSource(tool)}:${tool.name}:${canonicalJson(args)}`,
  );
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
