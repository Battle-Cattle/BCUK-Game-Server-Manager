// Creates the probe's users, directories and units, and removes all of them again.
import { chmodSync, copyFileSync, existsSync, mkdirSync, lstatSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import * as names from './names.ts';
import { need, type Host } from './report.ts';
import { must, run, waitFor } from './system.ts';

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
 * Whether a path is a real directory that only root can change.
 * @param path - It.
 * @returns False for anything else, a symbolic link or a missing path included.
 */
export function rootOnly(path: string): boolean {
  const found = lstatSync(path, { throwIfNoEntry: false });
  return found !== undefined && found.isDirectory() && found.uid === 0 && (found.mode & 0o022) === 0;
}

/**
 * Whether anything is at a path, a symbolic link that leads nowhere included.
 * @param path - It.
 * @returns False only when there is nothing.
 */
export function present(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/** The probe's own units, as systemd patterns: nothing else that starts with `gsmprobe` is touched. */
const OWN_UNITS = ['gsmprobe-server@*', names.SUPERVISOR_UNIT, names.OTHER_UNIT, names.SLICE];

/**
 * The unit files with the probe's names that systemd finds in any of its directories, instances of
 * the template included, loaded or not.
 * @returns Their names.
 */
async function installed(): Promise<string[]> {
  const listed = await must('systemctl', 'list-unit-files', '--no-legend', '--plain');
  const found = listed.split('\n').map((line) => line.trim().split(' ')[0] ?? '');
  return found.filter((name) => name.startsWith('gsmprobe-server@') || UNITS.includes(name));
}

/**
 * Fails, changing nothing, unless this machine can run the probe and nothing of it is there.
 */
async function preflight(): Promise<void> {
  need(existsSync('/run/systemd/system'), 'systemd is not running here');
  need(existsSync('/sys/fs/cgroup/cgroup.controllers'), 'cgroup v2 is not mounted');
  // The data directory goes under /srv: nobody else may be able to put something in its place.
  need(['/', '/srv'].every(rootOnly), '/ and /srv must be directories that only root can change');
  need(!present(names.ROOT_DIR), `${names.ROOT_DIR} already exists: run \`cleanup\` first`);
  // Without that directory, whatever has one of the probe's names is not the probe's: `cleanup` leaves it.
  for (const user of [names.SUP_USER, names.GAME_USER]) need(!(await userExists(user)), `the user ${user} already exists`);
  for (const path of [names.RUN_DIR, names.BASE_DIR, names.RULE_FILE]) need(!present(path), `${path} already exists`);
  need(unitFiles().length === 0 && (await loaded())?.length === 0, 'units with the probe\'s names exist, or cannot be listed');
  const files = await installed();
  need(files.length === 0, `unit files with the probe's names exist: ${files.join(', ')}`);
}

/**
 * The users, directories, code and units every check uses.
 * @param claimed - Called once this run owns the names, before anything else is made.
 */
async function setUp(claimed: () => void): Promise<void> {
  await preflight();
  // Fails if another run got here first; from here on, what is there is this run's to remove.
  mkdirSync(names.ROOT_DIR);
  claimed();
  for (const user of [names.SUP_USER, names.GAME_USER]) {
    await must('useradd', '--system', '--user-group', '--no-create-home', '--shell', '/usr/sbin/nologin', user);
  }
  const open = 0o755;
  for (const path of [names.ROOT_DIR, names.LIB_DIR, names.CFG_DIR, names.EVENT_DIR, names.RUN_DIR]) await directory(path, 'root:root', open);
  await directory(names.SOCKET_DIR, `${names.GAME_USER}:${names.SUP_USER}`, 0o2750);
  await directory(names.BASE_DIR, 'root:root', open);
  for (const path of ['servers', 'servers/s1', 'servers/s1/data', 'servers/s1/work']) {
    await directory(`${names.BASE_DIR}/${path}`, `${names.GAME_USER}:${names.GAME_USER}`, 0o2770);
  }
  installCode();
  need((await run('runuser', ['-u', names.SUP_USER, '--', process.execPath, '--version'])).code === 0, `the test users cannot run ${process.execPath}`);
  writeFileSync(`${names.UNIT_DIR}/${names.TEMPLATE}`, names.templateText(process.execPath));
  writeFileSync(`${names.UNIT_DIR}/${names.SUPERVISOR_UNIT}`, names.supervisorText(process.execPath));
  writeFileSync(`${names.UNIT_DIR}/${names.SLICE}`, names.SLICE_TEXT);
  writeFileSync(`${names.UNIT_DIR}/${names.OTHER_UNIT}`, '[Unit]\nDescription=gsmprobe decoy (host probe)\n[Service]\nExecStart=/bin/sleep 600\n');
  await must('systemctl', 'daemon-reload');
}

/**
 * The units the probe has loaded.
 * @returns Their names, or undefined when systemd could not say.
 */
async function loaded(): Promise<string[] | undefined> {
  const listed = await run('systemctl', ['list-units', '--all', '--plain', '--no-legend', ...OWN_UNITS]);
  if (listed.code !== 0) return undefined;
  return listed.out.split('\n').map((line) => line.trim().split(' ')[0] ?? '').filter(Boolean);
}

/** Stops and kills everything the probe started. */
async function stopAll(): Promise<void> {
  for (const unit of ((await loaded()) ?? []).filter((name) => name.endsWith('.service'))) {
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

/**
 * The unit files and drop-in directories of the probe that exist.
 * @returns Their paths.
 */
function unitFiles(): string[] {
  const dropIns = readdirSync(names.UNIT_DIR).filter((name) => /^gsmprobe-server@.*\.service\.d$/.test(name));
  return [...UNITS, ...dropIns].map((name) => join(names.UNIT_DIR, name)).filter((path) => present(path));
}

/**
 * Removes the unit files and drop-ins.
 * @returns What could not be done.
 */
async function removeUnits(): Promise<string[]> {
  await run('systemctl', ['stop', names.SLICE]);
  for (const path of unitFiles()) rmSync(path, { recursive: true, force: true });
  const reloaded = (await run('systemctl', ['daemon-reload'])).code === 0;
  await run('systemctl', ['reset-failed', ...OWN_UNITS]);
  return reloaded ? [] : ['systemd was not reloaded: run `systemctl daemon-reload`'];
}

/**
 * What of the probe is still on the host.
 * @param paths - The files and directories it makes outside the unit directory.
 * @returns Each thing found, or that could not be checked.
 */
async function remaining(paths: readonly string[]): Promise<string[]> {
  const left = [...paths.filter((path) => present(path)), ...unitFiles()];
  for (const user of [names.SUP_USER, names.GAME_USER]) if (await userExists(user)) left.push(`user ${user}`);
  const units = await loaded();
  if (units === undefined) return [...left, 'the loaded units could not be listed'];
  return [...left, ...units.map((unit) => `unit ${unit}`)];
}

/**
 * Removes what a run made, whether or not its set-up finished. The state directory is made first and
 * removed only when nothing else is left: without it, nothing here is the probe's and nothing changes.
 * @returns What is still there.
 */
export async function removeAll(): Promise<string[]> {
  const made = [names.RUN_DIR, names.RULE_FILE, names.BASE_DIR];
  if (!existsSync(names.ROOT_DIR)) return remaining([names.ROOT_DIR, ...made]);
  await stopAll();
  const failed = await removeUnits();
  for (const user of [names.SUP_USER, names.GAME_USER]) if (await userExists(user)) await run('userdel', [user]);
  for (const path of made) rmSync(path, { recursive: true, force: true });
  const left = [...failed, ...(await remaining(made))];
  if (left.length > 0) return [...left, names.ROOT_DIR];
  rmSync(names.ROOT_DIR, { recursive: true, force: true });
  return remaining([names.ROOT_DIR]);
}

/**
 * The host, set up and torn down around the checks. It tears down only what it set up: after a
 * refused set-up, whatever another run left stays.
 * @returns It.
 */
export function probeHost(): Host {
  let owned = false;
  const claimed = (): void => {
    owned = true;
  };
  return { setUp: () => setUp(claimed), tearDown: () => (owned ? removeAll() : Promise.resolve(undefined)) };
}
