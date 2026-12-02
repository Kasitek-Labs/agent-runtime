import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const allowed = {
  contracts: ['contracts'],
  infrastructure: ['contracts', 'infrastructure'],
  observability: ['contracts', 'infrastructure', 'observability'],
  adapters: ['contracts', 'infrastructure', 'adapters', 'observability'],
  capabilities: ['contracts', 'infrastructure', 'adapters', 'capabilities', 'observability'],
  execution: ['contracts', 'infrastructure', 'adapters', 'capabilities', 'execution', 'observability'],
  platform: ['contracts', 'infrastructure', 'execution', 'platform', 'observability', 'capabilities', 'adapters'],
  integrations: ['contracts', 'infrastructure', 'capabilities', 'execution', 'platform', 'integrations', 'observability'],
  composition: null,
};

const forbiddenPatterns = [
  { label: 'workspace dependency @kasitek-labs/*', regex: /@kasitek-labs\// },
  { label: 'SaaS table customer_inbox/deliveries', regex: /\bcustomer_(?:conversations|messages|deliveries|commands)\b/ },
  { label: 'SaaS table booking_intents', regex: /\bbooking_intents\b/ },
  { label: 'SaaS table enquiries', regex: /\benquiries\b/ },
  { label: 'hardcoded growth product SQL', regex: /product\s*=\s*'growth'/i },
];

export function checkRuntimeBoundaries(root) {
  if (!existsSync(root)) return { files: 0, failures: [`Missing source root: ${root}`] };
  const files = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = resolve(directory, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.name.endsWith('.ts') || entry.name.endsWith('.json')) files.push(fullPath);
    }
  };
  walk(root);

  const graph = new Map(files.map((file) => [file, []]));
  const failures = [];

  for (const file of files) {
    const rel = relative(root, file);
    const topDir = rel.includes('/') ? rel.split('/')[0] : 'composition';
    if (!Object.hasOwn(allowed, topDir)) {
      failures.push(`${rel} has no layer ownership rule`);
      continue;
    }
    if (file.endsWith('.json')) continue;

    const text = readFileSync(file, 'utf8');
    for (const rule of forbiddenPatterns) {
      if (rule.regex.test(text)) {
        failures.push(`${rel} contains forbidden ${rule.label}`);
      }
    }

    const syntax = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const references = [];
    function visit(node) {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        references.push(node.moduleSpecifier);
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        references.push(node.argument.literal);
      } else if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      ) {
        if (node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0])) {
          references.push(node.arguments[0]);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(syntax);

    for (const reference of references) {
      if (!ts.isStringLiteralLike(reference)) continue;
      const specifier = reference.text;
      if (!specifier.startsWith('.')) continue;
      const base = resolve(dirname(file), specifier);
      const target = [base + '.ts', resolve(base, 'index.ts'), ...(specifier.endsWith('.json') ? [base] : [])].find(
        (candidate) => graph.has(candidate),
      );
      if (!target) {
        failures.push(`${rel} has unresolved relative reference ${specifier}`);
        continue;
      }
      const depRel = relative(root, target);
      const depLayer = depRel.includes('/') ? depRel.split('/')[0] : 'composition';
      if (allowed[topDir] && !allowed[topDir].includes(depLayer)) {
        failures.push(`${rel} cannot depend on ${depRel} (${topDir} -> ${depLayer})`);
      }
      graph.get(file).push(target);
    }
  }

  const visiting = new Set();
  const visited = new Set();
  function cycle(file, path) {
    if (visiting.has(file)) {
      const start = path.indexOf(file);
      failures.push(`Dependency cycle: ${[...path.slice(start), file].map((item) => relative(root, item)).join(' -> ')}`);
      return;
    }
    if (visited.has(file)) return;
    visiting.add(file);
    for (const target of graph.get(file)) cycle(target, [...path, file]);
    visiting.delete(file);
    visited.add(file);
  }
  for (const file of files) cycle(file, []);

  return { files: files.length, failures: [...new Set(failures)] };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../src');
  const result = checkRuntimeBoundaries(root);
  if (result.failures.length) {
    console.error(result.failures.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(`Runtime module boundaries and dependency cycles passed for ${result.files} files`);
  }
}
