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
import { exchange, type TransportProblem } from './transport.ts';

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
 * a fault. `refused` carries the supervisor's error code. After `unreachable`, `timeout` or
 * `invalid-response`, a request that changes something may or may not have been applied.
 */
type CallFailure =
  | { readonly problem: 'unavailable' | 'unsupported-version' | TransportProblem }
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
   * @returns The connection state and, when the supervisor answered, its report.
   */
  health(): Promise<{ readonly connection: ConnectionState; readonly report?: HealthReport }>;
}

/** What one client remembers between calls. */
interface Session {
  readonly options: SupervisorClientOptions;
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
 * Turns an error answer into a failure, noting what it says about the supervisor.
 * @param session - The client's memory.
 * @param name - The operation.
 * @param code - The supervisor's error code.
 * @returns The failure.
 */
function refusal(session: Session, name: OperationName, code: ErrorCode): CallResult {
  if (code === 'not-implemented') {
    session.missing.add(name);
    return { ok: false, problem: 'unavailable' };
  }
  if (code === 'unsupported-version') {
    session.version = undefined;
    move(session, 'refused-version');
    return { ok: false, problem: 'unsupported-version' };
  }
  // Either can mean the supervisor was replaced by an older one: read its version again.
  if (code === 'bad-request' || code === 'unknown-operation') session.version = undefined;
  return { ok: false, problem: 'refused', code };
}

/**
 * Records that no usable answer came back.
 * @param session - The client's memory.
 * @param problem - Why.
 * @returns The failure.
 */
function lost(session: Session, problem: TransportProblem): CallResult {
  session.version = undefined;
  if (session.state !== 'disconnected') move(session, 'reconnecting');
  return { ok: false, problem };
}

/**
 * Sends one request once and reads the answer against the contract.
 * @param session - The client's memory.
 * @param name - The operation.
 * @param request - The request.
 * @returns The answer.
 */
async function send(session: Session, name: CallableOperation, request: Readonly<Record<string, unknown>>): Promise<CallResult> {
  const { socketPath, secret, timeoutMs = DEFAULT_TIMEOUT_MS } = session.options;
  const headers = {
    authorization: `Bearer ${secret.reveal()}`,
    'content-type': 'application/json',
    [PROTOCOL_HEADER]: formatProtocol(PROTOCOL_VERSION),
  };
  const answer = await exchange({ socketPath, path: `/v1/${name}`, headers, body: JSON.stringify(request), timeoutMs });
  if ('problem' in answer) return lost(session, answer.problem);
  if (answer.status === 200) {
    // A newer minor may add response fields (ADR 0002 section 7): drop those this contract does not know.
    const value = Value.Clean(OPERATIONS[name].response, answer.body);
    if (isValidResponse(name, value)) return { ok: true, value };
  }
  if (answer.status !== 200 && Value.Check(ErrorResponseSchema, answer.body)) return refusal(session, name, answer.body.error.code);
  return lost(session, 'invalid-response');
}

/**
 * Asks for `health`, which tells the supervisor's version.
 * @param session - The client's memory.
 * @returns The answer; `unsupported-version` when its major is not this contract's.
 */
async function probe(session: Session): Promise<CallResult> {
  const result = await send(session, 'health', {});
  if (!result.ok) return result;
  const { protocol, uptimeSeconds } = result.value as HealthReport;
  // `health` does not say which operations are implemented, so forget them only when the supervisor may have changed.
  const unchanged = session.version?.minor === protocol.minor && uptimeSeconds >= session.uptimeSeconds;
  if (!unchanged) session.missing.clear();
  session.uptimeSeconds = uptimeSeconds;
  if (protocol.major !== PROTOCOL_VERSION.major) {
    session.version = undefined;
    move(session, 'refused-version');
    return { ok: false, problem: 'unsupported-version' };
  }
  session.version = protocol;
  move(session, 'connected');
  return result;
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
  return send(session, name, stripNewerFields(name, request, version, fieldMinors));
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
  const { retries = 2, retryDelayMs = 200 } = session.options;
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
 * A client for the supervisor's Unix socket. It connects when first used.
 * @param options - The socket, the bearer secret, the logger and the limits.
 * @returns The client.
 * @throws {RangeError} When `timeoutMs` is not a whole number of milliseconds a timer can hold.
 */
export function createSupervisorClient(options: SupervisorClientOptions): SupervisorClient {
  const { timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS) throw new RangeError('timeoutMs is out of range');
  const session: Session = { options, state: 'disconnected', version: undefined, uptimeSeconds: 0, missing: new Set() };
  const { isAvailable = isOperationAvailable } = options;
  return {
    call: (name, request) => call(session, name, request),
    offers: (name) => session.state !== 'refused-version' && !session.missing.has(name) && (session.version === undefined || isAvailable(name, session.version)),
    health: async () => {
      const result = await call(session, 'health', {});
      return result.ok ? { connection: session.state, report: result.value as HealthReport } : { connection: session.state };
    },
  };
}
