import { createHash, randomUUID } from 'node:crypto';
import { isRecordableRole, type ActivityEvent, type ErrorCode, type OperationName } from '@gsm/contract';
import { appendAuditLine, confirmAuditLine, type Logger } from '@gsm/contract/runtime';
import type { OwedStore } from '../store/owed.ts';
import { timeoutLines } from './timeout-lines.ts';

/** What is known about a refused request. Fixed values, plus the server and request IDs of a validated body (schema-limited identifiers kept for attribution): never a header, path or body text. */
interface RefusalRecord {
  readonly code: ErrorCode;
  readonly status: number;
  /** Set only when the path named an operation of the closed set. */
  readonly operation?: OperationName | undefined;
  /** Set only after the request body validated. */
  readonly serverId?: string | undefined;
  readonly requestId?: string | undefined;
}

/** A change that happened to a server's registration. */
export interface ChangeRecord {
  readonly type: 'server.register' | 'server.remove';
  readonly serverId: string;
  readonly userId: string;
  readonly role: string;
  readonly requestId: string;
  readonly definitionHash: string;
  /** `failure` when the change took effect although the call then failed. */
  readonly outcome: 'success' | 'failure';
}

/** A server's secrets that were set or removed. No name or value is recorded. */
export interface SecretRecord {
  readonly type: 'server.secret_set' | 'server.secret_removed';
  readonly serverId: string;
  readonly userId: string;
  readonly role: string;
  readonly requestId: string;
  /** The size of the secrets, in bytes. */
  readonly size: number;
}

/** A hold on a server's inactivity countdown. */
export interface HoldRecord {
  readonly serverId: string;
  readonly userId: string;
  readonly role: string;
  readonly requestId: string;
  readonly reason: 'backup' | 'save';
  /** How long this call holds for, after the cap. */
  readonly ttlMs: number;
  /** `failure` when the hold was stored although the call then failed. */
  readonly outcome: 'success' | 'failure';
}

/** A start that was asked of systemd, or one refused for asking to apply an update. */
export interface StartRecord {
  readonly serverId: string;
  readonly userId: string;
  readonly role: string;
  readonly requestId: string;
  readonly applyUpdate: boolean;
  /** `failure` when systemd refused the start; `success` says it was handed over, not that the game runs. */
  readonly outcome: 'success' | 'failure' | 'denied';
  /** What `systemctl start` answered; absent when it was not asked. */
  readonly handoff?: 'done' | 'failed' | 'unknown';
  /** The start's own name for its line, which reconciliation may write in its place. */
  readonly attempt?: { readonly id: string; readonly requestedAt: string };
  /** The line may be there already: it is looked for first. */
  readonly once?: true;
  /** The supervisor made the start itself, after an expected-restart exit. */
  readonly automatic?: true;
}

/** A graceful stop or restart that was asked for, or a stop that ran past its deadline. */
export interface StopRecord {
  readonly type: 'server.stop' | 'server.restart';
  readonly serverId: string;
  readonly userId: string;
  readonly role: string;
  readonly requestId: string;
  /** For a restart. */
  readonly applyUpdate?: boolean;
  /** `success` says the stop was handed over, not that the game has ended. */
  readonly outcome: 'success' | 'failure' | 'denied';
  /** What the holder answered; absent when it was not asked. */
  readonly handoff?: 'done' | 'failed' | 'unknown';
  /** The game had not ended by the stop's deadline. */
  readonly timedOut?: true;
  /** The line's ID, where the same line may be written again: a missed deadline's is its attempt's. */
  readonly id?: string;
  /** The line may be there already: it is looked for first. */
  readonly once?: true;
}

/** A forced termination that was asked for, or confirmed and carried out. The operator's reason is free text and is not recorded. */
export interface ForceKillRecord {
  readonly stage: 'requested' | 'confirmed';
  readonly serverId: string;
  readonly userId: string;
  readonly role: string;
  readonly requestId: string;
  /** `stop_timeout` for a run whose graceful stop missed its deadline. */
  readonly reason: 'stop_timeout' | 'user_requested';
  /** `success` of a confirmation says the signal was asked for, not that the game has ended. */
  readonly outcome: 'success' | 'failure';
  /** What `systemctl kill` answered; absent when it was not asked. */
  readonly handoff?: 'done' | 'failed' | 'unknown';
}

/** A registered job that was asked for and passed every check. */
interface JobRecord {
  readonly serverId: string;
  readonly userId: string;
  readonly role: string;
  readonly requestId: string;
  readonly job: string;
  readonly toolId: string;
}

/** A registered directory that was refused when it was about to be used. */
export interface DirectoryRefusalRecord {
  readonly serverId: string;
  /** `changed`: it is not the directory registered. `claimed`: another registration reaches it now. */
  readonly cause: 'changed' | 'claimed';
}

/** How a run ended, or what reconciliation settled a server as. */
type EndRecord = {
  readonly serverId: string;
  /** Names the run or operation, so that writing the line again adds nothing. */
  readonly key: string;
  /** When it ended, as far as is known; the same each time the line is written. */
  readonly at: string;
} & (
  | { readonly type: 'server.crash'; readonly exitCode?: number; readonly signal?: string }
  | { readonly type: 'server.state_settled'; readonly state: 'stopped' | 'failed'; readonly cause: SettleCause }
);

export type SettleCause = 'stop' | 'host_stop' | 'reboot' | 'update_interrupted' | 'restart_limit' | 'restart_refused';

/** Writes the supervisor's audit lines and remembers whether the last write worked, for `health`. */
export interface AuditSink {
  /**
   * Writes one audit line for a refused request (ADR 0002 section 6, #105). A failed write is
   * logged and remembered, never thrown: the client still gets its refusal.
   * @param record - The refusal.
   */
  refused(record: RefusalRecord): void;
  /**
   * Writes an event that was built earlier. A failed write is logged and remembered, never thrown.
   * @param event - The event.
   * @returns False when it was not written.
   */
  write(event: ActivityEvent): boolean;
  /**
   * @param event - An event.
   * @returns True when its line is already in the audit file, where it is then ended and durable.
   * @throws {Error} When the file cannot be read or flushed.
   */
  confirm(event: ActivityEvent): boolean;
  /** Reports a line as owed until `paid`: no later successful append clears it. */
  owing(key: string): void;
  /** The owed line has been written, or nothing is owed for it. */
  paid(key: string): void;
  /**
   * Writes one audit line for secrets that have been set or removed. A failed write is logged and
   * remembered, never thrown: the change stands.
   * @param record - The change.
   */
  secretChanged(record: SecretRecord): void;
  /**
   * Writes one audit line for a hold that has been stored. A failed write is logged and remembered,
   * never thrown: the hold stands.
   * @param record - The hold.
   */
  held(record: HoldRecord): void;
  /**
   * Writes one audit line for a start. A failed write is logged and remembered, never thrown: a start
   * that systemd was asked for stands.
   * @param record - The start.
   * @returns False when the line is not in the file.
   */
  started(record: StartRecord): boolean;
  /**
   * Writes the line of a run that crashed, or of a state reconciliation settled, unless it is there already.
   * @param record - What ended.
   * @returns False when the line is not in the file.
   * @throws {Error} When the file cannot be read back.
   */
  ended(record: EndRecord): boolean;
  /**
   * Writes one audit line for a graceful stop or restart. A failed write is logged and remembered,
   * never thrown: a stop that the holder was sent stands. The line of a missed deadline is kept to be
   * written later.
   * @param record - The stop.
   * @returns False when the line is not in the file and, for a missed deadline, not kept either.
   */
  stopped(record: StopRecord): boolean;
  /**
   * Writes one audit line for a forced termination's request or confirmation. A failed write is logged
   * and remembered, never thrown: a signal that was sent stands.
   * @param record - The call.
   */
  forceKilled(record: ForceKillRecord): void;
  /**
   * Writes one audit line for a job request that passed every check. Its outcome is `failure` while
   * nothing runs a job (#155). A failed write is logged and remembered, never thrown.
   * @param record - The request.
   */
  jobRequested(record: JobRecord): void;
  /**
   * Writes one audit line for a use-time directory check that failed. A failed write is logged and
   * remembered, never thrown: the caller still gets its refusal.
   * @param record - The refusal.
   */
  directoryRefused(record: DirectoryRefusalRecord): void;
  /**
   * @returns True when the most recent append failed (cleared by the next successful append), or while a
   *   line is owed.
   */
  failing(): boolean;
}

/**
 * The audit event for a refused request.
 * @param record - The refusal.
 * @returns The event, without its ID, time and source.
 */
function refusalEvent(record: RefusalRecord): Omit<ActivityEvent, 'id' | 'occurredAt' | 'source'> {
  return {
    type: 'supervisor.request_refused',
    actor: { type: 'system', id: 'supervisor' },
    outcome: record.code === 'unauthorized' ? 'denied' : 'failure',
    ...(record.serverId === undefined ? {} : { serverId: record.serverId }),
    ...(record.requestId === undefined ? {} : { requestId: record.requestId }),
    details: { refusal: record.code, status: record.status, ...(record.operation === undefined ? {} : { operation: record.operation }) },
  };
}

/** Who asked for a change, and for which server. */
interface Requested {
  readonly serverId: string;
  readonly userId: string;
  readonly role: string;
  readonly requestId: string;
}

/**
 * The actor of a change a user asked for.
 * @param record - The change.
 * @returns The event's actor, server and request, and the role when it may be recorded.
 */
function requested(record: Requested): {
  readonly event: Pick<ActivityEvent, 'actor' | 'serverId' | 'requestId'>;
  readonly role: { readonly role?: string };
} {
  const { serverId, userId, role, requestId } = record;
  return {
    event: { actor: { type: 'user', id: userId }, serverId, requestId },
    role: isRecordableRole(role) ? { role } : {},
  };
}

/**
 * The audit event for a registration change, made before the change so that it can be written later.
 * @param record - The change.
 * @returns The event.
 */
export function changeEvent(record: ChangeRecord): ActivityEvent {
  const { event, role } = requested(record);
  const details = { definitionHash: record.definitionHash, ...role };
  return { id: randomUUID(), occurredAt: new Date().toISOString(), source: 'supervisor', ...event, type: record.type, outcome: record.outcome, details };
}

/**
 * A UUID made from a name, so that the same thing is always the same event.
 * @param name - What is being named.
 * @returns The ID.
 */
function idOf(name: string): string {
  const hex = createHash('sha256').update(name).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The audit event of a crash or a settlement. The time comes from a record the game user can write, and names
 * the file the line goes in, so only a real time is taken from it.
 * @param record - What ended.
 * @returns The event.
 */
function endLine(record: EndRecord): ActivityEvent {
  const { serverId, type, key } = record;
  const time = Date.parse(record.at);
  const read = new Date(Number.isNaN(time) ? 0 : time).toISOString();
  // A year beyond four digits is written with a sign, which an audit line does not take.
  const occurredAt = /^\d{4}-/.test(read) ? read : new Date(0).toISOString();
  const base = { id: idOf(`${type}:${serverId}:${key}`), occurredAt, source: 'supervisor', actor: { type: 'system', id: 'supervisor' }, serverId } as const;
  if (record.type === 'server.state_settled') {
    return { ...base, type: record.type, outcome: 'success', details: { state: record.state, cause: record.cause } };
  }
  const { exitCode, signal } = record;
  const how = { ...(exitCode === undefined ? {} : { exitCode }), ...(signal === undefined ? {} : { signal }) };
  return { ...base, type: record.type, outcome: 'failure', details: { ...how, restartScheduled: false } };
}

/**
 * The audit event of a start.
 * @param record - The start.
 * @returns The event, named for its attempt when it has one, so that writing it again adds nothing.
 */
function startLine(record: StartRecord): ActivityEvent {
  const { event, role } = requested(record);
  const { outcome, applyUpdate, handoff, attempt } = record;
  const own = record.automatic === true;
  const details = { reason: own ? 'update' : 'user', applyUpdate, ...(handoff === undefined ? {} : { handoff }), ...(own ? {} : role) };
  const actor = own ? { actor: { type: 'system', id: 'supervisor' } as const } : {};
  const named = { id: attempt?.id ?? randomUUID(), occurredAt: attempt?.requestedAt ?? new Date().toISOString() };
  return { ...named, source: 'supervisor', ...event, ...actor, type: 'server.start', outcome, details };
}

/**
 * The audit event of a stop or restart.
 * @param record - The stop.
 * @returns The event.
 */
function stopLine(record: StopRecord): ActivityEvent {
  const { event, role } = requested(record);
  const { type, applyUpdate, handoff, timedOut, outcome } = record;
  const details = {
    reason: 'user',
    ...(type === 'server.stop' ? { graceful: true } : {}),
    ...(applyUpdate === undefined ? {} : { applyUpdate }),
    ...(handoff === undefined ? {} : { handoff }),
    ...(timedOut === undefined ? {} : { timedOut }),
    ...role,
  };
  return { id: record.id ?? randomUUID(), occurredAt: new Date().toISOString(), source: 'supervisor', ...event, type, outcome, details };
}

/**
 * Appends events to the audit directory and remembers whether the last append failed.
 * @param auditDir - The audit directory.
 * @param log - The logger.
 * @returns `write`, which answers false when the line was not written, and `failed`.
 */
function writerFor(auditDir: string, log: Logger): {
  readonly write: (event: ActivityEvent, context?: object) => boolean;
  readonly find: (event: ActivityEvent) => boolean;
  readonly failed: () => boolean;
} {
  let failed = false;
  return {
    write: (event, context = { type: event.type, serverId: event.serverId }) => {
      try {
        appendAuditLine(auditDir, event);
        failed = false;
      } catch {
        failed = true;
        log.error(context, 'audit line could not be written');
      }
      return !failed;
    },
    // A file that cannot be read back is as much a failing spool as one that cannot be written.
    find: (event) => {
      try {
        const found = confirmAuditLine(auditDir, event);
        if (found) failed = false;
        return found;
      } catch (error) {
        failed = true;
        throw error;
      }
    },
    failed: () => failed,
  };
}

/**
 * The ways a line comes to be known to be in the file, each told to the lines of missed deadlines.
 * @param writer - The raw append and the look for a line.
 * @param timeouts - The lines of missed deadlines.
 * @returns `put`, which appends a line and, when it gets through, tries the held ones, and `confirm`.
 */
function followed(writer: Pick<ReturnType<typeof writerFor>, 'write' | 'find'>, timeouts: ReturnType<typeof timeoutLines>): {
  readonly put: (event: ActivityEvent, context?: object) => boolean;
  readonly confirm: (event: ActivityEvent) => boolean;
} {
  return {
    put: (event, context) => {
      const written = writer.write(event, context);
      if (written) {
        timeouts.seen(event);
        timeouts.flush();
      }
      return written;
    },
    confirm: (event) => {
      const found = writer.find(event);
      if (found) timeouts.seen(event);
      return found;
    },
  };
}

/**
 * Creates the sink for an audit directory.
 * @param auditDir - The audit directory.
 * @param log - The logger.
 * @param owed - Where a line that no request can be asked to repeat is kept when it cannot be written.
 * @returns The sink.
 */
export function createAuditSink(auditDir: string, log: Logger, owed?: OwedStore): AuditSink {
  const owing = new Set<string>();
  const { write, find, failed } = writerFor(auditDir, log);
  const timeouts = timeoutLines({ auditDir, log, owed, owing, write: (event) => write(event) });
  const { put, confirm } = followed({ write, find }, timeouts);
  const append = (event: Omit<ActivityEvent, 'id' | 'occurredAt' | 'source'>, context: object): void => {
    put({ id: randomUUID(), occurredAt: new Date().toISOString(), source: 'supervisor', ...event }, context);
  };
  return {
    write: (event) => put(event),
    confirm,
    owing: (key) => { owing.add(key); },
    paid: (key) => { owing.delete(key); },
    refused: (record) => { append(refusalEvent(record), { code: record.code }); },
    secretChanged: (record) => {
      const { event, role } = requested(record);
      append(
        { ...event, type: record.type, outcome: 'success', details: { size: record.size, ...role } },
        { type: record.type, serverId: record.serverId },
      );
    },
    held: (record) => {
      const { event, role } = requested(record);
      append(
        { ...event, type: 'server.hold_set', outcome: record.outcome, details: { reason: record.reason, ttlMs: record.ttlMs, ...role } },
        { type: 'server.hold_set', serverId: record.serverId },
      );
    },
    started: (record) => {
      const line = startLine(record);
      // No caller asks again for a start the supervisor made, and readiness drops the operation it is rebuilt from.
      if (record.automatic === true) return timeouts.add(line);
      if (record.once === true && confirm(line)) return true;
      return put(line, { type: 'server.start', serverId: record.serverId });
    },
    ended: (record) => {
      const line = endLine(record);
      return confirm(line) || put(line);
    },
    stopped: (record) => {
      const line = stopLine(record);
      // A missed deadline is found by a watcher, so no caller will ask again.
      if (record.timedOut !== undefined) return timeouts.add(line);
      if (record.once === true && confirm(line)) return true;
      return put(line);
    },
    forceKilled: (record) => {
      const { event, role } = requested(record);
      const { stage, reason, outcome, handoff } = record;
      append(
        { ...event, type: 'server.forced_termination', outcome, details: { stage, reason, ...(handoff === undefined ? {} : { handoff }), ...role } },
        { type: 'server.forced_termination', serverId: record.serverId },
      );
    },
    jobRequested: (record) => {
      const { event, role } = requested(record);
      append(
        { ...event, type: 'server.job_requested', outcome: 'failure', details: { job: record.job, toolId: record.toolId, ...role } },
        { type: 'server.job_requested', serverId: record.serverId },
      );
    },
    directoryRefused: ({ serverId, cause }) => {
      append(
        { type: 'server.directory_refused', actor: { type: 'system', id: 'supervisor' }, outcome: 'denied', serverId, details: { cause } },
        { type: 'server.directory_refused', serverId },
      );
    },
    failing: () => failed() || owing.size > 0,
  };
}
