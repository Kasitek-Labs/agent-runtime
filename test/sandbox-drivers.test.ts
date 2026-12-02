import { describe, expect, it } from "vitest";
import { LocalContainerSandboxDriver } from "../src/adapters/executors/local-container-driver";
import { NoopSandboxDriver } from "../src/adapters/executors/noop-driver";

describe("Pluggable Sandbox Drivers", () => {
  it("NoopSandboxDriver rejects execution attempts cleanly", async () => {
    const noop = new NoopSandboxDriver();
    expect(noop.enabled).toBe(false);
    await expect(noop.prepare({ allocationId: "a", organizationId: "o", taskId: "t" })).rejects.toThrow(/disabled/);
  });

  it("LocalContainerSandboxDriver isolates workspace files, blocks traversal, enforces timeout, and cleans up", async () => {
    const driver = new LocalContainerSandboxDriver();
    expect(driver.enabled).toBe(true);

    const handle = await driver.prepare({
      allocationId: "alloc-1",
      organizationId: "org-1",
      taskId: "task-1",
    });

    try {
      await driver.writeFile(handle, "sub/hello.txt", "world-42");
      const content = await driver.readFile(handle, "sub/hello.txt");
      expect(content.toString("utf8")).toBe("world-42");

      // Path escape blocked
      await expect(driver.writeFile(handle, "../../escape.txt", "bad")).rejects.toThrow(/escapes workspace/);
      await expect(driver.readFile(handle, "/etc/passwd")).rejects.toThrow(/escapes workspace/);

      // Normal exec
      const res = await driver.exec({
        allocationId: handle.allocationId,
        workdir: handle.workdir,
        command: ["node", "-e", "console.log(require('fs').readFileSync('sub/hello.txt','utf8'))"],
        timeoutMs: 5000,
        maxOutputBytes: 4096,
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe("world-42");

      // Timeout enforcement
      const timeoutRes = await driver.exec({
        allocationId: handle.allocationId,
        workdir: handle.workdir,
        command: ["node", "-e", "setTimeout(() => {}, 10000)"],
        timeoutMs: 150,
        maxOutputBytes: 4096,
      });
      expect(timeoutRes.exitCode).toBe(124);
      expect(timeoutRes.stderr).toContain("SANDBOX_TIMEOUT");
    } finally {
      await driver.cleanup(handle);
    }
  });
});
