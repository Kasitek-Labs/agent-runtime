/**
 * Regression gate for the published benchmark baselines.
 * Re-runs scripts/bench.mjs and fails on order-of-magnitude regressions
 * vs docs/benchmarks-baseline.json. Tolerances are wide because CI runners
 * are shared/slower than the baseline laptop.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const baseline = JSON.parse(
  fs.readFileSync(path.join(ROOT, "docs", "benchmarks-baseline.json"), "utf8"),
);

const out = execFileSync(process.execPath, ["scripts/bench.mjs"], {
  cwd: ROOT,
  encoding: "utf8",
  timeout: 180_000,
});
const jsonStart = out.indexOf("{");
const current = JSON.parse(out.slice(jsonStart));

const local = current.sequential?.find((row) => row.adapter === "local");
if (!local) throw new Error("bench output missing sequential/local row");

const failures = [];
const base = baseline.sequentialLocal;
if (local.runsPerSec < base.runsPerSec * 0.5) {
  failures.push(
    `local runsPerSec ${local.runsPerSec} dropped >50% vs baseline ${base.runsPerSec}`,
  );
}
if (local.p95Ms > base.p95Ms * 4) {
  failures.push(`local p95Ms ${local.p95Ms} grew >4x vs baseline ${base.p95Ms}`);
}
if (current.coldStart.p95Ms > baseline.coldStart.p95Ms * 4) {
  failures.push(
    `coldStart p95Ms ${current.coldStart.p95Ms} grew >4x vs baseline ${baseline.coldStart.p95Ms}`,
  );
}

console.log(
  `bench-regression: local ${local.runsPerSec} runs/s (baseline ${base.runsPerSec}), p95 ${local.p95Ms}ms (baseline ${base.p95Ms}ms)`,
);
if (failures.length) {
  for (const failure of failures) console.error(`REGRESSION: ${failure}`);
  process.exit(1);
}
console.log("bench-regression: OK (within tolerance)");
