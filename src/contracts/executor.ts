export interface SandboxWorkspaceHandle {
  allocationId: string;
  workdir: string;
  driverId: string;
}

export interface SandboxExecRequest {
  allocationId: string;
  workdir: string;
  command: string[];
  stdin?: string;
  env?: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
}

export interface SandboxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
}

export interface SandboxDriver {
  readonly id: string;
  readonly enabled: boolean;
  prepare(input: { allocationId: string; organizationId: string; taskId: string }): Promise<SandboxWorkspaceHandle>;
  exec(input: SandboxExecRequest): Promise<SandboxExecResult>;
  readFile(handle: SandboxWorkspaceHandle, relativePath: string, maxBytes?: number): Promise<Buffer>;
  writeFile(handle: SandboxWorkspaceHandle, relativePath: string, content: Buffer | string): Promise<void>;
  cleanup(handle: SandboxWorkspaceHandle): Promise<void>;
}
