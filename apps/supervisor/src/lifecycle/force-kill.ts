import { randomBytes, randomUUID } from 'node:crypto';
import type { Actor, OperationName, ServerStateReport } from '@gsm/contract';
import { spawnSpec, type OperationRecord, type RunRecord, type StateRecord } from '@gsm/contract/launch';
import { unitName } from '../identity/verify.ts';
import type { ForceKillRecord } from '../ipc/audit.ts';
import { RefusedError } from '../ipc/refusal.ts';
import type { Handler } from '../ipc/router.ts';
import { stored } from '../ipc/stored.ts';
import type { SystemctlOutcome } from '../systemd/client.ts';
import { answerWithin } from './answer.ts';
import { evidenceOf } from './evidence.ts';
import { TIMED_OUT } from './ready.ts';
import { reportOf, type Evidence } from './report.ts';
import { settle } from './restore.ts';
import { marked, save } from './settle.ts';
import { auditTimeout, nothingLeft } from './stop-audit.ts';
import { follow, type StopDeps } from './stop-watch.ts';
import { keepStartLine } from './start-audit.ts';
import { writeStop } from './stop.ts';
import { requireVerified } from './verified.ts';

/** How long a confirmation can be used. */
const CONFIRMATION_MS = 60_000;

/** What forced termination works with. */
export interface ForceKillDeps extends StopDeps {
  /** Only tests shorten it. */
  readonly confirmationMs?: number;
}

/** A `requestForceKill` request that passed its schema. */
interface RequestBody {
  readonly serverId: string;
  readonly actor: Actor;
}

/** A `confirmForceKill` request that passed its schema. */
interface ConfirmBody extends RequestBody {
  readonly confirmation: string;
}

/** What a confirmation is bound to. */
interface Grant {
  readonly serverId: string;
  readonly userId: string;
  readonly runId: string;
  readonly expiresAt: number;
}

/**
 * The confirmations that have not been used. They are kept in memory only (ADR 0002 section 6), and an
 * actor has at most one for a server.
 */
type Grants = Map<string, Grant>;

/** A forced termination's operation record. */
type KillOperation = OperationRecord & { readonly kind: 'forceKill' };

/** Why a server may be terminated, as the audit log names it. */
type Reason = ForceKillRecord['reason'];

/**
 * One audit line.
 * @param deps - Where it is written.
 * @param request - The server and who asked.
 * @param line - The stage, the reason and how it went.
 */
function audit(deps: ForceKillDeps, request: RequestBody, line: Pick<ForceKillRecord, 'stage' | 'reason' | 'outcome' | 'handoff'>): void {
  const { serverId, actor } = request;
  const { userId, role, requestId } = actor;
  deps.audit.forceKilled({ serverId, userId, role, requestId, ...line });
}

/**
 * A server's record and what can be seen of it.
 * @param deps - What termination works with.
 * @param serverId - The server.
 * @returns Both.
 * @throws {RefusedError} `unknown-server`, `conflict` for a record that cannot be used, or `busy` while
 *   the unit cannot be read.
 */
async function look(deps: ForceKillDeps, serverId: string): Promise<{ record: StateRecord; evidence: Evidence }> {
  const record = await stored(deps.log, serverId, () => deps.store.read(serverId));
  if (record === undefined) throw new RefusedError('unknown-server');
  const evidence = await evidenceOf(deps, record);
  if (evidence.unit === undefined) throw new RefusedError('busy');
  return { record, evidence };
}

/**
 * {@link look}, after correcting a start that timed out only because the holder had not yet written that the
 * game was ready in time: such a game is healthy and is not one to terminate.
 * @param deps - What termination works with.
 * @param serverId - The server.
 * @returns The record, as it now is, and what can be seen.
 * @throws {RefusedError} As {@link look}.
 */
async function lookAgain(deps: ForceKillDeps, serverId: string): Promise<{ record: StateRecord; evidence: Evidence }> {
  const found = await look(deps, serverId);
  const { record, evidence } = found;
  const spec = spawnSpec(record.registration, deps.policy);
  if (record.lifecycle !== 'failed' || record.detail !== TIMED_OUT || !spec.ok) return found;
  await settle(deps, record, { holder: evidence.holder, argv: [spec.spec.executable, ...spec.spec.args] });
  return look(deps, serverId);
}

/**
 * Refuses a server that may not be terminated (ADR 0002 section 8): only one whose stop timed out, one
 * that failed, or one running with no graceful stop, and only with a recorded run and something left of it.
 * @param record - The record.
 * @param evidence - What can be seen.
 * @returns The run that would be terminated, and why it may be: for one already on record, what was first
 *   said, as the record alone then counts as a timed-out stop.
 * @throws {RefusedError} `conflict`.
 */
function requireEligible(record: StateRecord, evidence: Evidence): { run: RunRecord; reason: Reason } {
  const { run, lifecycle } = record;
  const { state, stopTimedOut } = reportOf(record, evidence);
  const timedOut = state === 'stopping' && stopTimedOut;
  const unstoppable = state === 'running' && record.registration.definition.stop.kind === 'none';
  const eligible = timedOut || unstoppable || state === 'failed';
  if (run === undefined || lifecycle === 'stale' || !eligible || nothingLeft(evidence)) throw new RefusedError('conflict');
  return { run, reason: record.op?.reason ?? (timedOut ? 'stop_timeout' : 'user_requested') };
}

/**
 * `requestForceKill`. Nothing is signalled and nothing is stored.
 * @param deps - What termination works with.
 * @param grants - The unused confirmations.
 * @param request - The request.
 * @returns A confirmation for this run and actor, which replaces the actor's last one for the server.
 * @throws {RefusedError} As {@link look} and {@link requireEligible}.
 */
async function requestKill(deps: ForceKillDeps, grants: Grants, request: RequestBody): Promise<{ confirmation: string; expiresInMs: number; runId: string }> {
  const { serverId, actor } = request;
  const { record, evidence } = await lookAgain(deps, serverId);
  const { run, reason } = requireEligible(record, evidence);
  const now = Date.now();
  for (const [token, grant] of grants) {
    if (grant.expiresAt <= now || (grant.serverId === serverId && grant.userId === actor.userId)) grants.delete(token);
  }
  const confirmation = randomBytes(32).toString('base64url');
  const expiresInMs = deps.confirmationMs ?? CONFIRMATION_MS;
  grants.set(confirmation, { serverId, userId: actor.userId, runId: run.runId, expiresAt: now + expiresInMs });
  audit(deps, request, { stage: 'requested', reason, outcome: 'success' });
  return { confirmation, expiresInMs, runId: run.runId };
}

/**
 * The grant a confirmation names, if it is this actor's, for this server, and still usable. Another's is
 * left as it is.
 * @param grants - The unused confirmations.
 * @param request - The confirmation.
 * @returns The grant.
 * @throws {RefusedError} `refused`.
 */
function requireGrant(grants: Grants, request: ConfirmBody): Grant {
  const grant = grants.get(request.confirmation);
  if (grant?.serverId !== request.serverId || grant.userId !== request.actor.userId || grant.expiresAt <= Date.now()) {
    throw new RefusedError('refused');
  }
  return grant;
}

/**
 * Stores what `systemctl kill` answered, when the signal may not have been sent. The intent stays: it is
 * never cancelled, and another signal needs another confirmation (ADR 0002 sections 8 and 9).
 * @param deps - What termination works with.
 * @param serverId - The server.
 * @param outcome - The answer.
 */
async function recordDoubt(deps: ForceKillDeps, serverId: string, outcome: Exclude<SystemctlOutcome, 'done'>): Promise<void> {
  const record = await deps.store.read(serverId);
  if (record?.op === undefined) return;
  const detail = outcome === 'unknown' ? 'the outcome of the forced termination is unknown' : 'the forced termination was not carried out';
  await save(deps.store, record, { ...marked(record, 'stopping', detail), op: { ...record.op, phase: outcome } });
}

/**
 * Writes the intent and then signals the unit's cgroup, once. The intent comes first, as the signal also
 * kills the holder, which then cannot record that the end was asked for.
 * @param deps - What termination works with.
 * @param request - The confirmation.
 * @param record - The record, its run just verified under the lock still held.
 * @param reason - Why the server may be terminated.
 * @returns The `attemptId` of the termination.
 */
async function signal(deps: ForceKillDeps, request: ConfirmBody, record: StateRecord, reason: Reason): Promise<string> {
  const { serverId, actor } = request;
  const { run } = record;
  if (run === undefined) throw new RefusedError('conflict');
  // Written if it can be before the operation replaces the start's: a termination is not held up for it.
  keepStartLine(deps, record);
  const op: KillOperation = {
    kind: 'forceKill',
    attemptId: randomUUID(),
    runId: run.runId,
    startId: run.startId,
    actor,
    requestedAt: new Date().toISOString(),
    phase: 'requested',
    prevDesired: record.desired,
    applyUpdate: false,
    reason,
  };
  try {
    await writeStop(deps, record, { lifecycle: 'stopping', desired: 'stopped', run, op });
  } catch (error) {
    audit(deps, request, { stage: 'confirmed', reason, outcome: 'failure' });
    throw error;
  }
  const outcome = await deps.systemctl.kill(unitName(serverId));
  audit(deps, request, { stage: 'confirmed', reason, outcome: outcome === 'failed' ? 'failure' : 'success', handoff: outcome });
  if (outcome !== 'done') {
    // The signal may have been sent, so the server is watched whether or not this can be stored.
    await recordDoubt(deps, serverId, outcome).catch((error: unknown) => {
      deps.log.error({ serverId, err: error }, 'the outcome of a forced termination cannot be recorded');
    });
  }
  return op.attemptId;
}

/**
 * Checks a confirmation and carries it out. The caller holds the server's lock, from reading the state
 * through verifying the run to the signal.
 * @param deps - What termination works with.
 * @param grants - The unused confirmations.
 * @param request - The confirmation.
 * @returns The `attemptId` of the termination.
 * @throws {RefusedError} As {@link look}, {@link requireGrant}, {@link requireEligible} and
 *   {@link requireVerified}, and `conflict` for a run other than the one confirmed.
 */
async function confirmUnderLock(deps: ForceKillDeps, grants: Grants, request: ConfirmBody): Promise<string> {
  const grant = requireGrant(grants, request);
  const { record, evidence } = await lookAgain(deps, request.serverId);
  // Used up from here, whatever comes of it. Asked again in case it ran out while the server was looked at.
  requireGrant(grants, request);
  grants.delete(request.confirmation);
  // A stop past its deadline is about to be replaced, maybe before its watcher has looked.
  try {
    auditTimeout(deps, record, evidence);
  } catch (error) {
    // Termination contains a runaway game, so a disk that takes no audit line does not hold it up.
    deps.log.error({ serverId: request.serverId, err: error }, 'terminating without the line of the missed deadline on disk');
  }
  const { run, reason } = requireEligible(record, evidence);
  if (run.runId !== grant.runId) throw new RefusedError('conflict');
  await requireVerified(deps, record);
  return signal(deps, request, record, reason);
}

/**
 * `confirmForceKill`.
 * @param deps - What termination works with.
 * @param grants - The unused confirmations.
 * @param request - The confirmation.
 * @returns The state of the server: `stopping` while anything of the game is left.
 * @throws {RefusedError} As {@link confirmUnderLock}.
 */
async function confirmKill(deps: ForceKillDeps, grants: Grants, request: ConfirmBody): Promise<ServerStateReport> {
  const { serverId } = request;
  const attemptId = await deps.serverLock(serverId, async () => {
    const signalled = await confirmUnderLock(deps, grants, request);
    // Marked under the lock, so that the monitor does not watch it too.
    deps.watching.add(signalled);
    return signalled;
  });
  // Only watched: the signal is never sent again from here.
  follow(deps, serverId, attemptId).catch((error: unknown) => {
    deps.log.error({ serverId, err: error }, 'a forced termination could not be followed to its end');
  });
  return deps.serverLock(serverId, async () => {
    const { record, evidence } = await look(deps, serverId);
    return reportOf(record, evidence);
  });
}

/**
 * The handlers of the two-step forced termination. Nothing else ever kills a server.
 * @param deps - What stopping works with.
 * @returns The handlers, for the local interface.
 */
export function forceKillHandlers(deps: ForceKillDeps): Readonly<Partial<Record<OperationName, Handler>>> {
  const grants: Grants = new Map();
  // The router has checked each request against its operation's schema before a handler sees it.
  return {
    requestForceKill: (request) => {
      const body = request as unknown as RequestBody;
      return deps.serverLock(body.serverId, () => requestKill(deps, grants, body));
    },
    confirmForceKill: (request) => {
      const body = request as unknown as ConfirmBody;
      const { serverId, actor } = body;
      return answerWithin(deps, { operation: 'confirmForceKill', serverId, requestId: actor.requestId }, confirmKill(deps, grants, body));
    },
  };
}
