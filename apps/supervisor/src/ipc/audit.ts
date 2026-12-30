import { randomUUID } from 'node:crypto';
import { isRecordableRole, type ActivityEvent, type ErrorCode, type OperationName } from '@gsm/contract';
import { appendAuditLine, confirmAuditLine, type Logger } from '@gsm/contract/runtime';
import type { OwedStore } from '../store/owed.ts';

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
   */
  started(record: StartRecord): void;
  /**
   * Writes one audit line for a graceful stop or restart. A failed write is logged and remembered,
   * never thrown: a stop that the holder was sent stands. The line of a missed deadline is kept to be
   * written later.
   * @param record - The stop.
   * @returns False when a missed deadline's line could neither be written nor kept.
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
 * Keeps a line that could not be written, to be written later.
 * @param owed - Where it is kept.
 * @param event - The event.
 * @param log - The logger.
 * @returns False when it could not be kept either.
 */
function keep(owed: OwedStore, event: ActivityEvent, log: Logger): boolean {
  try {
    owed.put(event.id, { serverId: event.serverId as string, event });
    return true;
  } catch (error) {
    log.error({ serverId: event.serverId, type: event.type, err: error }, 'an owed audit line cannot be kept');
    return false;
  }
}

/** What placing a line of a missed deadline works with. */
interface TimeoutLines {
  readonly auditDir: string;
  readonly log: Logger;
  readonly owed: OwedStore | undefined;
  /** The keys `failing` counts. */
  readonly owing: Set<string>;
  readonly write: (event: ActivityEvent) => boolean;
}

/**
 * The lines of missed deadlines. One that can be neither written nor kept is held for as long as this
 * process runs, and tried again as it was, so that it is not written twice.
 * @param lines - What it works with.
 * @returns `add`, which answers false when the line is neither written nor kept, and `flush`.
 */
function timeoutLines(lines: TimeoutLines): { readonly add: (line: ActivityEvent) => boolean; readonly flush: () => void } {
  const { auditDir, log, owed, owing, write } = lines;
  const held = new Map<string, ActivityEvent>();
  // Held lines that have since been written: their watcher may not have asked again yet.
  const placed = new Set<string>();
  const settle = (id: string): void => {
    held.delete(id);
    owing.delete(id);
  };
  // An earlier try may have left the whole line and then failed, so it is looked for first.
  const place = (line: ActivityEvent): boolean => {
    try {
      if (!confirmAuditLine(auditDir, line) && !write(line)) return false;
    } catch {
      return false;
    }
    settle(line.id);
    placed.add(line.id);
    return true;
  };
  const flush = (): void => { for (const line of held.values()) place(line); };
  // Whether the line reached the file, now or since it was held.
  const reached = (line: ActivityEvent, before: ActivityEvent | undefined): boolean => {
    if (placed.has(line.id)) return true;
    if (before !== undefined) return place(before);
    if (!write(line)) return false;
    flush();
    return true;
  };
  return {
    add: (line) => {
      const before = held.get(line.id);
      // No record of it can be kept without somewhere to keep it, as in a sink that only writes.
      if (reached(line, before) || owed === undefined) return true;
      const pending = before ?? line;
      owing.add(pending.id);
      const kept = keep(owed, pending, log);
      if (kept) held.delete(pending.id);
      else held.set(pending.id, pending);
      return kept;
    },
    flush,
  };
}

/**
 * Appends events to the audit directory and remembers whether the last append failed.
 * @param auditDir - The audit directory.
 * @param log - The logger.
 * @returns `write`, which answers false when the line was not written, and `failed`.
 */
function writerFor(auditDir: string, log: Logger): { readonly write: (event: ActivityEvent, context?: object) => boolean; readonly failed: () => boolean } {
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
    failed: () => failed,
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
  const { write, failed } = writerFor(auditDir, log);
  const timeouts = timeoutLines({ auditDir, log, owed, owing, write: (event) => write(event) });
  // Every other line that gets through is the sign to try the held ones.
  const put = (event: ActivityEvent, context?: object): boolean => {
    const written = write(event, context);
    if (written) timeouts.flush();
    return written;
  };
  const append = (event: Omit<ActivityEvent, 'id' | 'occurredAt' | 'source'>, context: object): void => {
    put({ id: randomUUID(), occurredAt: new Date().toISOString(), source: 'supervisor', ...event }, context);
  };
  return {
    write: (event) => put(event),
    confirm: (event) => confirmAuditLine(auditDir, event),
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
      const { event, role } = requested(record);
      append(
        { ...event, type: 'server.start', outcome: record.outcome, details: { reason: 'user', applyUpdate: record.applyUpdate, ...(record.handoff === undefined ? {} : { handoff: record.handoff }), ...role } },
        { type: 'server.start', serverId: record.serverId },
      );
    },
    stopped: (record) => {
      const { event, role } = requested(record);
      const { type, applyUpdate, handoff, timedOut } = record;
      const details = {
        reason: 'user',
        ...(type === 'server.stop' ? { graceful: true } : {}),
        ...(applyUpdate === undefined ? {} : { applyUpdate }),
        ...(handoff === undefined ? {} : { handoff }),
        ...(timedOut === undefined ? {} : { timedOut }),
        ...role,
      };
      const line: ActivityEvent = { id: record.id ?? randomUUID(), occurredAt: new Date().toISOString(), source: 'supervisor', ...event, type, outcome: record.outcome, details };
      // A missed deadline is found by a watcher, so no caller will ask again.
      if (timedOut !== undefined) return timeouts.add(line);
      put(line);
      return true;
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
