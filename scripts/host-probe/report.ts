// Runs the checks and prints pass, fail or not run for each. No host access here, so it is tested.

type Status = 'PASS' | 'FAIL' | 'NOT RUN';

/** Thrown by a check that cannot be carried out on this machine or in this mode. */
export class NotRun extends Error {}

/** Adds a line of evidence under a check's result. */
export type Note = (line: string) => void;

export interface Check {
  readonly id: string;
  readonly title: string;
  /** What ADR 0002 section 12 says to do if it fails. */
  readonly fallback: string;
  /** Returns when the check passes; throws `NotRun`, or any other error to fail. */
  readonly run: (note: Note) => Promise<void>;
}

interface Result {
  readonly id: string;
  readonly title: string;
  readonly status: Status;
  readonly lines: readonly string[];
}

export interface Host {
  /** Creates what the checks share. */
  readonly setUp: () => Promise<void>;
  /**
   * Removes everything, also after a partial set-up. Returns what it could not remove, or
   * undefined when this run made nothing, so there is nothing of its own to remove.
   */
  readonly tearDown: () => Promise<string[] | undefined>;
}

/**
 * What a clean-up did, as printed.
 * @param left - What `tearDown` returned.
 * @returns The line.
 */
export function cleanedUp(left: string[] | undefined): string {
  if (left === undefined) return 'Nothing was removed: this run had made nothing.';
  return left.length === 0 ? 'Cleaned up.' : `NOT CLEANED UP:\n  ${left.join('\n  ')}`;
}

/**
 * A condition a check needs.
 * @param condition - What must hold.
 * @param message - Said when it does not.
 * @throws {Error} When the condition is false.
 */
export function need(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/**
 * The text of anything thrown.
 * @param error - What was thrown.
 * @returns Its message.
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One result as printed.
 * @param result - The result.
 * @returns The status line with its evidence below.
 */
function format(result: Result): string {
  return [`${result.status.padEnd(7)} ${result.id}  ${result.title}`, ...result.lines.map((line) => `          ${line}`)].join('\n');
}

/**
 * Runs one check.
 * @param check - The check.
 * @returns Its result; it never throws.
 */
async function runCheck(check: Check): Promise<Result> {
  const lines: string[] = [];
  const result = (status: Status): Result => ({ id: check.id, title: check.title, status, lines });
  try {
    await check.run((line) => lines.push(line));
    return result('PASS');
  } catch (error) {
    lines.push(messageOf(error));
    if (error instanceof NotRun) return result('NOT RUN');
    lines.push(`If it fails: ${check.fallback}`);
    return result('FAIL');
  }
}

/**
 * Sets the host up, runs every check and tears the host down whatever happened.
 * @param checks - The checks, in order.
 * @param host - Set-up and tear-down.
 * @param print - Where the report goes.
 * @returns True when nothing failed and everything was removed.
 */
export async function runAll(checks: readonly Check[], host: Host, print: (text: string) => void): Promise<boolean> {
  let ok = true;
  try {
    await host.setUp();
    for (const check of checks) {
      const result = await runCheck(check);
      ok &&= result.status !== 'FAIL';
      print(format(result));
    }
  } catch (error) {
    ok = false;
    print(`Set-up failed: ${messageOf(error)}`);
    for (const check of checks) print(format({ id: check.id, title: check.title, status: 'NOT RUN', lines: [] }));
  } finally {
    const left = await host.tearDown();
    ok &&= (left?.length ?? 0) === 0;
    print(cleanedUp(left));
  }
  return ok;
}
