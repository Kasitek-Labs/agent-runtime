import { spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PlatformError } from "../../contracts/primitives";
import type { SandboxDriver, SandboxExecRequest, SandboxExecResult, SandboxWorkspaceHandle } from "../../contracts/executor";

function safeResolve(workdir: string, relPath: string): string {
  const root = resolve(workdir);
  const full = resolve(root, relPath);
  if (full !== root && !full.startsWith(root + "/")) {
    throw new PlatformError("SANDBOX_PATH_ESCAPE", 403, "Sandbox file path escapes workspace root");
  }
  return full;
}

/**
 * Stateless workspace-isolated SandboxDriver suitable for Docker / ephemeral containers.
 * Does not require local disk WAL or systemd unit hosts.
 */
export class LocalContainerSandboxDriver implements SandboxDriver {
  readonly id = "local-container";
  readonly enabled = true;

  constructor(private readonly baseDir = join(tmpdir(), "kasitek-agent-sandboxes")) {}

  async prepare(input: { allocationId: string; organizationId: string; taskId: string }): Promise<SandboxWorkspaceHandle> {
    const workdir = join(this.baseDir, input.allocationId);
    await mkdir(workdir, { recursive: true, mode: 0o700 });
    return { allocationId: input.allocationId, workdir, driverId: this.id };
  }

  async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
    if (!req.command.length || !req.command[0]) {
      throw new PlatformError("SANDBOX_COMMAND_INVALID", 400, "Sandbox command must be non-empty");
    }
    const start = Date.now();
    return await new Promise<SandboxExecResult>((resolvePromise, reject) => {
      const child = spawn(req.command[0]!, req.command.slice(1), {
        cwd: req.workdir,
        env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: req.workdir, ...(req.env ?? {}) },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, Math.max(100, req.timeoutMs));

      const collect = (target: Buffer[], chunk: Buffer) => {
        if (totalBytes + chunk.length <= req.maxOutputBytes) {
          target.push(chunk);
          totalBytes += chunk.length;
        } else {
          const remaining = Math.max(0, req.maxOutputBytes - totalBytes);
          if (remaining > 0) target.push(chunk.subarray(0, remaining));
          totalBytes = req.maxOutputBytes;
          truncated = true;
        }
      };

      child.stdout.on("data", (c: Buffer) => collect(stdoutChunks, c));
      child.stderr.on("data", (c: Buffer) => collect(stderrChunks, c));
      if (req.stdin) child.stdin.end(req.stdin);
      else child.stdin.end();

      child.once("error", (err) => {
        clearTimeout(timer);
        reject(new PlatformError("SANDBOX_EXEC_FAILED", 500, err.message));
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolvePromise({
          exitCode: timedOut ? 124 : (code ?? 1),
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: timedOut
            ? `${Buffer.concat(stderrChunks).toString("utf8")}\n[SANDBOX_TIMEOUT]`.trim()
            : Buffer.concat(stderrChunks).toString("utf8"),
          truncated,
          durationMs: Date.now() - start,
        });
      });
    });
  }

  async readFile(handle: SandboxWorkspaceHandle, relativePath: string, maxBytes = 1024 * 1024): Promise<Buffer> {
    const buf = await readFile(safeResolve(handle.workdir, relativePath));
    return buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
  }

  async writeFile(handle: SandboxWorkspaceHandle, relativePath: string, content: Buffer | string): Promise<void> {
    const target = safeResolve(handle.workdir, relativePath);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, content);
  }

  async cleanup(handle: SandboxWorkspaceHandle): Promise<void> {
    await rm(handle.workdir, { recursive: true, force: true });
  }
}
