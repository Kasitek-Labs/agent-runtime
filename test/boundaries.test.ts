import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repoRoot = join(__dirname, "..");

describe("Package & Boundary Integrity", () => {
  it("passes check-boundaries linter with zero violations or cycles", async () => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [join(repoRoot, "scripts/check-boundaries.mjs")]);
    expect(stderr).toBe("");
    expect(stdout).toContain("passed");
  });

  it("has zero @kasitek-labs dependencies and resolves built subpath exports", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const name of Object.keys(deps)) {
      expect(name.startsWith("@kasitek-labs/")).toBe(false);
    }
    for (const target of Object.values(pkg.exports) as Array<{ default: string; types: string }>) {
      expect(existsSync(join(repoRoot, target.default))).toBe(true);
      expect(existsSync(join(repoRoot, target.types))).toBe(true);
    }
  });
});
