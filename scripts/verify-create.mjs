import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "packages", "create-kasitek-runtime", "index.mjs");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kasitek-create-"));

try {
  const packDir = path.join(tmpDir, "pack");
  fs.mkdirSync(packDir);
  execFileSync("pnpm", ["pack", "--pack-destination", packDir], {
    cwd: ROOT,
    encoding: "utf8",
  });
  const tgzName = fs.readdirSync(packDir).find((file) => file.endsWith(".tgz"));
  if (!tgzName) {
    throw new Error(`pnpm pack did not produce a .tgz in ${packDir}`);
  }
  const tgzPath = path.join(packDir, tgzName);

  const appsDir = path.join(tmpDir, "apps");
  fs.mkdirSync(appsDir);
  execFileSync(process.execPath, [CLI, "demo-agent"], {
    cwd: appsDir,
    stdio: "inherit",
  });

  const appDir = path.join(appsDir, "demo-agent");
  const appPackage = JSON.parse(
    fs.readFileSync(path.join(appDir, "package.json"), "utf8"),
  );
  if (appPackage.name !== "demo-agent") {
    throw new Error(`Expected generated package name demo-agent, got ${appPackage.name}`);
  }

  execFileSync(
    "npm",
    ["install", "--no-audit", "--no-fund", "--ignore-scripts", tgzPath],
    { cwd: appDir, stdio: "inherit" },
  );

  const output = execFileSync(process.execPath, ["index.mjs"], {
    cwd: appDir,
    encoding: "utf8",
  });
  if (!output.includes("get_time tool ran")) {
    throw new Error(`Generated app did not run as expected:\n${output}`);
  }

  // Also verify the published bin survives packing (`npm create kasitek-runtime` uses it).
  const createPackDir = path.join(tmpDir, "create-pack");
  const createPkgDir = path.join(ROOT, "packages", "create-kasitek-runtime");
  fs.mkdirSync(createPackDir);
  execFileSync("npm", ["pack", "--pack-destination", createPackDir, "--ignore-scripts"], {
    cwd: createPkgDir,
    encoding: "utf8",
  });
  const createTgzName = fs.readdirSync(createPackDir).find((file) => file.endsWith(".tgz"));
  if (!createTgzName) {
    throw new Error(`npm pack did not produce a .tgz in ${createPackDir}`);
  }
  const binConsumerDir = path.join(tmpDir, "bin-consumer");
  fs.mkdirSync(binConsumerDir);
  fs.writeFileSync(
    path.join(binConsumerDir, "package.json"),
    JSON.stringify({ name: "bin-consumer", private: true }, null, 2),
  );
  execFileSync(
    "npm",
    ["install", "--no-audit", "--no-fund", "--ignore-scripts", path.join(createPackDir, createTgzName)],
    { cwd: binConsumerDir, stdio: "inherit" },
  );
  const binPath = path.join(binConsumerDir, "node_modules", ".bin", "create-kasitek-runtime");
  if (!fs.existsSync(binPath)) {
    throw new Error("create-kasitek-runtime bin missing after install (bin field stripped during pack?)");
  }
  execFileSync(binPath, ["bin-demo-agent"], { cwd: binConsumerDir, stdio: "inherit" });
  if (!fs.existsSync(path.join(binConsumerDir, "bin-demo-agent", "package.json"))) {
    throw new Error("create-kasitek-runtime bin did not scaffold an app");
  }

  console.log(`verify-create: OK (${tgzName})`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
