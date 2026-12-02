import type { SandboxDriver } from "../../contracts/executor";
import type { RuntimeConfig } from "../../infrastructure/config";
import { LocalContainerSandboxDriver } from "./local-container-driver";
import { NoopSandboxDriver } from "./noop-driver";

export { LocalContainerSandboxDriver } from "./local-container-driver";
export { NoopSandboxDriver } from "./noop-driver";

export function createDefaultSandboxDriver(config: Pick<RuntimeConfig, "SANDBOX_DRIVER">): SandboxDriver {
  if (config.SANDBOX_DRIVER === "noop") return new NoopSandboxDriver();
  return new LocalContainerSandboxDriver();
}
