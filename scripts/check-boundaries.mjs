// Enforces the repository layout rules of ADR 0001 section 5:
//   1. apps/supervisor depends on packages/contract and nothing else of ours; no adapters, no database.
//   2. apps/web imports packages/contract (browser-safe root only) and never server code.
//   3. packages/contract imports no app and no other package.
//   4. Nothing imports another app.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const FORBIDDEN_FOR = {
  'apps/supervisor': [/@gsm\/(?!contract(\/runtime)?['"/])/, /node:sqlite/, /better-sqlite3/, /\bfastify\b/],
  'apps/web': [/@gsm\/(?!contract['"])/, /@gsm\/contract\/(runtime|testing)/],
  'packages/contract': [/@gsm\/(?!contract['"/])/],
  'apps/api': [/@gsm\/(supervisor|web)\b/],
};
const IMPORT = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;

/**
 * Lists the TypeScript source files under a directory.
 * @param {string} dir - The directory to walk.
 * @returns {string[]} The `.ts` and `.tsx` paths.
 */
function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

/**
 * Finds relative imports that leave a package directory.
 * @param {string} base - The package directory.
 * @param {string} spec - The import specifier.
 * @param {string} file - The importing file.
 * @returns {boolean} True when a relative import escapes the package.
 */
function escapesPackage(base, spec, file) {
  if (!spec.startsWith('.')) return false;
  const target = new URL(spec, `file://${file}`).pathname;
  return !target.startsWith(`${base}/`);
}

const problems = [];
for (const [pkg, rules] of Object.entries(FORBIDDEN_FOR)) {
  const base = join(root, pkg);
  let files;
  try {
    files = sourceFiles(base);
  } catch {
    continue; // the package does not exist yet
  }
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(IMPORT)) {
      const spec = match[1];
      const quoted = `'${spec}'`;
      if (rules.some((rule) => rule.test(quoted)) || escapesPackage(base, spec, file)) {
        problems.push(`${relative(root, file)}: forbidden import ${quoted} for ${pkg}`);
      }
    }
  }
}

if (problems.length > 0) {
  process.stderr.write(`${problems.join('\n')}\n`);
  process.exit(1);
}
process.stdout.write('boundaries ok\n');
