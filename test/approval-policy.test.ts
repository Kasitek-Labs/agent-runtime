import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  approvalFingerprint,
  approvalIdempotencyKey,
  approvalScopeKey,
  evaluateApproval,
  inferToolRisk,
  matchesGlob,
  type ToolDefinition,
  type ToolApprovalRequest,
} from "../src/index.js";

const identity = { tenantId: "t", principalId: "p", grants: [] };

function tool(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: "mcp_linear__list_projects",
    description: "List projects",
    inputSchema: { type: "object", properties: {} },
    source: "mcp",
    execute: async () => null,
    ...overrides,
  };
}

function evaluate(
  definition: ToolDefinition,
  policy: Parameters<typeof evaluateApproval>[0]["policy"],
) {
  return evaluateApproval({ tool: definition, args: {}, identity, policy });
}

describe("approval policy", () => {
  it("uses the safest action: deny beats ask and allow", () => {
    const result = evaluate(tool(), {
      mode: "ask",
      rules: [
        { id: "allow-all", match: { tool: "*" }, action: "allow" },
        { id: "ask-delete", match: { risk: "destructive" }, action: "ask" },
        { id: "deny-delete", match: { tool: "mcp_linear__delete_project" }, action: "deny" },
      ],
    });
    expect(result.action).toBe("allow");
    const deleteResult = evaluate(tool({ name: "mcp_linear__delete_project" }), {
      mode: "ask",
      rules: [
        { id: "allow-all", match: { tool: "*" }, action: "allow" },
        { id: "deny-delete", match: { tool: "mcp_linear__delete_project" }, action: "deny" },
      ],
    });
    expect(deleteResult.action).toBe("deny");
  });

  it("allows reads and asks for writes in ask mode", () => {
    expect(evaluate(tool(), { mode: "ask" }).action).toBe("allow");
    expect(evaluate(tool({ name: "mcp_linear__create_issue", risk: "write" }), { mode: "ask" }).action).toBe("ask");
  });

  it("allows everything in full mode unless a deny rule matches", () => {
    expect(evaluate(tool({ name: "mcp_linear__delete_project", risk: "destructive" }), { mode: "full" }).action).toBe("allow");
    expect(
      evaluate(tool({ name: "mcp_linear__delete_project", risk: "destructive" }), {
        mode: "full",
        rules: [{ id: "deny", match: { risk: "destructive" }, action: "deny" }],
      }).action,
    ).toBe("deny");
  });

  it("marks write approvals for auto review in auto mode", () => {
    const read = evaluate(tool(), { mode: "auto" });
    expect(read.action).toBe("allow");
    const write = evaluate(tool({ name: "mcp_linear__create_issue", risk: "write" }), { mode: "auto" });
    expect(write.action).toBe("ask");
    expect(write.autoReview).toBe(true);
  });

  it("defaults custom mode to ask", () => {
    expect(evaluate(tool(), { mode: "custom" }).action).toBe("ask");
  });

  it("always asks for irreversible tools, even in full mode", () => {
    const result = evaluate(
      tool({ name: "mcp_stash__delete_todo_permanently", risk: "destructive" }),
      {
        mode: "full",
        rules: [{ id: "allow-all", match: { tool: "*" }, action: "allow" }],
      },
    );
    expect(result.action).toBe("ask");
    expect(result.irreversible).toBe(true);
    expect(result.autoReview).toBe(false);
  });

  it("infers risk from annotations and names", () => {
    expect(inferToolRisk(tool({ name: "unknown" }))).toBe("write");
    expect(inferToolRisk(tool({ name: "unknown", annotations: { readOnlyHint: true } }))).toBe("read");
    expect(inferToolRisk(tool({ name: "unknown", annotations: { destructiveHint: true } }))).toBe("destructive");
    expect(inferToolRisk(tool({ name: "mcp_linear__delete_project" }))).toBe("destructive");
    expect(inferToolRisk(tool({ name: "mcp_linear__list_projects" }))).toBe("read");
    expect(inferToolRisk(tool({ name: "mcp_linear__create_issue" }))).toBe("write");
  });

  it("matches glob patterns", () => {
    expect(matchesGlob("mcp_linear__list_projects", "mcp_linear__list_*")).toBe(true);
    expect(matchesGlob("mcp_linear__list_projects", "mcp_stash__*")).toBe(false);
    expect(matchesGlob("anything", "*")).toBe(true);
  });

  it("produces stable fingerprints independent of object key order", async () => {
    const a = await approvalFingerprint(tool(), { b: 2, a: 1 });
    const b = await approvalFingerprint(tool(), { a: 1, b: 2 });
    expect(a).toBe(b);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
  });

  it("builds deterministic idempotency keys for approve and resume", async () => {
    const first = await approvalIdempotencyKey({
      runId: "run-1",
      callId: "call-1",
      tool: tool(),
      args: { b: 2, a: 1 },
    });
    const second = await approvalIdempotencyKey({
      runId: "run-1",
      callId: "call-1",
      tool: tool(),
      args: { a: 1, b: 2 },
    });
    const otherCall = await approvalIdempotencyKey({
      runId: "run-1",
      callId: "call-2",
      tool: tool(),
      args: { a: 1, b: 2 },
    });
    expect(first).toBe(second);
    expect(first).not.toBe(otherCall);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
  });

  it("builds scope keys", () => {
    const request: ToolApprovalRequest = {
      id: "req-1",
      runId: "run-1",
      sessionId: "sess-1",
      callId: "call-1",
      toolName: "mcp_linear__delete_project",
      source: "mcp",
      connectionId: "linear",
      target: "P-KAS-16",
      risk: "destructive",
      arguments: {},
      fingerprint: "abc",
      reason: "delete",
      policyMode: "ask",
      scopes: ["once", "session", "agent", "connection", "tool", "target", "always"],
      turn: 1,
      actionIndex: 0,
      createdAtMs: 0,
    };
    expect(approvalScopeKey(request, "once")).toBe("once:req-1");
    expect(approvalScopeKey(request, "session")).toContain("sess-1");
    expect(approvalScopeKey(request, "tool")).toBe("tool:mcp:mcp_linear__delete_project");
    expect(approvalScopeKey(request, "connection")).toContain("linear");
    expect(approvalScopeKey(request, "target")).toContain("P-KAS-16");
  });

  it("hard-denies secrets and system destruction in every mode", () => {
    expect(
      evaluate(tool({ name: "read_secret_value", risk: "read" }), { mode: "full" }).action,
    ).toBe("deny");
    expect(
      evaluate(tool({ name: "drop_database", risk: "destructive" }), { mode: "full" })
        .hardDenied,
    ).toBe(true);
    expect(
      evaluate(tool({ name: "delete_project", risk: "destructive" }), { mode: "ask" }).action,
    ).toBe("ask");
    expect(
      evaluate(tool({ name: "list_admin_users", risk: "read" }), { mode: "full" }).action,
    ).toBe("allow");
  });

  it("matches rule patterns expressed as arrays", () => {
    const result = evaluate(tool({ name: "mcp_linear__delete_project", risk: "destructive" }), {
      mode: "full",
      rules: [
        {
          id: "deny-linear-and-stash",
          match: { tool: ["mcp_linear__delete_*", "mcp_stash__delete_*"] },
          action: "deny",
        },
      ],
    });
    expect(result.action).toBe("deny");
    expect(result.matchedRuleId).toBe("deny-linear-and-stash");
  });

  it("evaluates every tool source through the same policy path", () => {
    for (const source of ["mcp", "http", "builtin", "custom", "delegation", "handoff"] as const) {
      const result = evaluate(tool({ name: "write_record", source, risk: "write" }), {
        mode: "ask",
      });
      expect(result.action).toBe("ask");
      expect(result.risk).toBe("write");
    }
  });

  it("has no MCP-specific branch in the policy engine", () => {
    const source = readFileSync(
      new URL("../src/policy/approval-policy.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/McpToolAdapter|adapters\/tool\/mcp/);
    expect(source).not.toMatch(/source\s*===\s*"mcp"/);
  });

  it("keeps tool-level requiresApproval when no policy is configured", () => {
    expect(evaluate(tool({ requiresApproval: true }), undefined).action).toBe("ask");
    expect(evaluate(tool({ requiresApproval: false }), undefined).action).toBe("allow");
    expect(evaluate(tool({ requiresApproval: () => true }), undefined).action).toBe("ask");
    expect(evaluate(tool({ requiresApproval: () => false }), undefined).action).toBe("allow");
    expect(
      evaluate(
        tool({
          requiresApproval: () => {
            throw new Error("cannot inspect args");
          },
        }),
        undefined,
      ).action,
    ).toBe("ask");
  });
});
