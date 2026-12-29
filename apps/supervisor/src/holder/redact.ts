import type { ConsoleFilter } from '@gsm/contract';
import { MAX_LINE } from './lines.ts';

/** What takes the place of redacted output. */
export const REDACTED = '[redacted]';

/**
 * Control characters that a terminal acts on even inside a sequence, without ending it: removed first. Kept are
 * those that start a sequence or end one (BEL, ESC, CAN, SUB and the 8-bit introducers).
 */
const BARE_CONTROL = new RegExp(String.raw`(?![\t\u0007\u0018\u001A\u001B\u0090\u0098\u009B-\u009F])\p{Cc}`, 'gu');

/**
 * Terminal sequences, in their 7-bit and 8-bit forms: CSI; the string ones (OSC, DCS, SOS, PM, APC), to their
 * terminator or the end of the line; and any other escape with its intermediates, such as `ESC ( B`. BEL ends
 * only an OSC. An unfinished sequence is removed too, as the next ESC drops it.
 */
const SEQUENCE = new RegExp(
  [
    String.raw`(?:\u001B\u0007*\[|\u009B)[ -?\u0007]*[@-~]?`,
    // Only OSC also ends at BEL (xterm); the other strings keep it and end at ST.
    String.raw`(?:\u001B\u0007*\]|\u009D)[^\u0007\u0018\u001A\u001B\u009C]*(?:\u0007|\u009C|\u001B\\)?`,
    String.raw`(?:\u001B\u0007*[PX^_]|[\u0090\u0098\u009E\u009F])[^\u0018\u001A\u001B\u009C]*(?:\u009C|\u001B\\)?`,
    String.raw`\u001B[ -/\u0007]*[0-~]?`,
  ].join('|'),
  'gu',
);

/** What is left of them, tab excepted. */
const CONTROL = /(?!\t)\p{Cc}/gu;

/**
 * A line as plain text. Colour codes and other sequences could otherwise split a prefix and so defeat its rule.
 * @param text - Output or a rule's prefix.
 * @returns The text without escape sequences and control characters.
 */
export function plain(text: string): string {
  return text.replace(BARE_CONTROL, '').replace(SEQUENCE, '').replace(CONTROL, '');
}

/** The longest unfinished sequence held as it is; of a longer one, how it starts and ends is enough. */
const HELD_SEQUENCE = 8;

const LEADING_BEL = new RegExp(String.raw`^\u0007+`, 'u');

/**
 * Keeps what decides how a sequence goes on, not what is in it.
 * @param sequence - A sequence that output so far ends in.
 * @returns It, or a short one that means the same.
 */
function shortened(sequence: string): string {
  // A BEL between ESC and what follows it changes nothing.
  const bare = sequence.startsWith('\u001B') ? `\u001B${sequence.slice(1).replace(LEADING_BEL, '')}` : sequence;
  if (bare.length <= HELD_SEQUENCE) return bare;
  return `${bare.slice(0, bare.startsWith('\u001B') ? 2 : 1)}${bare.slice(-2)}`;
}

/**
 * `plain` for text that arrives in pieces, where a sequence may be split between them.
 * @returns What takes each piece and gives the plain text it adds.
 */
export function plainPieces(): (piece: string) => string {
  let open = '';
  return (piece) => {
    const text = open + piece.replace(BARE_CONTROL, '');
    const last = [...text.matchAll(SEQUENCE)].at(-1);
    // A sequence the text ends in may go on in the next piece.
    const cut = last !== undefined && last.index + last[0].length === text.length ? last.index : text.length;
    open = shortened(text.slice(cut));
    return text.slice(0, cut).replace(SEQUENCE, '').replace(CONTROL, '');
  };
}

/**
 * Applies the registered output redaction to one line: everything after the first place any rule's prefix
 * ends is replaced (ADR 0005 section 5), for example a pending device-login code.
 * @param line - A line of output.
 * @param rules - The registered rules.
 * @returns The line as plain text, safe to store and stream.
 */
export function redactLine(line: string, rules: ConsoleFilter['redactOutput']): string {
  const text = plain(line);
  let cut = Number.POSITIVE_INFINITY;
  for (const { afterPrefix } of rules) {
    const prefix = plain(afterPrefix);
    const at = text.indexOf(prefix);
    if (at >= 0) cut = Math.min(cut, at + prefix.length);
  }
  if (cut >= text.length) return text;
  return `${text.slice(0, Math.min(cut, MAX_LINE - REDACTED.length))}${REDACTED}`;
}
