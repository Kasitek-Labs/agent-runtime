import { PlatformError } from "../../contracts/primitives";
import type { SandboxDriver, SandboxExecRequest, SandboxExecResult, SandboxWorkspaceHandle } from "../../contracts/executor";

export class NoopSandboxDriver implements SandboxDriver {
  readonly id = "noop";
  readonly enabled = false;

  async prepare(): Promise<SandboxWorkspaceHandle> {
    throw new PlatformError("SANDBOX_DISABLED", 403, "Sandbox execution is disabled on this runtime instance");
  }

  async exec(_req: SandboxExecRequest): Promise<SandboxExecResult> {
    throw new PlatformError("SANDBOX_DISABLED", 403, "Sandbox execution is disabled on this runtime instance");
  }

  async readFile(): Promise<Buffer> {
    throw new PlatformError("SANDBOX_DISABLED", 403, "Sandbox execution is disabled on this runtime instance");
  }

  async writeFile(): Promise<void> {
    throw new PlatformError("SANDBOX_DISABLED", 403, "Sandbox execution is disabled on this runtime instance");
  }

  async cleanup(): Promise<void> {
    // No-op
  }
}
