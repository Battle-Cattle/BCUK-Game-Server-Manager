import { randomUUID } from 'node:crypto';
import { isValidActivityEvent, redactDetails, type ActivityActor, type ActivityEvent, type ActivityEventType, type EventOutcome } from '@gsm/contract';
import type { Db } from '../db/database.ts';

/** Raised when an event does not match the schema; the message never includes the event's values. */
export class ActivityError extends Error {
  readonly code = 'invalid_event';

  /** @param message - What is wrong. */
  constructor(message: string) {
    super(message);
    this.name = 'ActivityError';
  }
}

/** What a caller supplies; the id, time and source default. */
export interface NewActivityEvent {
  readonly type: ActivityEventType;
  readonly actor: ActivityActor;
  readonly outcome: EventOutcome;
  readonly serverId?: string;
  readonly requestId?: string;
  readonly details?: Record<string, unknown>;
  /** Supply to make a retry idempotent; otherwise a fresh UUID. */
  readonly id?: string;
  readonly occurredAt?: string;
}

/** A stored event with its position in the log. */
export interface StoredActivityEvent extends ActivityEvent {
  readonly seq: number;
  readonly recordedAt: string;
}

interface EventRow {
  seq: number;
  id: string;
  occurred_at: string;
  recorded_at: string;
  source: ActivityEvent['source'];
  type: ActivityEventType;
  server_id: string | null;
  actor_type: ActivityActor['type'];
  actor_id: string | null;
  via: 'browser' | 'bot' | null;
  outcome: EventOutcome;
  request_id: string | null;
  details: string;
}

/**
 * Stores one already-validated event, redacting its details. A repeated `id` is ignored.
 * @param db - The open database.
 * @param event - The event.
 * @returns True when a row was added, false when the id was already stored.
 */
export function storeEvent(db: Db, event: ActivityEvent): boolean {
  if (!isValidActivityEvent(event)) throw new ActivityError('event does not match the activity schema');
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO activity_events
        (id, occurred_at, occurred_ms, source, type, server_id, actor_type, actor_id, via, outcome, request_id, details, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(...eventColumns(event), new Date().toISOString());
  return result.changes > 0;
}

/**
 * The stored form of an event's content, in column order after `id` (everything but when it was recorded).
 * @param event - A validated event.
 * @returns The values.
 */
function eventColumns(event: ActivityEvent): (string | number | null)[] {
  return [
    event.id,
    event.occurredAt,
    Date.parse(event.occurredAt),
    event.source,
    event.type,
    event.serverId ?? null,
    event.actor.type,
    event.actor.id ?? null,
    event.actor.via ?? null,
    event.outcome,
    event.requestId ?? null,
    JSON.stringify(redactDetails(event.details ?? {})),
  ];
}

/**
 * Whether the stored event with this id has the same content as `event` (as it would be stored),
 * so a repeated id can be told from an id reused for a different event.
 * @param db - The open database.
 * @param event - A validated event.
 * @returns True when a stored row has the same id and the same content.
 */
export function storedEventMatches(db: Db, event: ActivityEvent): boolean {
  const columns = eventColumns(event);
  const details = columns.pop() as string; // compared as data below: object key order is not content
  const row = db
    .prepare(
      `SELECT details FROM activity_events WHERE id = ? AND occurred_at = ? AND occurred_ms = ? AND source = ? AND type = ?
         AND server_id IS ? AND actor_type = ? AND actor_id IS ? AND via IS ? AND outcome = ? AND request_id IS ?`,
    )
    .get(...columns) as { details: string } | undefined;
  return row !== undefined && canonicalJson(JSON.parse(row.details)) === canonicalJson(JSON.parse(details));
}

/**
 * JSON text with object keys in sorted order, so equal data compares equal whatever order it was written in.
 * @param value - Parsed JSON.
 * @returns The canonical text.
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Records an event from the API: fills the id, time and source, validates, redacts and appends.
 * @param db - The open database.
 * @param input - The event.
 * @returns The id of the stored event.
 * @throws {ActivityError} When the event does not match the schema.
 */
export function recordEvent(db: Db, input: NewActivityEvent): string {
  const event: ActivityEvent = {
    id: input.id ?? randomUUID(),
    occurredAt: input.occurredAt ?? new Date().toISOString(),
    source: 'api',
    type: input.type,
    actor: input.actor,
    outcome: input.outcome,
    ...(input.serverId === undefined ? {} : { serverId: input.serverId }),
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    ...(input.details === undefined ? {} : { details: input.details }),
  };
  storeEvent(db, event);
  return event.id;
}

/** Filters for {@link listEvents}. */
export interface EventQuery {
  readonly serverId?: string;
  readonly type?: ActivityEventType;
  /** Return only events before this position in the list (paging backwards): pass the last event of the previous page. */
  readonly before?: { readonly occurredAt: string; readonly seq: number };
  readonly limit?: number;
}

/**
 * Reads events newest first by the time they occurred (`seq` breaks ties), not by when they were
 * stored, so an audit file ingested late still lists in the order the supervisor wrote it. Page
 * with `before`, the last event of the previous page.
 * @param db - The open database.
 * @param query - Optional filters; `limit` defaults to 100 and is capped at 500.
 * @returns The events.
 */
export function listEvents(db: Db, query: EventQuery = {}): StoredActivityEvent[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (query.serverId !== undefined) {
    where.push('server_id = ?');
    args.push(query.serverId);
  }
  if (query.type !== undefined) {
    where.push('type = ?');
    args.push(query.type);
  }
  if (query.before !== undefined) {
    const ms = Date.parse(query.before.occurredAt);
    if (!Number.isFinite(ms)) throw new ActivityError('cursor time is not a valid date');
    where.push('(occurred_ms, seq) < (?, ?)'); // a row-value comparison lets SQLite seek to the cursor instead of scanning newer rows
    args.push(ms, query.before.seq);
  }
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? 100), 1), 500);
  const sql = `SELECT * FROM activity_events ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY occurred_ms DESC, seq DESC LIMIT ?`;
  const rows = db.prepare(sql).all(...args, limit) as unknown as EventRow[];
  return rows.map(toEvent);
}

/**
 * Converts a row to an event.
 * @param row - The stored row.
 * @returns The event.
 */
function toEvent(row: EventRow): StoredActivityEvent {
  return {
    seq: row.seq,
    id: row.id,
    occurredAt: row.occurred_at,
    recordedAt: row.recorded_at,
    source: row.source,
    type: row.type,
    actor: {
      type: row.actor_type,
      ...(row.actor_id === null ? {} : { id: row.actor_id }),
      ...(row.via === null ? {} : { via: row.via }),
    },
    outcome: row.outcome,
    ...(row.server_id === null ? {} : { serverId: row.server_id }),
    ...(row.request_id === null ? {} : { requestId: row.request_id }),
    details: JSON.parse(row.details) as Record<string, unknown>,
  };
}
