import type { ActivityEvent } from '@gsm/contract';
import { confirmAuditLine, type Logger } from '@gsm/contract/runtime';
import type { OwedStore } from '../store/owed.ts';

/** What placing a line that no one will ask for again works with. */
interface TimeoutLinesDeps {
  readonly auditDir: string;
  readonly log: Logger;
  readonly owed: OwedStore | undefined;
  /** The keys `failing` counts. */
  readonly owing: Set<string>;
  readonly write: (event: ActivityEvent) => boolean;
}

/** The dependencies, with what is remembered of the lines. */
interface Lines extends TimeoutLinesDeps {
  /** Lines neither written nor kept. */
  readonly held: Map<string, ActivityEvent>;
  /** Held lines since written: their watcher may not have asked again yet. */
  readonly placed: Set<string>;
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

/**
 * Writes a held line. An earlier try may have left the whole line and then failed, so it is looked for
 * first.
 * @param lines - What it works with.
 * @param line - The line.
 * @returns False when it is still not written.
 */
function place(lines: Lines, line: ActivityEvent): boolean {
  try {
    if (!confirmAuditLine(lines.auditDir, line) && !lines.write(line)) return false;
  } catch {
    return false;
  }
  lines.held.delete(line.id);
  lines.owing.delete(line.id);
  lines.placed.add(line.id);
  return true;
}

/**
 * Tries every held line again.
 * @param lines - What it works with.
 */
function flush(lines: Lines): void {
  for (const line of lines.held.values()) place(lines, line);
}

/**
 * Whether a line of the same ID is in its month's file.
 * @param lines - What it works with.
 * @param line - The line.
 * @returns False also when the file cannot be read: writing it again adds no second event.
 */
function written(lines: Lines, line: ActivityEvent): boolean {
  try {
    return confirmAuditLine(lines.auditDir, line);
  } catch {
    return false;
  }
}

/**
 * Whether the line reached the file, now or since it was held.
 * @param lines - What it works with.
 * @param line - The line.
 * @param before - The line as it was held, if it is.
 * @returns False when it did not.
 */
function reached(lines: Lines, line: ActivityEvent, before: ActivityEvent | undefined): boolean {
  if (lines.placed.has(line.id)) return true;
  if (before !== undefined) return place(lines, before);
  // A supervisor that stopped before recording that it wrote the line finds it here.
  if (written(lines, line)) return true;
  if (!lines.write(line)) return false;
  flush(lines);
  return true;
}

/**
 * Writes a line that no one will ask for again, or keeps it, or holds it.
 * @param lines - What it works with.
 * @param line - The line.
 * @returns False when it is neither written nor kept.
 */
function add(lines: Lines, line: ActivityEvent): boolean {
  const before = lines.held.get(line.id);
  if (reached(lines, line, before)) return true;
  // There is nowhere to keep it, as in a sink that only writes.
  if (lines.owed === undefined) return false;
  const pending = before ?? line;
  lines.owing.add(pending.id);
  const kept = keep(lines.owed, pending, lines.log);
  if (kept) lines.held.delete(pending.id);
  else lines.held.set(pending.id, pending);
  return kept;
}

/** The lines no one will ask for again, as the audit sink uses them. */
interface TimeoutLineSink {
  /** False when the line is neither written nor kept. */
  readonly add: (line: ActivityEvent) => boolean;
  /** Tries every held line again. */
  readonly flush: () => void;
  /** An event is in the file by another path, such as a recovery: its watcher must not append it. */
  readonly seen: (event: ActivityEvent) => void;
}

/**
 * The lines no one will ask for again: those of missed deadlines and of the starts the supervisor makes
 * itself. One that can be neither written nor kept is held for as long as this
 * process runs, and tried again as it was, so that it is not written twice.
 * @param deps - What it works with.
 * @returns The sink of those lines.
 */
export function timeoutLines(deps: TimeoutLinesDeps): TimeoutLineSink {
  const lines: Lines = { ...deps, held: new Map(), placed: new Set() };
  return {
    add: (line) => add(lines, line),
    flush: () => { flush(lines); },
    seen: (event) => {
      if (event.details?.['timedOut'] === true) lines.placed.add(event.id);
    },
  };
}
