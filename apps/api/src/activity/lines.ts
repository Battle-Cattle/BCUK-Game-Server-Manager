import { isValidActivityEvent, type ActivityEvent } from '@gsm/contract';

/** The longest line kept for parsing. A longer one is rejected without being held in memory. */
const MAX_LINE_BYTES = 1024 * 1024;

/** Where a pass is in the lines of a file: the unfinished line so far, or skipping an oversize one. */
export interface LineState {
  parts: Buffer[];
  bytes: number;
  skipping: boolean;
}

/** Receives each complete line's original bytes, or undefined for a line over the limit. */
export type LineSink = (line: Buffer | undefined) => void;

/**
 * Starts the line state for one file.
 * @returns An empty state.
 */
export function newLineState(): LineState {
  return { parts: [], bytes: 0, skipping: false };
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
 */
function finishLine(state: LineState, last: Buffer, sink: LineSink): void {
  const length: number = last.length;
  const tooLong = state.skipping || state.bytes + length > MAX_LINE_BYTES;
  sink(tooLong ? undefined : Buffer.concat([...state.parts, last]));
  state.parts = [];
  state.bytes = 0;
  state.skipping = false;
}

/**
 * Feeds one chunk of bytes through the line state, sending each completed line to the sink.
 * @param state - The line state.
 * @param data - The chunk.
 * @param sink - Receives each complete line.
 */
export function feedLines(state: LineState, data: Buffer, sink: LineSink): void {
  let from = 0;
  for (let newline = data.indexOf(0x0a, from); newline !== -1; newline = data.indexOf(0x0a, from)) {
    finishLine(state, data.subarray(from, newline), sink);
    const next: number = newline;
    from = next + 1;
  }
  holdTail(state, data.subarray(from));
}
