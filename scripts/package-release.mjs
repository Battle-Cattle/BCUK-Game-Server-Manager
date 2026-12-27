// Stages one app's release artifact (ADR 0001 D3): compiled JavaScript and that app's production
// dependencies only, in release/<app>/. Run `npm ci` and `npm run build` first. CI builds it;
// the host never does.
//
// The production dependency tree is copied from the repository's own locked install (`npm ls`
// reads node_modules, which `npm ci` made from package-lock.json), so the artifact carries exactly
// the versions the lockfile review and the tests covered, nothing is resolved afresh, and no
// install script runs.
// Usage: node scripts/package-release.mjs <supervisor|api>
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const app = process.argv[2];
if (app !== 'supervisor' && app !== 'api') {
  process.stderr.write('usage: package-release.mjs <supervisor|api>\n');
  process.exit(2);
}

/**
 * Reads a JSON file.
 * @param {string} path - The file path.
 * @returns {any} The parsed JSON.
 */
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/**
 * Stops with a message.
 * @param {string} message - What went wrong.
 * @returns {never} Never returns.
 */
function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/**
 * Lists the installed production dependencies of the app, external packages only.
 * @returns {Array<{name: string, version: string, dir: string}>} Each package's name, version and directory.
 */
function productionPackages() {
  const ls = spawnSync('npm', ['ls', '--omit=dev', '--all', '--parseable', '--long', '--workspace', `@gsm/${app}`], {
    cwd: root,
    encoding: 'utf8',
  });
  if (ls.status !== 0) fail(`npm ls failed (run "npm ci" first):\n${ls.stderr}`);
  const modules = join(root, 'node_modules');
  const packages = [];
  for (const line of ls.stdout.split('\n')) {
    const [dir, id, link] = line.split(':');
    // A third field marks a workspace link (our own packages); the root has no node_modules path.
    if (!dir?.startsWith(`${modules}/`) || id === undefined || link !== undefined) continue;
    const at = id.lastIndexOf('@');
    packages.push({ name: id.slice(0, at), version: id.slice(at + 1), dir });
  }
  return packages;
}

const appDir = join(root, 'apps', app);
const contractDir = join(root, 'packages', 'contract');
for (const dir of [join(appDir, 'dist'), join(contractDir, 'dist')]) {
  if (!existsSync(dir)) fail(`missing ${dir}: run "npm run build" first`);
}

const packages = productionPackages();
const out = join(root, 'release', app);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(appDir, 'dist'), join(out, 'dist'), { recursive: true });
// SQL migrations are read at run time from `migrations/` beside `dist/` (the API's database, #18).
if (existsSync(join(appDir, 'migrations'))) cpSync(join(appDir, 'migrations'), join(out, 'migrations'), { recursive: true });
// The commands a game unit runs (ADR 0002 section 4). `exec` keeps the unit's main PID on the holder.
if (app === 'supervisor') {
  mkdirSync(join(out, 'bin'));
  for (const [name, entry] of [['gsm-holder', 'main.js'], ['gsm-holder-stop', 'stop-helper.js']]) {
    const command = join(out, 'bin', name);
    writeFileSync(command, `#!/bin/sh\nexec node "$(dirname "$(readlink -f "$0")")/../dist/holder/${entry}" "$@"\n`);
    chmodSync(command, 0o755);
  }
}
for (const pkg of packages) {
  cpSync(pkg.dir, join(out, 'node_modules', relative(join(root, 'node_modules'), pkg.dir)), { recursive: true });
}

// Our own contract package goes in last, with its source-only export condition removed.
const contractOut = join(out, 'node_modules', '@gsm', 'contract');
mkdirSync(contractOut, { recursive: true });
cpSync(join(contractDir, 'dist'), join(contractOut, 'dist'), { recursive: true });
const contractPackage = readJson(join(contractDir, 'package.json'));
for (const entry of Object.values(contractPackage.exports)) delete entry['gsm-source'];
writeFileSync(join(contractOut, 'package.json'), JSON.stringify(contractPackage, null, 2));

const direct = Object.keys({ ...readJson(join(contractDir, 'package.json')).dependencies, ...readJson(join(appDir, 'package.json')).dependencies });
const dependencies = {};
for (const name of direct) {
  const found = packages.find((pkg) => pkg.name === name);
  if (found) dependencies[name] = found.version;
}
writeFileSync(
  join(out, 'package.json'),
  JSON.stringify(
    { name: `gsm-${app}`, version: readJson(join(root, 'package.json')).version, private: true, type: 'module', engines: { node: '>=24.22.3' }, dependencies },
    null,
    2,
  ),
);
process.stdout.write(`release staged in release/${app} (${String(packages.length)} packages from the locked tree)\n`);
