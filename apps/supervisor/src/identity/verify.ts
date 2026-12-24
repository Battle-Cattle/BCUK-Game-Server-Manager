import type { RunRecord, StateRecord } from '@gsm/contract/launch';
import { sameDirectory } from '../directories/identity.ts';
import type { ProcessFacts } from './proc.ts';

/** What systemd says of a server's unit now. Reading it arrives with the lifecycle (#24). */
export interface UnitStatus {
  readonly activeState: string;
  /** The identity of the unit's current run (ADR 0002 section 5, rule 2). */
  readonly runId: string;
  /** The unit's cgroup path. */
  readonly controlGroup: string;
}

/** What the holder says of one of its processes when asked again. */
interface AttestedProcess {
  readonly pid: number;
  readonly executable: RunRecord['game']['executable'];
}

/** The holder's attestation (ADR 0002 section 5, rule 5). The holder arrives with #24. */
export interface Attestation {
  readonly holder: AttestedProcess;
  readonly game: AttestedProcess & { readonly argv: readonly string[] };
}

/** Where the facts about a run come from. Each answers undefined when it cannot tell. */
export interface IdentitySources {
  unit(name: string): Promise<UnitStatus | undefined>;
  process(pid: number): Promise<ProcessFacts | undefined>;
  attest(serverId: string): Promise<Attestation | undefined>;
  bootId(): Promise<string>;
}

/** What the run is checked against, beyond its own record. */
export interface Expected {
  /** The command line the registered definition gives (`spawnSpec`). */
  readonly argv: readonly string[];
  /** The user game servers run as. */
  readonly gameUid: number;
  readonly supervisorUid: number;
  /** A stop of this run has passed its deadline, so its unit may already count as ended. */
  readonly stopTimedOut: boolean;
}

/** Why a recorded run is not the one that is there. */
type Mismatch =
  | 'no-run'
  | 'record'
  | 'boot'
  | 'unit'
  | 'run-id'
  | 'process'
  | 'owner'
  | 'cgroup'
  | 'holder-unreachable'
  | 'executable'
  | 'command';

export type Verification = { readonly ok: true; readonly run: RunRecord } | { readonly ok: false; readonly reason: Mismatch };

/**
 * The unit a server runs in. The name comes from the validated ID, never from request text.
 * @param serverId - The server.
 * @returns The unit name.
 */
export function unitName(serverId: string): string {
  return `gsm-server@${serverId}.service`;
}

/**
 * Whether the run record belongs to the server as it is registered now.
 * @param state - The server's record.
 * @param run - Its run.
 * @param expected - What to check against.
 * @returns True when the unit, definition, working directory and supervisor all match.
 */
function ownRecord(state: StateRecord, run: RunRecord, expected: Expected): boolean {
  const sameServer = run.unit === unitName(state.serverId) && run.definitionHash === state.definitionHash;
  const sameOwner = run.supervisorUid === expected.supervisorUid;
  return sameServer && sameOwner && sameDirectory(run.workingDirectory, state.directories.working);
}

/**
 * Whether the unit is still on the recorded run.
 * @param unit - What systemd says.
 * @param run - The record.
 * @param stopTimedOut - A stop of this run has passed its deadline.
 * @returns Why not, or undefined.
 */
function checkUnit(unit: UnitStatus | undefined, run: RunRecord, stopTimedOut: boolean): Mismatch | undefined {
  const alive = unit?.activeState === 'active' || (stopTimedOut && (unit?.activeState === 'deactivating' || unit?.activeState === 'failed'));
  if (unit === undefined || !alive || unit.controlGroup === '') return 'unit';
  return unit.runId === run.runId ? undefined : 'run-id';
}

/**
 * Whether a recorded process is still that process, run by the game user inside the unit.
 * @param facts - What `/proc` says of the PID now.
 * @param recorded - The record.
 * @param controlGroup - The unit's cgroup; the process may be in a sub-cgroup of it.
 * @param gameUid - The user it must run as.
 * @returns Why not, or undefined.
 */
function checkProcess(facts: ProcessFacts | undefined, recorded: RunRecord['game'], controlGroup: string, gameUid: number): Mismatch | undefined {
  if (facts === undefined || facts.startTicks !== recorded.startTicks) return 'process';
  if (facts.uid !== gameUid) return 'owner';
  return facts.cgroup === controlGroup || facts.cgroup.startsWith(`${controlGroup}/`) ? undefined : 'cgroup';
}

/**
 * Whether an attested process is the recorded one running the recorded file.
 * @param attested - What the holder says.
 * @param recorded - The record.
 * @returns True when both match.
 */
function sameExecutable(attested: AttestedProcess, recorded: RunRecord['game']): boolean {
  const { executable } = recorded;
  return attested.pid === recorded.pid && attested.executable.device === executable.device && attested.executable.inode === executable.inode;
}

/**
 * Checks the holder's answer against the record and the registered command.
 * @param attestation - What the holder says.
 * @param run - The record.
 * @param argv - The registered command line.
 * @returns Why not, or undefined.
 */
function checkAttestation(attestation: Attestation | undefined, run: RunRecord, argv: readonly string[]): Mismatch | undefined {
  if (attestation === undefined) return 'holder-unreachable';
  if (!sameExecutable(attestation.holder, run.holder) || !sameExecutable(attestation.game, run.game)) return 'executable';
  const same = attestation.game.argv.length === argv.length && argv.every((arg, index) => attestation.game.argv[index] === arg);
  return same ? undefined : 'command';
}

/**
 * A source that fails has not told anything, so its answer counts as a mismatch like any other.
 * @param ask - Asks a source.
 * @returns The answer, or undefined when asking failed, whether it threw or rejected.
 */
async function orUnknown<T>(ask: () => Promise<T>): Promise<T | undefined> {
  try {
    return await ask();
  } catch {
    return undefined;
  }
}

/**
 * Checks both recorded processes.
 * @param sources - Where the facts come from.
 * @param run - The record.
 * @param controlGroup - The unit's cgroup.
 * @param gameUid - The user they must run as.
 * @returns Why one is not as recorded, or undefined.
 */
async function checkProcesses(sources: IdentitySources, run: RunRecord, controlGroup: string, gameUid: number): Promise<Mismatch | undefined> {
  for (const recorded of [run.holder, run.game]) {
    const problem = checkProcess(await orUnknown(() => sources.process(recorded.pid)), recorded, controlGroup, gameUid);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

/**
 * Whether the run in a server's record is what is running now. **Every signal, a graceful stop
 * included, needs `ok` from this immediately before it** (ADR 0002 section 5): a saved PID alone is
 * never trusted, and anything that cannot be read counts as a mismatch. The caller holds the
 * server's lock from this call until the signal.
 * @param state - The server's record, as just read under that lock.
 * @param sources - Where the facts come from.
 * @param expected - What to check against.
 * @returns The verified run, or why the server must be treated as `stale`.
 */
export async function verifyRun(state: StateRecord, sources: IdentitySources, expected: Expected): Promise<Verification> {
  const { run } = state;
  if (run === undefined) return { ok: false, reason: 'no-run' };
  if (!ownRecord(state, run, expected)) return { ok: false, reason: 'record' };
  if ((await orUnknown(() => sources.bootId())) !== run.bootId) return { ok: false, reason: 'boot' };
  const unit = await orUnknown(() => sources.unit(run.unit));
  const reason =
    checkUnit(unit, run, expected.stopTimedOut) ??
    (await checkProcesses(sources, run, unit?.controlGroup ?? '', expected.gameUid)) ??
    checkAttestation(await orUnknown(() => sources.attest(state.serverId)), run, expected.argv);
  return reason === undefined ? { ok: true, run } : { ok: false, reason };
}
