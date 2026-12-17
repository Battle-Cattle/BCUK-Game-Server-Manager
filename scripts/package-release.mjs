// Stages one app's release artifact (ADR 0001 D3): compiled JavaScript and that app's production
// dependencies only, in release/<app>/. Run `npm run build` first. CI builds it; the host never does.
// Usage: node scripts/package-release.mjs <supervisor|api>
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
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

const appDir = join(root, 'apps', app);
const contractDir = join(root, 'packages', 'contract');
for (const dir of [join(appDir, 'dist'), join(contractDir, 'dist')]) {
  if (!existsSync(dir)) {
    process.stderr.write(`missing ${dir}: run "npm run build" first\n`);
    process.exit(1);
  }
}

// Pin each production dependency to the version in the committed lockfile.
const lock = readJson(join(root, 'package-lock.json'));
const wanted = { ...readJson(appDir + '/package.json').dependencies, ...readJson(contractDir + '/package.json').dependencies };
delete wanted['@gsm/contract'];
const dependencies = {};
for (const name of Object.keys(wanted)) {
  const version = lock.packages?.[`node_modules/${name}`]?.version;
  if (version === undefined) throw new Error(`${name} is not in package-lock.json`);
  dependencies[name] = version;
}

const out = join(root, 'release', app);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(appDir, 'dist'), join(out, 'dist'), { recursive: true });
const contractOut = join(out, 'node_modules', '@gsm', 'contract');
mkdirSync(contractOut, { recursive: true });
cpSync(join(contractDir, 'dist'), join(contractOut, 'dist'), { recursive: true });
const contractPackage = readJson(join(contractDir, 'package.json'));
for (const entry of Object.values(contractPackage.exports)) delete entry['gsm-source'];
writeFileSync(join(contractOut, 'package.json'), JSON.stringify(contractPackage, null, 2));
writeFileSync(
  join(out, 'package.json'),
  JSON.stringify(
    { name: `gsm-${app}`, version: readJson(join(root, 'package.json')).version, private: true, type: 'module', engines: { node: '>=24.22.3' }, dependencies },
    null,
    2,
  ),
);

const install = spawnSync('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: out, stdio: 'inherit' });
if (install.status !== 0) process.exit(install.status ?? 1);
process.stdout.write(`release staged in release/${app}\n`);
