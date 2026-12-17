// Enforces the repository layout rules of ADR 0001 section 5 (the rules are in
// boundaries/rules.mjs):
//   1. apps/supervisor imports only Node built-ins, packages/contract and its own files (so no
//      adapter code, no database client, no framework), and declares no other dependency.
//   2. packages/contract imports no app and no other package of ours, and declares only the
//      dependencies listed in the rules.
//   3. apps/web imports packages/contract (the browser-safe root only) and never server code.
//   4. apps/api imports neither the supervisor nor the web app.
// Imports are read from the syntax tree, so comments and strings cannot hide or fake one.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importsOf } from './boundaries/imports.mjs';
import { RULES } from './boundaries/rules.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const STRICT = new Set(['apps/supervisor', 'packages/contract']);

/**
 * Lists the TypeScript source files under a directory.
 * @param {string} dir - The directory to walk.
 * @returns {string[]} The `.ts`, `.tsx`, `.mts` and `.cts` paths.
 */
function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.[cm]?tsx?$/.test(name)) out.push(path);
  }
  return out;
}

/**
 * Checks one import specifier against its package's rules.
 * @param {{pkg: string, base: string, file: string, inTest: boolean}} where - The package and file the import is in.
 * @param {string | null} spec - The specifier; null when it is not a literal.
 * @returns {string | undefined} The problem, if any.
 */
function checkSpecifier({ pkg, base, file, inTest }, spec) {
  const at = relative(root, file);
  if (spec === null) {
    return STRICT.has(pkg) ? `${at}: import with a non-literal specifier cannot be checked` : undefined;
  }
  if (spec.startsWith('.')) {
    const leaves = !join(file, '..', spec).startsWith(`${base}/`);
    return leaves ? `${at}: relative import '${spec}' leaves ${pkg}` : undefined;
  }
  return RULES[pkg].allows(spec, inTest) ? undefined : `${at}: forbidden import '${spec}' for ${pkg}`;
}

/**
 * Checks one file against its package's rules.
 * @param {string} pkg - The package directory, relative to the root.
 * @param {string} base - The package's absolute directory.
 * @param {string} file - The file to check.
 * @returns {string[]} The problems found.
 */
function checkFile(pkg, base, file) {
  const inTest = relative(base, file).startsWith('test');
  return importsOf(file)
    .map((spec) => checkSpecifier({ pkg, base, file, inTest }, spec))
    .filter((problem) => problem !== undefined);
}

/**
 * Checks a package's declared dependencies against its allowed list.
 * @param {string} pkg - The package directory, relative to the root.
 * @param {string} base - The package's absolute directory.
 * @returns {string[]} The problems found.
 */
function checkManifest(pkg, base) {
  const allowed = RULES[pkg].dependencies;
  if (!allowed) return [];
  const manifest = JSON.parse(readFileSync(join(base, 'package.json'), 'utf8'));
  const keys = ['dependencies', 'optionalDependencies', 'peerDependencies'];
  const declared = keys.flatMap((key) => Object.keys(manifest[key] ?? {}));
  return declared.filter((name) => !allowed.includes(name)).map((name) => `${pkg}/package.json: dependency '${name}' is not allowed`);
}

/**
 * Whether a package directory exists; only an optional package may be absent.
 * @param {string} pkg - The package directory, relative to the root.
 * @param {string} base - The package's absolute directory.
 * @returns {boolean} True when the directory exists.
 */
function isPresent(pkg, base) {
  try {
    statSync(base);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT' || !RULES[pkg].optional) throw error;
    return false;
  }
}

const problems = [];
for (const pkg of Object.keys(RULES)) {
  const base = join(root, pkg);
  if (!isPresent(pkg, base)) continue;
  problems.push(...checkManifest(pkg, base));
  for (const file of sourceFiles(base)) problems.push(...checkFile(pkg, base, file));
}

if (problems.length > 0) {
  process.stderr.write(`${problems.join('\n')}\n`);
  process.exit(1);
}
process.stdout.write('boundaries ok\n');
