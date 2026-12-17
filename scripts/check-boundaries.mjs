// Enforces the repository layout rules of ADR 0001 section 5:
//   1. apps/supervisor imports only Node built-ins, packages/contract and its own files (so no
//      adapter code, no database client, no framework), and declares no other dependency.
//   2. packages/contract imports no app and no other package of ours, and declares only the
//      dependencies listed below.
//   3. apps/web imports packages/contract (the browser-safe root only) and never server code.
//   4. apps/api imports neither the supervisor nor the web app.
// Imports are read from the syntax tree, so comments and strings cannot hide or fake one.
// Adding a dependency to the supervisor or the contract means editing the lists here, with the
// reason in the pull request (ADR 0001 D12).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('..', import.meta.url));
const isBuiltin = (spec) => {
  const bare = spec.replace(/^node:/, '');
  return builtinModules.includes(bare) || builtinModules.includes(`node:${bare}`);
};
const isDatabaseBuiltin = (spec) => spec.replace(/^node:/, '') === 'sqlite';
const isContract = (spec) => spec === '@gsm/contract' || spec.startsWith('@gsm/contract/');

/** Per package: whether an import specifier is allowed, and the allowed declared dependencies. */
const RULES = {
  'apps/supervisor': {
    allows: (spec, inTest) =>
      (isBuiltin(spec) && !isDatabaseBuiltin(spec)) || isContract(spec) || (inTest && spec === 'vitest'),
    dependencies: ['@gsm/contract'],
  },
  'packages/contract': {
    allows: (spec, inTest) =>
      isBuiltin(spec) || spec === 'pino' || spec === 'typebox' || spec.startsWith('typebox/') || (inTest && spec === 'vitest'),
    dependencies: ['typebox', 'pino'],
  },
  'apps/web': {
    optional: true, // Phase 2 adds it
    allows: (spec) => !spec.startsWith('@gsm/') || spec === '@gsm/contract',
  },
  'apps/api': {
    allows: (spec) => !/^@gsm\/(supervisor|web)(\/|$)/.test(spec),
  },
};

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
 * Reads a module specifier from an AST node, when the node imports or exports one.
 * @param {ts.Node} node - The node to inspect.
 * @returns {{spec: string | null} | null} The specifier (null when it is not a literal), or null for other nodes.
 */
function moduleReference(node) {
  const literal = (n) => (n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null);
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
    return { spec: literal(node.moduleSpecifier) };
  }
  if (ts.isImportTypeNode(node)) {
    return { spec: ts.isLiteralTypeNode(node.argument) ? literal(node.argument.literal) : null };
  }
  const isDynamic = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequire = ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require';
  return isDynamic || isRequire ? { spec: literal(node.arguments[0]) } : null;
}

/**
 * Collects every module specifier a file imports, exports from or requires.
 * @param {string} file - The file path.
 * @returns {Array<string | null>} The specifiers; null marks an import that is not a literal.
 */
function importsOf(file) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = (node) => {
    const ref = moduleReference(node);
    if (ref) found.push(ref.spec);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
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
  const problems = [];
  for (const spec of importsOf(file)) {
    const where = relative(root, file);
    if (spec === null) {
      if (pkg === 'apps/supervisor' || pkg === 'packages/contract') {
        problems.push(`${where}: import with a non-literal specifier cannot be checked`);
      }
    } else if (spec.startsWith('.')) {
      const target = join(file, '..', spec);
      if (!target.startsWith(`${base}/`)) problems.push(`${where}: relative import '${spec}' leaves ${pkg}`);
    } else if (!RULES[pkg].allows(spec, inTest)) {
      problems.push(`${where}: forbidden import '${spec}' for ${pkg}`);
    }
  }
  return problems;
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
  const declared = ['dependencies', 'optionalDependencies', 'peerDependencies'].flatMap((key) => Object.keys(manifest[key] ?? {}));
  return declared.filter((name) => !allowed.includes(name)).map((name) => `${pkg}/package.json: dependency '${name}' is not allowed`);
}

const problems = [];
for (const pkg of Object.keys(RULES)) {
  const base = join(root, pkg);
  let present = true;
  try {
    statSync(base);
  } catch (error) {
    if (error.code !== 'ENOENT' || !RULES[pkg].optional) throw error;
    present = false; // only an optional package (apps/web) may be absent
  }
  if (!present) continue;
  problems.push(...checkManifest(pkg, base));
  for (const file of sourceFiles(base)) problems.push(...checkFile(pkg, base, file));
}

if (problems.length > 0) {
  process.stderr.write(`${problems.join('\n')}\n`);
  process.exit(1);
}
process.stdout.write('boundaries ok\n');
