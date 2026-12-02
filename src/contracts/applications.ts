import type { TaskState } from "./primitives";

export type CredentialScope =
  | "agents:read"
  | "agents:manage"
  | "agents:publish"
  | "connections:manage"
  | "runs:start"
  | "runs:read"
  | "runs:control"
  | "reviews:decide"
  | "knowledge:manage"
  | "memory:manage";

export interface AuthenticatedCaller {
  organizationId: string;
  accountId: string;
  callerClientId: string;
  scopes: Set<CredentialScope>;
  credentialKind: "api_key" | "application" | "custom";
  credentialId: string;
  applicationId?: string;
  allowedAgentIds?: string[];
}

export interface ApplicationSummary {
  id: string;
  organizationId: string;
  name: string;
  agentIds: string[];
  createdAt: string;
  revokedAt: string | null;
}

export interface ApplicationCreateResponse {
  application: ApplicationSummary;
  credential: {
    id: string;
    secret: string;
    scopes: CredentialScope[];
  };
}

export interface ApplicationCredentialResponse {
  id: string;
  secret: string;
  scopes: CredentialScope[];
  createdAt: string;
}

export interface ApplicationRunStartResponse {
  taskId: string;
  conversationId: string;
  state: TaskState;
  replayed: boolean;
}

export interface ApplicationRunSnapshot {
  taskId: string;
  agentId: string;
  versionId: string;
  conversationId: string;
  state: TaskState;
  output: string | null;
  errorCode: string | null;
  tokensUsed: number;
  modelCalls: number;
  toolCalls: number;
  createdAt: string;
  updatedAt: string;
}
