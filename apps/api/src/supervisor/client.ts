import { setTimeout as sleep } from 'node:timers/promises';
import { FIELD_MINORS, isOperationAvailable, PROTOCOL_VERSION, stripNewerFields, type HealthReport, type OperationName } from '@gsm/contract';
import { send, type CallableOperation, type CallFailure, type CallResult } from './request.ts';
import { learn, note, noteSupport, type ConnectionState, type Session, type SupervisorClientOptions } from './session.ts';

export type { SupervisorClientOptions } from './session.ts';

/** Reads that change nothing, so sending one again is safe. Nothing else is ever retried. */
const RETRIED: ReadonlySet<OperationName> = new Set(['health', 'getState', 'listStates', 'getInactivityState', 'getJob']);

const DEFAULT_TIMEOUT_MS = 10_000;
/** The longest delay a Node timer holds. */
const MAX_TIMER_MS = 2_147_483_647;

/** The manager's side of the supervisor's local interface (ADR 0002 section 7). */
export interface SupervisorClient {
  /**
   * Sends one operation. It never rejects. It sends only what the supervisor's reported version declares,
   * reading `health` first when that version is not known. The request is never logged.
   * @param name - The operation.
   * @param request - The request as the contract defines it.
   * @returns The response body, or why there is none.
   */
  call(name: CallableOperation, request: Readonly<Record<string, unknown>>): Promise<CallResult>;
  /**
   * Whether an operation can be offered to a user: false once this supervisor has shown it lacks it.
   * True while nothing is known.
   * @param name - The operation.
   * @returns False for an operation the reported version does not declare, or one answered `not-implemented`.
   */
  offers(name: OperationName): boolean;
  /**
   * The supervisor's health, asked for now, for the API's health report.
   * @returns The connection state, with the supervisor's report or why there is none.
   */
  health(): Promise<{ readonly connection: ConnectionState; readonly report?: HealthReport; readonly failure?: CallFailure }>;
}

/**
 * Sends one request with the client's socket, secret and time limit.
 * @param session - The client's memory.
 * @param name - The operation.
 * @param prepare - Makes the request to send.
 * @returns The answer.
 */
function sendFor(session: Session, name: CallableOperation, prepare: () => unknown): Promise<CallResult> {
  const { socketPath, secret } = session.options;
  return send({ socketPath, secret, timeoutMs: session.limits.timeoutMs }, name, prepare);
}

/**
 * Sends one operation other than `health` and notes what its answer says.
 * @param session - The client's memory.
 * @param name - The operation.
 * @param prepare - Makes the request to send.
 * @returns The answer.
 */
async function operate(session: Session, name: CallableOperation, prepare: () => unknown): Promise<CallResult> {
  const sent = ++session.sent;
  const { peer } = session;
  const result = await sendFor(session, name, prepare);
  if (sent > session.settled) note(session, name, result, sent);
  // A health answer in between says nothing about which operations the same supervisor has.
  else if (peer === session.peer) noteSupport(session, name, result, sent);
  return result;
}

/**
 * Asks for `health`, which tells the supervisor's version.
 * @param session - The client's memory.
 * @returns The answer; `unsupported-version` when its major is not this contract's.
 */
async function probe(session: Session): Promise<CallResult> {
  const sent = ++session.sent;
  const result = await sendFor(session, 'health', () => ({}));
  // Probes count in the order they left, so a later one's answer replaces an earlier one's.
  const latest = sent > session.probed;
  if (latest) session.probed = sent;
  if (!result.ok) {
    if (latest) note(session, 'health', result, sent);
    return result;
  }
  const report = result.value as HealthReport;
  if (latest) {
    noteSupport(session, 'health', result, sent);
    learn(session, report, sent);
  }
  return report.protocol.major === PROTOCOL_VERSION.major ? result : { ok: false, problem: 'unsupported-version' };
}

/**
 * One attempt at an operation: learns the version if needed, then sends only what it declares.
 * @param session - The client's memory.
 * @param name - The operation.
 * @param request - The request.
 * @returns The answer.
 */
async function attempt(session: Session, name: CallableOperation, request: Readonly<Record<string, unknown>>): Promise<CallResult> {
  if (name === 'health') return probe(session);
  let { version } = session;
  if (version === undefined) {
    const health = await probe(session);
    if (!health.ok) return health;
    // A later probe's report stands; this one's is for when a concurrent failure has cleared it.
    version = session.version ?? (health.value as HealthReport).protocol;
    // A later probe may meanwhile have shown a supervisor this client must not send to.
    if (session.incompatible) return { ok: false, problem: 'unsupported-version' };
  }
  const { isAvailable = isOperationAvailable, fieldMinors = FIELD_MINORS } = session.options;
  if (!isAvailable(name, version)) return { ok: false, problem: 'unavailable' };
  return operate(session, name, () => stripNewerFields(name, request, version, fieldMinors));
}

/**
 * Whether a failure may pass by itself.
 * @param result - The answer.
 * @returns True for a lost connection, a timeout or a busy supervisor.
 */
function passing(result: CallResult): boolean {
  if (result.ok) return false;
  if (result.problem === 'refused') return result.code === 'busy' || result.code === 'timeout';
  return result.problem === 'unreachable' || result.problem === 'timeout';
}

/**
 * Sends an operation, sending a read again while it fails in a passing way.
 * @param session - The client's memory.
 * @param name - The operation.
 * @param request - The request.
 * @returns The last answer.
 */
async function call(session: Session, name: CallableOperation, request: Readonly<Record<string, unknown>>): Promise<CallResult> {
  const { retries, retryDelayMs } = session.limits;
  let left = RETRIED.has(name) ? retries : 0;
  let result = await attempt(session, name, request);
  while (left > 0 && passing(result)) {
    left -= 1;
    await sleep(retryDelayMs);
    result = await attempt(session, name, request);
  }
  return result;
}

/**
 * Checks a limit is a whole number in range.
 * @param name - The option.
 * @param value - Its value.
 * @param min - The least allowed.
 * @param max - The most allowed.
 * @returns The value.
 * @throws {RangeError} When it is not.
 */
function whole(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`${name} is out of range`);
  return value;
}

/**
 * A client for the supervisor's Unix socket. It connects when first used.
 * @param options - The socket, the bearer secret, the logger and the limits.
 * @returns The client.
 * @throws {RangeError} When `timeoutMs`, `retries` or `retryDelayMs` is not a usable whole number.
 */
export function createSupervisorClient(options: SupervisorClientOptions): SupervisorClient {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, retries = 2, retryDelayMs = 200 } = options;
  const limits = {
    timeoutMs: whole('timeoutMs', timeoutMs, 1, MAX_TIMER_MS),
    retries: whole('retries', retries, 0, Number.MAX_SAFE_INTEGER),
    retryDelayMs: whole('retryDelayMs', retryDelayMs, 0, MAX_TIMER_MS),
  };
  const session: Session = { options, limits, sent: 0, probed: 0, settled: 0, peer: 0, state: 'disconnected', incompatible: false, judged: 0, version: undefined, uptimeSeconds: 0, missing: new Set(), answered: new Map() };
  const { isAvailable = isOperationAvailable } = options;
  return {
    call: (name, request) => call(session, name, request),
    offers: (name) => !session.incompatible && !session.missing.has(name) && (session.version === undefined || isAvailable(name, session.version)),
    health: async () => {
      const result = await call(session, 'health', {});
      if (result.ok) return { connection: session.state, report: result.value as HealthReport };
      const failure: CallFailure = result.problem === 'refused' ? { problem: result.problem, code: result.code } : { problem: result.problem };
      return { connection: session.state, failure };
    },
  };
}
