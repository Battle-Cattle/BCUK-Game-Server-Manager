import type { ConsoleFilter } from '@gsm/contract';
import { MAX_LINE } from './lines.ts';

/** What takes the place of redacted output. */
export const REDACTED = '[redacted]';

/** Terminal escape sequences (CSI, OSC and two-character ones), then any other control character but tab. */
const UNPRINTABLE = new RegExp(String.raw`\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)?|[@-_])|(?!\t)\p{Cc}`, 'gu');

/**
 * A line as plain text. Colour codes could otherwise split a prefix and so defeat its rule.
 * @param text - Output or a rule's prefix.
 * @returns The text without escape sequences and control characters.
 */
function plain(text: string): string {
  return text.replace(UNPRINTABLE, '');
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
