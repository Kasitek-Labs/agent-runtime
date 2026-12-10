#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const templateDir = path.join(here, "template");
const rawArgs = process.argv.slice(2).filter((arg) => arg !== "--");
const positional = rawArgs.filter((arg) => !arg.startsWith("-"));

if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
  console.log(`
Usage: npm create kasitek-runtime@latest [target-directory]

Scaffolds a KasiTek Runtime agent into target-directory (default: my-agent).

Options:
  -h, --help     Show this help
  -v, --version  Print the create-kasitek-runtime version
`);
  process.exit(0);
}

if (rawArgs.includes("--version") || rawArgs.includes("-v")) {
  const pkg = JSON.parse(fs.readFileSync(path.join(here, "package.json"), "utf8"));
  console.log(pkg.version);
  process.exit(0);
}

const targetArg = positional[0] ?? "my-agent";
const targetDir = path.resolve(process.cwd(), targetArg);

if (fs.existsSync(targetDir)) {
  const entries = fs.readdirSync(targetDir);
  if (entries.length > 0) {
    console.error(`Target directory is not empty: ${targetDir}`);
    console.error("Choose a new directory or empty this one, then try again.");
    process.exit(1);
  }
}

fs.mkdirSync(targetDir, { recursive: true });
fs.cpSync(templateDir, targetDir, { recursive: true });

// npm strips .gitignore from published tarballs, so the template stores it as
// `gitignore` and the initializer renames it in the generated project.
const gitignore = path.join(targetDir, "gitignore");
if (fs.existsSync(gitignore)) {
  fs.renameSync(gitignore, path.join(targetDir, ".gitignore"));
}

const packagePath = path.join(targetDir, "package.json");
const pkg = JSON.parse(fs.readFileSync(packagePath, "utf8"));
pkg.name =
  path
    .basename(targetDir)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "") || "kasitek-agent";
fs.writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);

const relative = path.relative(process.cwd(), targetDir) || ".";
console.log(`
Created ${relative}

Next steps:
  cd ${relative}
  npm install
  npm run dev
`);

console.log("Set OPENAI_API_KEY in .env to use a live model; without it the app runs offline with a scripted model.");
