import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = path.join(ROOT, "src");

const ALLOWED_LAYER_DEPS = {
  contracts: new Set(["contracts"]),
  context: new Set(["context", "contracts"]),
  policy: new Set(["policy", "contracts"]),
  core: new Set(["core", "contracts", "context", "policy"]),
  adapters: new Set(["adapters", "contracts"]),
  node: new Set(["node", "contracts"]),
  composition: new Set(["composition", "contracts", "core", "context", "policy", "adapters"]),
  root: new Set(["root", "contracts", "composition", "core", "context", "policy", "adapters", "node"]),
};

const FORBIDDEN_GLOBALS = [/\bBun\s*\./g, /\bprocess\.versions\.node\b/g];

function collectTsFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

function getLayer(filePath) {
  const rel = path.relative(SRC_DIR, filePath).split(path.sep);
  if (rel.length === 1 && rel[0] === "index.ts") return "root";
  return rel[0];
}

function extractSpecifiers(source) {
  const specs = [];
  const staticRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    let m;
    while ((m = re.exec(source)) !== null) {
      specs.push(m[1]);
    }
  }
  return specs;
}

function main() {
  const errors = [];
  const files = collectTsFiles(SRC_DIR);
  if (files.length === 0) {
    console.error("check-boundaries: no TypeScript files found under src/");
    process.exit(1);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
    errors.push(`package.json must have zero runtime dependencies (found: ${Object.keys(pkg.dependencies).join(", ")})`);
  }
  if (pkg.type !== "module") {
    errors.push(`package.json must set "type": "module"`);
  }

  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    const jsPath = typeof target === "string" ? target : target?.default;
    if (!jsPath || !jsPath.startsWith("./dist/") || !jsPath.endsWith(".js")) {
      errors.push(`Invalid export target for "${subpath}": ${JSON.stringify(target)}`);
      continue;
    }
    const srcCandidate = path.join(ROOT, "src", jsPath.slice("./dist/".length, -".js".length) + ".ts");
    if (!fs.existsSync(srcCandidate)) {
      errors.push(`Export "${subpath}" -> ${jsPath} has no matching source file ${path.relative(ROOT, srcCandidate)}`);
    }
  }

  const graph = new Map();

  for (const file of files) {
    const relFile = path.relative(ROOT, file);
    const layer = getLayer(file);
    const allowed = ALLOWED_LAYER_DEPS[layer];
    if (!allowed) {
      errors.push(`${relFile}: unknown top-level layer "${layer}" under src/`);
      continue;
    }

    const text = fs.readFileSync(file, "utf8");
    for (const pat of FORBIDDEN_GLOBALS) {
      if (pat.test(text)) {
        errors.push(`${relFile}: forbidden runtime-specific global matching ${pat}`);
      }
    }

    const edges = [];
    for (const spec of extractSpecifiers(text)) {
      if (spec.startsWith("node:")) {
        if (layer !== "node") {
          errors.push(`${relFile}: Node builtin import "${spec}" is only allowed in the src/node/ adapter layer`);
        }
        continue;
      }
      if (spec.startsWith("bun:") || !spec.startsWith(".")) {
        errors.push(`${relFile}: forbidden external/builtin import "${spec}" in zero-dependency Web-standard src/`);
        continue;
      }
      if (!spec.endsWith(".js")) {
        errors.push(`${relFile}: ESM relative import "${spec}" must end with ".js"`);
        continue;
      }
      const targetTs = path.resolve(path.dirname(file), spec.slice(0, -".js".length) + ".ts");
      if (!fs.existsSync(targetTs)) {
        errors.push(`${relFile}: unresolved relative import "${spec}" (missing ${path.relative(ROOT, targetTs)})`);
        continue;
      }
      const targetLayer = getLayer(targetTs);
      if (!allowed.has(targetLayer)) {
        errors.push(`${relFile}: layer "${layer}" cannot import layer "${targetLayer}" (${spec})`);
      }
      edges.push(targetTs);
    }
    graph.set(file, edges);
  }

  // Cycle detection via DFS
  const state = new Map(); // 0 = visiting, 1 = visited
  const stack = [];
  function dfs(node) {
    state.set(node, 0);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const s = state.get(next);
      if (s === 0) {
        const idx = stack.indexOf(next);
        const cycle = [...stack.slice(idx), next].map((p) => path.relative(ROOT, p)).join(" -> ");
        errors.push(`Circular import detected: ${cycle}`);
      } else if (s === undefined) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 1);
  }
  for (const file of files) {
    if (state.get(file) === undefined) dfs(file);
  }

  if (errors.length > 0) {
    console.error("Boundary check failed:\n" + errors.map((e) => `  - ${e}`).join("\n"));
    process.exit(1);
  }

  console.log(`check-boundaries: OK (${files.length} source files verified across ${Object.keys(ALLOWED_LAYER_DEPS).length} layers)`);
}

main();
