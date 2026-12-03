import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("dependency boundary enforcement", () => {
  it("passes check:boundaries on current src/", () => {
    const out = execFileSync("node", ["scripts/check-boundaries.mjs"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(out).toContain("check-boundaries: OK");
  });

  it("rejects forbidden core -> adapters imports", () => {
    const violationFile = path.join(ROOT, "src/core/__boundary_violation_tmp.ts");
    fs.writeFileSync(
      violationFile,
      'import { LocalExecutionAdapter } from "../adapters/execution/local.js";\nexport const x = LocalExecutionAdapter;\n',
    );
    try {
      expect(() =>
        execFileSync("node", ["scripts/check-boundaries.mjs"], {
          cwd: ROOT,
          encoding: "utf8",
          stdio: "pipe",
        }),
      ).toThrow();
    } finally {
      fs.rmSync(violationFile, { force: true });
    }
  });
});
