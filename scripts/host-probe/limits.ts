// G4 and G7: the limits on a game, and what the supervisor can read about it.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { SLICE, SLICE_MEMORY_MB, SLICE_TASKS, SUP_USER, unitOf, SOCKET_DIR } from './names.ts';
import { need, type Note } from './report.ts';
import { asSup, destroy, eventOf, events, override, show, start, waitFor } from './system.ts';
import { using, story } from './common.ts';

/**
 * Sends the G4 game one command, as the supervisor's user.
 * @param command - What the game is told to do.
 */
async function tell(command: string): Promise<void> {
  const script = `require('net').connect('${SOCKET_DIR}/g4.sock', function () { this.end('${command}\\n'); })`;
  const sent = await asSup(process.execPath, '-e', script);
  need(sent.code === 0, `could not reach the console socket: ${sent.err}`);
}

/**
 * The slice's count of processes the kernel killed for memory.
 * @returns The count.
 */
async function oomKills(): Promise<number> {
  const slice = await show(SLICE, 'ControlGroup');
  const file = `/sys/fs/cgroup${slice['ControlGroup'] ?? ''}/memory.events`;
  return Number(/^oom_kill (\d+)/m.exec(readFileSync(file, 'utf8'))?.[1] ?? 0);
}

/**
 * How often the slice's own task limit has refused a task.
 * @returns The count.
 */
async function taskRefusals(): Promise<number> {
  const slice = await show(SLICE, 'ControlGroup');
  const dir = `/sys/fs/cgroup${slice['ControlGroup'] ?? ''}`;
  // `.local` (kernel 6.11 on) counts this cgroup's limit alone.
  const file = existsSync(`${dir}/pids.events.local`) ? 'pids.events.local' : 'pids.events';
  return Number(/^max (\d+)/m.exec(readFileSync(`${dir}/${file}`, 'utf8'))?.[1] ?? 0);
}

/**
 * G4: the game raises its own memory limit and is still held by the slice's.
 * @param note - The evidence.
 */
async function sliceMemory(note: Note): Promise<void> {
  await start('g4', { subcgroup: true });
  const before = await oomKills();
  await tell('hog-memory');
  await waitFor('the game to be killed for memory', async () => (await oomKills()) > before, 60);
  const allocated = events('g4').filter((entry) => entry.event === 'allocated').at(-1)?.['mb'];
  note(`memory: the game raised its own limit and was killed after ${String(allocated)} MB, under the slice's ${String(SLICE_MEMORY_MB)} MB`);
  await destroy('g4');
}

/**
 * G4: the same for the task limit.
 * @param note - The evidence.
 */
async function sliceTasks(note: Note): Promise<void> {
  await start('g4', { subcgroup: true });
  const before = await taskRefusals();
  await tell('hog-tasks');
  const ended = (): boolean => story('g4').some((event) => ['tasks-refused', 'tasks-unbounded', 'game-exit'].includes(event));
  await waitFor('the game to be refused another task', ended, 90);
  const refused = events('g4').find((entry) => entry.event === 'tasks-refused');
  need(refused !== undefined, `the slice did not refuse a task: ${story('g4').join(', ')}`);
  need((await taskRefusals()) > before, `a task was refused (${String(refused['code'])}), but not by the slice's limit`);
  note(`tasks: the game raised its own limit and was refused after ${String(refused['started'])} processes, under the slice's ${String(SLICE_TASKS)} tasks`);
}

/**
 * G4.
 * @param note - The evidence.
 */
export async function g4(note: Note): Promise<void> {
  await using(['g4'], async () => {
    await override('g4', 'OOMPolicy=continue');
    await start('g4', { subcgroup: true });
    const { game } = await eventOf('g4', 'cgroup-ready');
    const dir = String(game);
    note(`sub-cgroup ${dir}: memory.max ${readFileSync(`${dir}/memory.max`, 'utf8').trim()}, pids.max ${readFileSync(`${dir}/pids.max`, 'utf8').trim()}`);
    await destroy('g4');
    await sliceMemory(note);
    await sliceTasks(note);
  });
}

interface Seen {
  readonly readable: Record<string, boolean>;
  readonly facts?: { startTicks: string; uid: number; cgroup: string };
  readonly tree: { dir: string; pids?: string[] }[];
  readonly attestation: { holder?: { pid: number; executable: { inode: string } }; game?: { pid: number; executable: { inode: string } } };
}

/**
 * Whether the holder's attested executable is the file the process runs, as root sees it.
 * @param attested - What the holder said.
 * @returns True when they match.
 */
function matches(attested: { pid: number; executable: { inode: string } } | undefined): boolean {
  return attested !== undefined && String(statSync(`/proc/${String(attested.pid)}/exe`, { bigint: true }).ino) === attested.executable.inode;
}

/**
 * G7: judges what the supervisor's user saw.
 * @param seen - The reads.
 * @param game - The game's PID.
 * @param note - The evidence.
 */
function judge(seen: Seen, game: string, note: Note): void {
  note(`/proc/<game pid> readable: ${JSON.stringify(seen.readable)}`);
  note(`/proc mount: ${/^\S+ \/proc .*$/m.exec(readFileSync('/proc/mounts', 'utf8'))?.[0] ?? 'unknown'}`);
  need(seen.readable['stat'] === true && seen.readable['status'] === true, 'STOP POINT: stat or status is hidden');
  const listed = seen.tree.every((entry) => entry.pids !== undefined) && seen.tree.some((entry) => entry.pids?.includes(game));
  note(`cgroup.procs: every file of the unit's tree readable and the game listed: ${String(listed)}`);
  need(seen.readable['cgroup'] === true || listed, 'STOP POINT: cgroup membership cannot be checked');
  need(matches(seen.attestation.holder) && matches(seen.attestation.game), 'the attestation does not match the running executables');
  // The reader needs /proc/<pid>/cgroup; where that is hidden, ADR 0002 allows the tree instead.
  need(seen.facts !== undefined || seen.readable['cgroup'] !== true, "the supervisor's own /proc reader could not read the game");
  note(`attestation matches; readProcess: ${seen.facts === undefined ? 'nothing without /proc/<pid>/cgroup: the reader needs the cgroup.procs fallback' : JSON.stringify(seen.facts)}`);
}

/**
 * G7.
 * @param note - The evidence.
 */
export async function g7(note: Note): Promise<void> {
  await using(['g7'], async () => {
    const ready = await start('g7', { subcgroup: true });
    const game = String(ready['game']);
    const unit = await show(unitOf('g7'), 'ControlGroup');
    const ran = await asSup(process.execPath, '/var/lib/gsmprobe/lib/unit.ts', 'inspect', 'g7', game, unit['ControlGroup'] ?? '');
    need(ran.code === 0, `reading as ${SUP_USER} failed: ${ran.err}`);
    const { made } = await eventOf('g7', 'cgroup-mode');
    note(`the game's sub-cgroup was made with mode ${String(made)} under UMask=0007 and then set to 755: the holder must do the same (#182)`);
    judge(JSON.parse(ran.out) as Seen, game, note);
  });
}
