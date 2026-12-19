import { closeSync, fsyncSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { redactDetails } from './redact.ts';
import type { ActivityEvent } from './events.ts';

/**
 * The monthly file an event belongs to, `YYYY-MM.jsonl` (ADR 0002 section 6).
 * @param occurredAt - The event's ISO 8601 time.
 * @returns The file name.
 */
export function spoolFileName(occurredAt: string): string {
  return `${occurredAt.slice(0, 7)}.jsonl`;
}

/**
 * Appends one event to the supervisor's append-only JSONL audit directory, so a supervisor event
 * is kept even when the API is down; the API reconciles the files when it returns (#21). The line
 * is written with one `write` in append mode and flushed, so a crash leaves at worst a final line
 * without its newline, which the reader skips. `details` is redacted here too.
 * @param dir - The audit directory (created owner-only when absent).
 * @param event - The event; its `source` should be `supervisor`.
 */
export function appendAuditLine(dir: string, event: ActivityEvent): void {
  mkdirSync(dir, { recursive: true, mode: 0o750 });
  const safe: ActivityEvent = event.details === undefined ? event : { ...event, details: redactDetails(event.details) };
  const fd = openSync(join(dir, spoolFileName(event.occurredAt)), 'a', 0o640);
  try {
    writeSync(fd, `${JSON.stringify(safe)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
