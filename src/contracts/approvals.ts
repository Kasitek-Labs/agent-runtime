import type { JsonObject } from "./json.js";

export type ToolSource = "mcp" | "http" | "builtin" | "custom" | "delegation" | "handoff";
export type ToolRisk = "read" | "write" | "destructive" | "external" | "financial" | "admin";
export type ApprovalMode = "ask" | "auto" | "full" | "custom";
export type ApprovalAction = "allow" | "ask" | "deny";
export type ApprovalScope =
  | "once"
  | "session"
  | "agent"
  | "connection"
  | "tool"
  | "target"
  | "always";

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ApprovalRuleMatch {
  source?: ToolSource | readonly ToolSource[];
  tool?: string | readonly string[];
  connection?: string | readonly string[];
  risk?: ToolRisk | readonly ToolRisk[];
  target?: string | readonly string[];
}

export interface ApprovalRule {
  id: string;
  match: ApprovalRuleMatch;
  action: ApprovalAction;
  reason?: string;
}

export interface ApprovalEscalation {
  afterSeconds?: number;
  role?: string;
  requireSecondApprover?: boolean;
}

export interface ApprovalPolicy {
  mode: ApprovalMode;
  rules?: readonly ApprovalRule[];
  autoReview?: {
    enabled: boolean;
    reviewer: "rules" | "classifier";
  };
  /** Server-managed org policy. Narrower scopes cannot override it. */
  locked?: boolean;
  escalation?: ApprovalEscalation;
}

export interface ToolApprovalRequest {
  id: string;
  runId: string;
  agentId?: string;
  sessionId?: string;
  callId: string;
  toolName: string;
  displayName?: string;
  source: ToolSource;
  connectionId?: string;
  target?: string;
  risk: ToolRisk;
  arguments: JsonObject;
  fingerprint: string;
  reason: string;
  matchedRuleId?: string;
  policyMode: ApprovalMode;
  scopes: readonly ApprovalScope[];
  turn: number;
  actionIndex: number;
  createdAtMs: number;
  expiresAtMs?: number;
  approvalsRequired?: number;
  escalation?: ApprovalEscalation;
}

export interface ToolApprovalDecision {
  requestId: string;
  approved: boolean;
  scope?: ApprovalScope;
  reason?: string;
  editedArguments?: JsonObject;
  decidedBy?: string;
  decidedAtMs?: number;
  autoReviewed?: boolean;
  matchedRuleId?: string;
}

export interface ApprovalStore {
  findStickyDecision(request: ToolApprovalRequest): Promise<ToolApprovalDecision | undefined>;
  recordDecision(request: ToolApprovalRequest, decision: ToolApprovalDecision): Promise<void>;
}

export interface ApprovalReviewer {
  review(request: ToolApprovalRequest): Promise<{
    action: "allow" | "ask";
    reason: string;
  }>;
}

export interface ApprovalEvaluation {
  action: ApprovalAction;
  risk: ToolRisk;
  reason: string;
  matchedRuleId?: string;
  autoReview: boolean;
  /** True when a built-in hard-deny rule matched. Hard denies cannot be overridden. */
  hardDenied?: boolean;
  /**
   * True when the tool performs an irreversible operation. These tools always
   * require a one-off human decision, even in full-access mode, and never use
   * sticky approvals or automatic review.
   */
  irreversible?: boolean;
}

export interface ToolApprovalMetadata {
  source?: ToolSource;
  risk?: ToolRisk;
  connectionId?: string;
  target?: string;
  displayName?: string;
  annotations?: ToolAnnotations;
}
