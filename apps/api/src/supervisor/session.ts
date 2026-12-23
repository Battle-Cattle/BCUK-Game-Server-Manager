import { PROTOCOL_VERSION, type ErrorCode, type FieldMinors, type HealthReport, type OperationName, type ProtocolVersion } from '@gsm/contract';
import type { Logger, Secret } from '@gsm/contract/runtime';
import type { CallResult } from './request.ts';

/** What the client knows about the supervisor. */
export type ConnectionState = 'disconnected' | 'connected' | 'reconnecting' | 'refused-version';

/** How to reach the supervisor. */
export interface SupervisorClientOptions {
  readonly socketPath: string;
  readonly secret: Secret;
  readonly log: Logger;
  /** The time allowed for one request. */
  readonly timeoutMs?: number;
  /** How often a read is sent again after a passing failure. */
  readonly retries?: number;
  /** The pause before a read is sent again. */
  readonly retryDelayMs?: number;
  /** Which minor added an operation or a field; the contract's own tables unless a test sets them. */
  readonly isAvailable?: (name: OperationName, supervisor: ProtocolVersion) => boolean;
  readonly fieldMinors?: FieldMinors;
}

/** What one client remembers between calls. */
export interface Session {
  readonly options: SupervisorClientOptions;
  /** The validated time allowed for one request, repeats of a read and the pause before them. */
  readonly limits: { readonly timeoutMs: number; readonly retries: number; readonly retryDelayMs: number };
  /** The number of the latest request sent; requests are numbered in the order they leave. */
  sent: number;
  /** The latest `health` request whose answer was taken: an earlier one's cannot replace it. */
  probed: number;
  /** Other requests up to this number left before the latest successful `health` answered: their answers are old. */
  settled: number;
  /** Counts the times the supervisor may have changed. */
  peer: number;
  state: ConnectionState;
  /** Another major was seen and no compatible answer since. A failed probe does not lift it. */
  incompatible: boolean;
  /** The latest request sent whose answer showed whether the majors match; an earlier one cannot overrule it. */
  judged: number;
  /** The version the supervisor last reported; unset after any sign that it may have changed. */
  version: ProtocolVersion | undefined;
  /** The uptime the last `health` answer reported: a smaller one shows a restart. */
  uptimeSeconds: number;
  /** Operations answered `not-implemented` by the supervisor as it is now known. */
  readonly missing: Set<OperationName>;
  /** For each operation, the latest request sent whose answer said whether the supervisor does it. */
  readonly answered: Map<OperationName, number>;
}

/**
 * Records the connection state, logging a change once. Nothing from a request is logged.
 * @param session - The client's memory.
 * @param state - The new state.
 */
function move(session: Session, state: ConnectionState): void {
  if (state === 'refused-version') session.incompatible = true;
  else if (state === 'connected') session.incompatible = false;
  if (session.state === state) return;
  session.state = state;
  session.options.log.info({ connection: state }, 'supervisor connection changed');
}

/**
 * Takes an answer's say on whether the majors match, unless a request sent later has already had its say.
 * @param session - The client's memory.
 * @param sent - The number of the request answered.
 * @returns True when this answer's say stands.
 */
function judge(session: Session, sent: number): boolean {
  if (sent < session.judged) return false;
  session.judged = sent;
  return true;
}

/**
 * Notes what a refusal says about the supervisor.
 * @param session - The client's memory.
 * @param code - The supervisor's error code.
 */
function noteRefusal(session: Session, code: ErrorCode): void {
  // The first two can mean the supervisor was replaced by an older one: read its version again.
  if (code === 'bad-request' || code === 'unknown-operation' || code === 'unauthorized') session.version = undefined;
  if (code === 'unauthorized') move(session, 'disconnected');
}

/**
 * Notes whether an answer shows that the supervisor does an operation. Of two such answers the one to
 * the request sent later stands, whichever arrives first.
 * @param session - The client's memory.
 * @param name - The operation.
 * @param result - The answer.
 * @param sent - The number of the request it answers.
 */
export function noteSupport(session: Session, name: OperationName, result: CallResult, sent: number): void {
  if (!result.ok && result.problem !== 'unavailable') return;
  if (sent < (session.answered.get(name) ?? 0)) return;
  session.answered.set(name, sent);
  if (result.ok) session.missing.delete(name);
  else session.missing.add(name);
}

/**
 * Notes what an answer says about the supervisor.
 * @param session - The client's memory.
 * @param name - The operation.
 * @param result - The answer.
 * @param sent - The number of the request it answers.
 */
export function note(session: Session, name: OperationName, result: CallResult, sent: number): void {
  noteSupport(session, name, result, sent);
  // A request that could not be written never left, so it says nothing about the supervisor.
  // A success for a request sent after the refused one shows the majors do match.
  if (result.ok && judge(session, sent) && session.incompatible) move(session, 'connected');
  if (result.ok || result.problem === 'unavailable' || result.problem === 'invalid-request') return;
  if (result.problem === 'refused') {
    noteRefusal(session, result.code);
  } else {
    session.version = undefined;
    if (result.problem === 'unsupported-version') {
      if (judge(session, sent)) move(session, 'refused-version');
    } else if (session.state !== 'disconnected') move(session, 'reconnecting');
  }
}

/**
 * Records what a successful `health` answer says.
 * @param session - The client's memory.
 * @param report - The answer.
 * @param sent - The number of the request it answers.
 */
export function learn(session: Session, report: HealthReport, sent: number): void {
  const { protocol, uptimeSeconds } = report;
  // `health` does not say which operations are implemented, so forget them only when the supervisor may have changed.
  const unchanged = session.version?.minor === protocol.minor && uptimeSeconds >= session.uptimeSeconds;
  if (!unchanged) {
    session.missing.clear();
    session.peer += 1;
  }
  session.uptimeSeconds = uptimeSeconds;
  session.settled = session.sent;
  if (!judge(session, sent)) return;
  if (protocol.major !== PROTOCOL_VERSION.major) {
    session.version = undefined;
    move(session, 'refused-version');
  } else {
    // A copy: the report goes to the caller, who must not be able to change what is remembered.
    session.version = { ...protocol };
    move(session, 'connected');
  }
}
