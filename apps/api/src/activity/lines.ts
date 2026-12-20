import { isValidActivityEvent, type ActivityEvent } from '@gsm/contract';

/** The longest line kept for parsing. A longer one is rejected without being held in memory. */
const MAX_LINE_BYTES = 1024 * 1024;

/** Where a pass is in the lines of a file: the unfinished line so far, or skipping an oversize one. */
export interface LineState {
  parts: Buffer[];
  bytes: number;
  skipping: boolean;
  /** Bytes of the current line seen so far, whatever was kept, so an oversize line still has a length. */
  seen: number;
  /** Bytes consumed by complete lines (each with its newline) since the state started. */
  consumed: number;
  /** Where the line last handed to the sink began (what `consumed` was before it), counted the same way. */
  lineStart: number;
}

/**
 * Receives each complete line's original bytes, or undefined for a line over the limit, and the
 * offset just after its newline, counted from where this state started. Return false to stop.
 */
export type LineSink = (line: Buffer | undefined, end: number) => boolean;

/**
 * Starts the line state for one file.
 * @returns An empty state.
 */
export function newLineState(): LineState {
  return { parts: [], bytes: 0, skipping: false, seen: 0, consumed: 0, lineStart: 0 };
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Parses one line into an event, forcing the source to `supervisor` so a line cannot claim to be the API's.
 * Bytes that are not valid UTF-8 are refused rather than repaired, so a refused line can be kept exactly.
 * @param line - The bytes of one JSON line.
 * @returns The event, or undefined when it is not valid.
 */
export function parseLine(line: Buffer): ActivityEvent | undefined {
  try {
    const parsed: unknown = JSON.parse(STRICT_UTF8.decode(line));
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const candidate = { ...(parsed as Record<string, unknown>), source: 'supervisor' };
    return isValidActivityEvent(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Keeps the end of a chunk that has no newline yet, unless the line is already too long.
 * @param state - The line state.
 * @param tail - The bytes after the last newline in the chunk.
 */
function holdTail(state: LineState, tail: Buffer): void {
  const length: number = tail.length;
  state.seen += length;
  if (state.skipping || length === 0) return;
  if (state.bytes + length > MAX_LINE_BYTES) {
    state.parts = [];
    state.bytes = 0;
    state.skipping = true;
    return;
  }
  state.parts.push(Buffer.from(tail)); // a copy: the read buffer is reused
  state.bytes += length;
}

/**
 * Finishes the current line with the bytes up to a newline.
 * @param state - The line state.
 * @param last - The line's final piece, without the newline.
 * @param sink - Receives the line.
 * @returns False when the sink asked to stop.
 */
function finishLine(state: LineState, last: Buffer, sink: LineSink): boolean {
  const length: number = last.length;
  const tooLong = state.skipping || state.bytes + length > MAX_LINE_BYTES;
  state.lineStart = state.consumed;
  state.consumed += state.seen + length + 1;
  const line = tooLong ? undefined : Buffer.concat([...state.parts, last]);
  state.parts = [];
  state.bytes = 0;
  state.skipping = false;
  state.seen = 0;
  return sink(line, state.consumed);
}

/**
 * Feeds one chunk of bytes through the line state, sending each completed line to the sink.
 * @param state - The line state.
 * @param data - The chunk.
 * @param sink - Receives each complete line.
 * @returns False when the sink asked to stop, so the rest of the chunk was not read.
 */
export function feedLines(state: LineState, data: Buffer, sink: LineSink): boolean {
  let from = 0;
  for (let newline = data.indexOf(0x0a, from); newline !== -1; newline = data.indexOf(0x0a, from)) {
    if (!finishLine(state, data.subarray(from, newline), sink)) return false;
    const next: number = newline;
    from = next + 1;
  }
  holdTail(state, data.subarray(from));
  return true;
}
