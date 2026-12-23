import { setTimeout as sleep } from 'node:timers/promises';
import {
  ErrorResponseSchema,
  FIELD_MINORS,
  formatProtocol,
  isOperationAvailable,
  isValidResponse,
  OPERATIONS,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  stripNewerFields,
  type ErrorCode,
  type FieldMinors,
  type HealthReport,
  type OperationName,
  type ProtocolVersion,
} from '@gsm/contract';
import type { Logger, Secret } from '@gsm/contract/runtime';
import Value from 'typebox/value';
import { exchange, type Exchange, type TransportProblem } from './transport.ts';

/** The operations answered with one body. The streaming ones arrive with the supervisor's handlers for them. */
type CallableOperation = Exclude<OperationName, 'streamEvents' | 'streamConsole' | 'streamJob'>;

/** Reads that change nothing, so sending one again is safe. Nothing else is ever retried. */
const RETRIED: ReadonlySet<OperationName> = new Set(['health', 'getState', 'listStates', 'getInactivityState', 'getJob']);

const DEFAULT_TIMEOUT_MS = 10_000;
/** The longest delay a Node timer holds. */
const MAX_TIMER_MS = 2_147_483_647;

/** What the client knows about the supervisor. */
type ConnectionState = 'disconnected' | 'connected' | 'reconnecting' | 'refused-version';

/**
 * Why a call has no result. `unavailable` means this supervisor does not do the operation, which is not
 * a fault. `invalid-request` means the request could not be written as JSON, so nothing was sent. `refused` carries the supervisor's error code. After `unreachable`, `timeout` or
 * `invalid-response`, a request that changes something may or may not have been applied.
 */
type CallFailure =
  | { readonly problem: 'unavailable' | 'unsupported-version' | 'invalid-request' | TransportProblem }
  | { readonly problem: 'refused'; readonly code: ErrorCode };

/** The answer to a call. */
type CallResult = { readonly ok: true; readonly value: unknown } | ({ readonly ok: false } & CallFailure);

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

/** What one client remembers between calls. */
interface Session {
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
  /** The version the supervisor last reported; unset after any sign that it may have changed. */
  version: ProtocolVersion | undefined;
  /** The uptime the last `health` answer reported: a smaller one shows a restart. */
  uptimeSeconds: number;
  /** Operations answered `not-implemented` by the supervisor as it is now known. */
  readonly missing: Set<OperationName>;
}

/**
 * Records the connection state, logging a change once. Nothing from a request is logged.
 * @param session - The client's memory.
 * @param state - The new state.
 */
function move(session: Session, state: ConnectionState): void {
  if (session.state === state) return;
  session.state = state;
  session.options.log.info({ connection: state }, 'supervisor connection changed');
}

/**
 * The failure a supervisor's error code means.
 * @param code - The error code.
 * @returns The failure.
 */
function failureOf(code: ErrorCode): CallResult {
  if (code === 'not-implemented') return { ok: false, problem: 'unavailable' };
  if (code === 'unsupported-version') return { ok: false, problem: code };
  return { ok: false, problem: 'refused', code };
}

/**
 * Reads an exchange against the contract. It changes nothing.
 * @param name - The operation.
 * @param answer - What came back.
 * @returns The result.
 */
function read(name: CallableOperation, answer: Exchange): CallResult {
  if ('problem' in answer) return { ok: false, problem: answer.problem };
  const ok = answer.status === 200;
  // A newer minor may add response fields (ADR 0002 section 7): drop those this contract does not know.
  const body = Value.Clean(ok ? OPERATIONS[name].response : ErrorResponseSchema, answer.body);
  if (ok && isValidResponse(name, body)) return { ok, value: body };
  return !ok && Value.Check(ErrorResponseSchema, body) ? failureOf(body.error.code) : { ok: false, problem: 'invalid-response' };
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
 * Notes whether an answer shows that the supervisor does an operation.
 * @param session - The client's memory.
 * @param name - The operation.
 * @param result - The answer.
 */
function noteSupport(session: Session, name: OperationName, result: CallResult): void {
  if (result.ok) session.missing.delete(name);
  else if (result.problem === 'unavailable') session.missing.add(name);
}

/**
 * Notes what an answer says about the supervisor.
 * @param session - The client's memory.
 * @param name - The operation.
 * @param result - The answer.
 */
function note(session: Session, name: OperationName, result: CallResult): void {
  noteSupport(session, name, result);
  // A request that could not be written never left, so it says nothing about the supervisor.
  if (result.ok || result.problem === 'unavailable' || result.problem === 'invalid-request') return;
  if (result.problem === 'refused') {
    noteRefusal(session, result.code);
  } else {
    session.version = undefined;
    if (result.problem === 'unsupported-version') move(session, 'refused-version');
    else if (session.state !== 'disconnected') move(session, 'reconnecting');
  }
}

/**
 * Writes a request as JSON.
 * @param request - The request.
 * @returns The text, or `undefined` for a value JSON cannot hold.
 */
function encode(request: Readonly<Record<string, unknown>>): string | undefined {
  try {
    return JSON.stringify(request);
  } catch {
    return undefined;
  }
}

/**
 * Sends one request once and reads the answer against the contract. It changes nothing the client knows.
 * @param session - The client's memory.
 * @param name - The operation.
 * @param request - The request.
 * @returns The answer.
 */
async function send(session: Session, name: CallableOperation, request: Readonly<Record<string, unknown>>): Promise<CallResult> {
  const { socketPath, secret } = session.options;
  const { timeoutMs } = session.limits;
  const headers = {
    authorization: `Bearer ${secret.reveal()}`,
    'content-type': 'application/json',
    [PROTOCOL_HEADER]: formatProtocol(PROTOCOL_VERSION),
  };
  const body = encode(request);
  if (body === undefined) return { ok: false, problem: 'invalid-request' };
  return read(name, await exchange({ socketPath, path: `/v1/${name}`, headers, body, timeoutMs }));
}

/**
 * Sends one operation other than `health` and notes what its answer says.
 * @param session - The client's memory.
 * @param name - The operation.
 * @param request - The request.
 * @returns The answer.
 */
async function operate(session: Session, name: CallableOperation, request: Readonly<Record<string, unknown>>): Promise<CallResult> {
  const sent = ++session.sent;
  const { peer } = session;
  const result = await send(session, name, request);
  if (sent > session.settled) note(session, name, result);
  // A health answer in between says nothing about which operations the same supervisor has.
  else if (peer === session.peer) noteSupport(session, name, result);
  return result;
}

/**
 * Records what a successful `health` answer says.
 * @param session - The client's memory.
 * @param report - The answer.
 */
function learn(session: Session, report: HealthReport): void {
  const { protocol, uptimeSeconds } = report;
  // `health` does not say which operations are implemented, so forget them only when the supervisor may have changed.
  const unchanged = session.version?.minor === protocol.minor && uptimeSeconds >= session.uptimeSeconds;
  if (!unchanged) {
    session.missing.clear();
    session.peer += 1;
  }
  session.uptimeSeconds = uptimeSeconds;
  session.settled = session.sent;
  if (protocol.major !== PROTOCOL_VERSION.major) {
    session.version = undefined;
    move(session, 'refused-version');
  } else {
    session.version = protocol;
    move(session, 'connected');
  }
}

/**
 * Asks for `health`, which tells the supervisor's version.
 * @param session - The client's memory.
 * @returns The answer; `unsupported-version` when its major is not this contract's.
 */
async function probe(session: Session): Promise<CallResult> {
  const sent = ++session.sent;
  const result = await send(session, 'health', {});
  // Probes count in the order they left, so a later one's answer replaces an earlier one's.
  const latest = sent > session.probed;
  if (latest) session.probed = sent;
  if (!result.ok) {
    if (latest) note(session, 'health', result);
    return result;
  }
  const report = result.value as HealthReport;
  if (latest) learn(session, report);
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
    // Taken from the answer: a concurrent failure may already have cleared the session's.
    version = (health.value as HealthReport).protocol;
  }
  const { isAvailable = isOperationAvailable, fieldMinors = FIELD_MINORS } = session.options;
  if (!isAvailable(name, version)) return { ok: false, problem: 'unavailable' };
  return operate(session, name, stripNewerFields(name, request, version, fieldMinors));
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
  const session: Session = { options, limits, sent: 0, probed: 0, settled: 0, peer: 0, state: 'disconnected', version: undefined, uptimeSeconds: 0, missing: new Set() };
  const { isAvailable = isOperationAvailable } = options;
  return {
    call: (name, request) => call(session, name, request),
    offers: (name) => session.state !== 'refused-version' && !session.missing.has(name) && (session.version === undefined || isAvailable(name, session.version)),
    health: async () => {
      const result = await call(session, 'health', {});
      if (result.ok) return { connection: session.state, report: result.value as HealthReport };
      const failure: CallFailure = result.problem === 'refused' ? { problem: result.problem, code: result.code } : { problem: result.problem };
      return { connection: session.state, failure };
    },
  };
}
