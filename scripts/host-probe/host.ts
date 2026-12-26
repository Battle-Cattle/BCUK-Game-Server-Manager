// Creates the probe's users, directories and units, and removes all of them again.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import * as names from './names.ts';
import { need, type Host } from './report.ts';
import { must, run, waitFor } from './system.ts';

/** Where the data-directory check builds its tree, unless `--base` says otherwise. */
export const DEFAULT_BASE = '/srv/gsmprobe';
const BASE_FILE = `${names.ROOT_DIR}/base`;
const SOURCE = join(import.meta.dirname, '..', '..', 'apps', 'supervisor', 'src');
/** What runs inside the units: the probe's two files and the supervisor's own code, as it is. */
const UNIT_CODE = [
  join(import.meta.dirname, 'names.ts'),
  join(import.meta.dirname, 'unit.ts'),
  join(SOURCE, 'holder', 'directories.ts'),
  join(SOURCE, 'holder', 'refused.ts'),
  join(SOURCE, 'identity', 'proc.ts'),
];
const UNITS = [names.TEMPLATE, names.SUPERVISOR_UNIT, names.OTHER_UNIT, names.SLICE];

/**
 * Whether a user exists.
 * @param user - The name.
 * @returns True when it does.
 */
async function userExists(user: string): Promise<boolean> {
  return (await run('id', ['-u', user])).code === 0;
}

/**
 * Makes a directory with an owner and mode.
 * @param path - The directory.
 * @param owner - `user:group`.
 * @param mode - The mode.
 */
async function directory(path: string, owner: string, mode: number): Promise<void> {
  mkdirSync(path, { recursive: true });
  await must('chown', owner, path);
  chmodSync(path, mode);
}

/**
 * Copies the probe and the supervisor code it exercises to where the test users can read it.
 */
function installCode(): void {
  for (const path of UNIT_CODE) copyFileSync(path, `${names.LIB_DIR}/${basename(path)}`);
  writeFileSync(`${names.LIB_DIR}/package.json`, '{"type":"module"}\n');
}

/**
 * The users, directories, code and units every check uses.
 * @param base - Where the server directories go.
 */
async function setUp(base: string): Promise<void> {
  need(process.getuid?.() === 0, 'run it as root');
  need(existsSync('/run/systemd/system'), 'systemd is not running here');
  need(existsSync('/sys/fs/cgroup/cgroup.controllers'), 'cgroup v2 is not mounted');
  for (const user of [names.SUP_USER, names.GAME_USER]) need(!(await userExists(user)), `${user} already exists: run \`cleanup\` first`);
  for (const path of [names.ROOT_DIR, base]) need(!existsSync(path), `${path} already exists: run \`cleanup\` first`);
  for (const user of [names.SUP_USER, names.GAME_USER]) {
    await must('useradd', '--system', '--user-group', '--no-create-home', '--shell', '/usr/sbin/nologin', user);
  }
  const open = 0o755;
  for (const path of [names.ROOT_DIR, names.LIB_DIR, names.CFG_DIR, names.RUN_DIR]) await directory(path, 'root:root', open);
  writeFileSync(BASE_FILE, base);
  // Not sticky: `fs.protected_regular` would stop one user appending to another's file there.
  await directory(names.EVENT_DIR, 'root:root', 0o777);
  await directory(names.SOCKET_DIR, `${names.GAME_USER}:${names.SUP_USER}`, 0o2750);
  await directory(base, 'root:root', open);
  for (const path of ['servers', 'servers/s1', 'servers/s1/data', 'servers/s1/work']) {
    await directory(`${base}/${path}`, `${names.GAME_USER}:${names.GAME_USER}`, 0o2770);
  }
  installCode();
  need((await run('runuser', ['-u', names.SUP_USER, '--', process.execPath, '--version'])).code === 0, `the test users cannot run ${process.execPath}`);
  writeFileSync(`${names.UNIT_DIR}/${names.TEMPLATE}`, names.templateText(process.execPath, base));
  writeFileSync(`${names.UNIT_DIR}/${names.SUPERVISOR_UNIT}`, names.supervisorText(process.execPath));
  writeFileSync(`${names.UNIT_DIR}/${names.SLICE}`, names.SLICE_TEXT);
  writeFileSync(`${names.UNIT_DIR}/${names.OTHER_UNIT}`, '[Unit]\nDescription=gsmprobe decoy (host probe)\n[Service]\nExecStart=/bin/sleep 600\n');
  await must('systemctl', 'daemon-reload');
}

/**
 * The units the probe has loaded.
 * @returns Their names.
 */
async function loaded(): Promise<string[]> {
  const listed = await run('systemctl', ['list-units', '--all', '--plain', '--no-legend', 'gsmprobe*']);
  return listed.out.split('\n').map((line) => line.trim().split(' ')[0] ?? '').filter(Boolean);
}

/** Stops and kills everything the probe started. */
async function stopAll(): Promise<void> {
  for (const unit of (await loaded()).filter((name) => name.endsWith('.service'))) {
    await run('systemctl', ['kill', '--kill-whom=cgroup', '--signal=SIGKILL', unit]);
    await run('systemctl', ['stop', unit]);
  }
  // Only the probe's own users, so this reaches nothing else.
  for (const user of [names.SUP_USER, names.GAME_USER]) {
    if (!(await userExists(user))) continue;
    await run('pkill', ['-KILL', '-u', user]);
    await waitFor(`${user}'s processes to end`, async () => (await run('pgrep', ['-u', user])).code !== 0, 10).catch(() => undefined);
  }
}

/** Removes the unit files and drop-ins. */
async function removeUnits(): Promise<void> {
  // systemd makes the slice's parent from its name, and keeps it until it is stopped.
  await run('systemctl', ['stop', names.SLICE, 'gsmprobe.slice']);
  for (const unit of UNITS) rmSync(`${names.UNIT_DIR}/${unit}`, { force: true });
  await run('find', [names.UNIT_DIR, '-maxdepth', '1', '-name', 'gsmprobe-server@*.service.d', '-exec', 'rm', '-rf', '{}', '+']);
  await run('systemctl', ['daemon-reload']);
  await run('systemctl', ['reset-failed', 'gsmprobe*']);
}

/**
 * Removes everything, whether or not the set-up finished.
 * @returns What is still there.
 */
async function tearDown(): Promise<string[]> {
  if (process.getuid?.() !== 0) return [];
  const base = existsSync(BASE_FILE) ? readFileSync(BASE_FILE, 'utf8') : undefined;
  await stopAll();
  await removeUnits();
  rmSync(names.RULE_FILE, { force: true });
  for (const user of [names.SUP_USER, names.GAME_USER]) if (await userExists(user)) await run('userdel', [user]);
  for (const path of [names.RUN_DIR, names.ROOT_DIR, ...(base === undefined ? [] : [base])]) rmSync(path, { recursive: true, force: true });
  const left: string[] = [names.RULE_FILE, names.ROOT_DIR, ...UNITS.map((unit) => join(names.UNIT_DIR, unit))].filter((path) => existsSync(path));
  for (const user of [names.SUP_USER, names.GAME_USER]) if (await userExists(user)) left.push(`user ${user}`);
  left.push(...(await loaded()).map((unit) => `unit ${unit}`));
  return left;
}

/**
 * The host, set up and torn down around the checks.
 * @param base - Where the server directories go; its parent must exist.
 * @returns It.
 */
export function probeHost(base: string): Host {
  need(base.startsWith('/') && base !== '/' && dirname(base) !== base, '--base must be an absolute path to a new directory');
  return { setUp: () => setUp(base), tearDown };
}
