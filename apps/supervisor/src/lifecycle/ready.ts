import { stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { HolderRecord, StateRecord } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { verifyRun, type IdentitySources, type Verification } from '../identity/verify.ts';
import type { AuditSink } from '../ipc/audit.ts';
import type { KeyedLock } from '../registration/lock.ts';
import type { DefinitionStore } from '../store/definitions.ts';
import type { SystemctlOutcome } from '../systemd/client.ts';
import { auditEnd } from './exit-audit.ts';
import { evidenceOf, type EvidenceDeps } from './evidence.ts';
import type { Evidence } from './report.ts';
import { keepStartLine, mayEndStart } from './start-audit.ts';
import { bind, ENDED, endedStart, hasExit, marked, save, type Attempt, type Verdict, WAIT } from './settle.ts';

/** How often a start that is not yet ready is looked at. */
const POLL_MS = 500;

/** How long past the deadline the holder's record of a game ready before it may take to be written. */
const GRACE_MS = 5000;

/** What watching for readiness works with. */
export interface ReadyDeps extends EvidenceDeps {
  readonly store: DefinitionStore;
  readonly serverLock: KeyedLock;
  readonly sources: IdentitySources;
  readonly audit: AuditSink;
  readonly log: Logger;
  readonly signal?: AbortSignal;
  /**
   * What something is at work on: a start by its `startId`, a stop or forced termination by its `attemptId`.
   * The monitor leaves those alone.
   */
  readonly watching: Set<string>;
  /** Only tests shorten these. */
  readonly pollReadyMs?: number;
  readonly readyGraceMs?: number;
}

/** The answer of a holder record that says the game is ready. */
export type Ready = HolderRecord & { readonly game: NonNullable<HolderRecord['game']>; readonly readyAt: string };

/** Why an attested run is not the registered one, however often it is asked again. */
const NOT_THE_REGISTERED: ReadonlySet<string> = new Set(['executable', 'command']);

/** Why a start failed that was not ready by its deadline. */
export const TIMED_OUT = 'the game was not ready within the startup timeout';

/**
 * A start that is over because the game did not become ready in time. The game is left running, and what
 * is wanted of the server stays `running`: the operator decides (ADR 0002 section 8). The operation ends
 * only where a run is recorded, so that the server is never taken for idle while its unit is live.
 * @param record - The record.
 * @returns The verdict.
 */
function timedOut(record: StateRecord): Verdict {
  const change = marked(record, 'failed', TIMED_OUT);
  if (record.run === undefined) return { done: true, change };
  const { lifecycle, desired, detail, run } = change;
  return { done: true, change: { lifecycle, desired, ...(detail === undefined ? {} : { detail }), ...(run === undefined ? {} : { run }) } };
}

/**
 * Whether the game the holder says is ready runs the registered executable.
 * @param argv - The registered command line, whose first entry is the executable.
 * @param game - The game as the holder recorded it at readiness.
 * @returns Undefined when the file cannot be read, which says nothing of what runs.
 */
async function runsRegistered(argv: readonly string[], game: Ready['game']): Promise<boolean | undefined> {
  const [executable = ''] = argv;
  try {
    const { dev, ino } = await stat(executable, { bigint: true });
    return String(dev) === game.executable.device && String(ino) === game.executable.inode;
  } catch {
    return undefined;
  }
}

/**
 * Checks a ready game with a fresh attestation: what runs now must be what the holder recorded, and both the
 * registered command and executable.
 * @param deps - What watching works with.
 * @param record - The record, with its run.
 * @param ready - The holder's record.
 * @param argv - The registered command line.
 * @returns The verdict: `running`, `stale` for another program, or more waiting while it cannot be told.
 */
export async function checkReady(deps: ReadyDeps, record: StateRecord, ready: Ready, argv: readonly string[]): Promise<Verdict> {
  const { run } = record;
  if (run === undefined) return WAIT;
  // Recorded again at readiness, as a launcher may have `exec`ed the game since the run was bound.
  const { pid, startTicks, executable } = ready.game;
  const game = { pid, startTicks, executable };
  const state = { ...record, run: { ...run, game } };
  // The game runs as the user that owns the holders' state.
  const gameUid = (await stat(deps.gameStateDir)).uid;
  const found: Verification = await verifyRun(state, deps.sources, { argv, gameUid, supervisorUid: process.getuid?.() ?? 0, stopTimedOut: false });
  const registered = await runsRegistered(argv, ready.game);
  if (registered === false || (!found.ok && NOT_THE_REGISTERED.has(found.reason))) {
    return { done: true, change: marked(state, 'stale', 'the ready game is not the registered one') };
  }
  if (registered === undefined || !found.ok) return WAIT;
  return { done: true, change: { lifecycle: 'running', desired: 'running', run: found.run } };
}

/**
 * Whether the holder saw the game ready before the deadline, which counts even when it is only now seen or
 * cannot yet be verified: such a start is not timed out.
 * @param deadline - By when it had to be ready.
 * @param holder - What the holder recorded.
 * @returns False also without a readable record or a deadline.
 */
export function readyInTime(deadline: string | undefined, holder: Evidence['holder']): holder is Ready {
  if (typeof holder === 'string' || holder.game === undefined || holder.readyAt === undefined) return false;
  return Date.parse(holder.readyAt) <= Date.parse(deadline ?? '');
}

/**
 * What a live unit's record settles.
 * @param deps - What watching works with.
 * @param record - The record.
 * @param evidence - What can be seen.
 * @param argv - The registered command line.
 * @returns The verdict.
 */
async function liveVerdict(deps: ReadyDeps, record: StateRecord, evidence: Evidence, argv: readonly string[]): Promise<Verdict> {
  const { unit, holder } = evidence;
  if (unit === undefined || typeof holder === 'string' || holder.exit !== undefined) return WAIT;
  if (holder.unrecordable === true) {
    deps.log.error({ serverId: record.serverId }, 'the identity of the game cannot be recorded, so the run is not managed');
    return { done: true, change: marked(record, 'stale', 'the running game cannot be identified') };
  }
  if (record.run === undefined) return { ...bind(record, unit, holder, argv), done: false };
  return readyInTime(record.op?.deadline, holder) ? checkReady(deps, record, holder, argv) : WAIT;
}

/**
 * What the deadline settles for a live unit. A game that has exited is not timed out, as the unit's end
 * settles it, and nor is one ready in time. A holder record that cannot be used says nothing of either.
 * @param record - The record.
 * @param holder - What the holder recorded.
 * @returns The verdict.
 */
function overdue(record: StateRecord, holder: Evidence['holder']): Verdict {
  const spared = holder === 'unusable' || hasExit(holder) || readyInTime(record.op?.deadline, holder);
  return spared ? WAIT : timedOut(record);
}

/** How a start is being looked at. */
interface Look {
  /** What `systemctl start` answered. */
  readonly outcome: SystemctlOutcome;
  /** Whether the start is past its deadline. */
  readonly late: boolean;
}

/**
 * What a look settles for a unit that has ended.
 * @param deps - What watching works with.
 * @param record - The record, still on this start.
 * @param evidence - What can be seen.
 * @param look - How the start is being looked at.
 * @returns The verdict.
 */
function afterEnd(deps: ReadyDeps, record: StateRecord, evidence: Evidence, look: Look): Verdict {
  const { outcome, late } = look;
  const settled = endedStart(record, evidence, outcome);
  // A settlement held back for the start's audit line is waited for, however late: nothing else would make it.
  if (settled.done && !mayEndStart(deps, record, outcome)) return WAIT;
  if (settled.done) {
    if (settled.change !== undefined) auditEnd(deps, record, evidence.holder);
    return settled;
  }
  // While something of it is left, its going can still settle the start.
  // Nor is a record that cannot be used given up on: it may be read at the next look.
  return { done: late && !evidence.processes && evidence.holder !== 'unusable' };
}

/**
 * What a look at a start settles.
 * @param deps - What watching works with.
 * @param record - The record, still on this start.
 * @param attempt - The start.
 * @param outcome - What `systemctl start` answered.
 * @returns The verdict.
 */
async function verdictOf(deps: ReadyDeps, record: StateRecord, attempt: Attempt, outcome: SystemctlOutcome): Promise<Verdict> {
  const evidence = await evidenceOf(deps, record);
  const late = Date.now() > Date.parse(record.op?.deadline ?? '') + (deps.readyGraceMs ?? GRACE_MS);
  const { unit } = evidence;
  // What cannot be settled by the deadline, with no live unit to time out, is left to reconciliation (#25).
  // A unit that cannot be read says nothing: looked at again, however late.
  if (unit === undefined) return WAIT;
  if (ENDED.has(unit.activeState)) return afterEnd(deps, record, evidence, { outcome, late });
  const found = await liveVerdict(deps, record, evidence, attempt.argv);
  // A run bound just now is stored first, so the timeout that follows keeps it.
  return !late || found.done || found.change !== undefined ? found : overdue(record, evidence.holder);
}

/**
 * Looks at a start once and stores what that settles. The caller holds the server's lock.
 * @param deps - What watching works with.
 * @param attempt - The start.
 * @param outcome - What `systemctl start` answered.
 * @returns True when there is nothing more to watch: it is settled, or the record has moved on.
 */
async function look(deps: ReadyDeps, attempt: Attempt, outcome: SystemctlOutcome): Promise<boolean> {
  const record = await deps.store.read(attempt.serverId);
  if (record?.registrationId !== attempt.registrationId || record.op?.startId !== attempt.startId || record.lifecycle !== 'starting') return true;
  const verdict = await verdictOf(deps, record, attempt, outcome);
  // No one asks again for the line of a start the supervisor made: its operation stays until the line is safe.
  const drops = verdict.change !== undefined && verdict.change.op === undefined;
  if (drops && record.op.automatic === true && !keepStartLine(deps, record)) return false;
  if (verdict.change !== undefined) await save(deps.store, record, verdict.change);
  return verdict.done;
}

/**
 * Watches a start until the game is ready, it is over, or `readiness.timeoutMs` has passed, without holding
 * the server's lock between looks. A look that fails is logged and tried again until the start is over.
 * @param deps - What watching works with.
 * @param attempt - The start.
 * @param outcome - What `systemctl start` answered.
 */
export async function watchReadiness(deps: ReadyDeps, attempt: Attempt, outcome: SystemctlOutcome): Promise<void> {
  while (deps.signal?.aborted !== true) {
    try {
      if (await deps.serverLock(attempt.serverId, () => look(deps, attempt, outcome))) return;
    } catch (error) {
      deps.log.error({ serverId: attempt.serverId, err: error }, 'the readiness of a start cannot be looked at');
    }
    await sleep(deps.pollReadyMs ?? POLL_MS, undefined, { ref: false, signal: deps.signal }).catch(() => undefined);
  }
}
