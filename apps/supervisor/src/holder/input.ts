import type { Writable } from 'node:stream';
import type { ConsoleFilter } from '@gsm/contract';
import { MAX_LINE } from './lines.ts';

/** How much input may wait for a game that is not reading it. */
const MAX_WAITING_BYTES = 64 * 1024;

/** A line break would be a second command, and other control characters edit what a terminal reads. */
const CONTROL = /(?!\t)\p{Cc}/u;

/** What became of a line of input: `closed` and `busy` when the game has closed its input or is not reading it. */
export type Sent = 'sent' | 'refused' | 'closed' | 'busy';

/**
 * Text as it is compared: without differences in case, spacing or invisible characters that a game may ignore,
 * so they cannot pass a rule.
 * @param text - Input or a rule's text.
 * @returns The text in the compared form.
 */
function compared(text: string): string {
  return text.replace(/\p{Cf}/gu, '').replace(/\s+/gu, ' ').trimStart().toLowerCase();
}

/**
 * Whether the registered input filter refuses a line (ADR 0005 section 5).
 * @param line - What is to be typed.
 * @param rules - The registered rules.
 * @returns True when it must not reach the game.
 */
function isRefused(line: string, rules: ConsoleFilter['refuseInput']): boolean {
  if (line.length > MAX_LINE || CONTROL.test(line)) return true;
  const typed = compared(line);
  return rules.some(({ match, text }) => {
    const rule = compared(text);
    // A command typed with nothing after it is refused by the rule for it with arguments.
    return typed.trimEnd() === rule.trimEnd() || (match !== 'exact' && typed.startsWith(rule));
  });
}

/**
 * The one way console input reaches a game: each line passes the filter first.
 * @param stdin - The game's input, which the holder owns.
 * @param rules - The registered rules.
 * @returns Sends one line, without its newline.
 */
export function consoleInput(stdin: Writable | null | undefined, rules: ConsoleFilter['refuseInput']): (line: string) => Sent {
  return (line) => {
    if (isRefused(line, rules)) return 'refused';
    if (!stdin?.writable) return 'closed';
    if (stdin.writableLength > MAX_WAITING_BYTES) return 'busy';
    stdin.write(`${line}\n`);
    return 'sent';
  };
}
