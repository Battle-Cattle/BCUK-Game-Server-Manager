import type { ConsoleFilter } from '@gsm/contract';
import { MAX_LINE } from './lines.ts';

/** What takes the place of redacted output. */
export const REDACTED = '[redacted]';

/** Control characters that only move or ring: removed first, as a terminal acts on them even inside a sequence. */
const BARE_CONTROL = new RegExp(String.raw`(?![\t\u0007\u001B\u0080-\u009F])\p{Cc}`, 'gu');

/**
 * Whole terminal sequences, in their 7-bit and 8-bit forms: CSI; the string ones (OSC, DCS, SOS, PM, APC), to
 * their terminator or the end of the line; and any other escape with its intermediates, such as `ESC ( B`.
 */
const SEQUENCE = new RegExp(
  [
    String.raw`(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]`,
    String.raw`(?:\u001B[\]PX^_]|[\u0090\u0098\u009D-\u009F])[^\u0007\u001B\u009C]*(?:\u0007|\u009C|\u001B\\)?`,
    String.raw`\u001B[ -/]*[0-~]`,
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
function plain(text: string): string {
  return text.replace(BARE_CONTROL, '').replace(SEQUENCE, '').replace(CONTROL, '');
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
