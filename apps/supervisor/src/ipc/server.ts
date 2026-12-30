import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { formatProtocol, PROTOCOL_HEADER, PROTOCOL_VERSION, type ErrorCode, type OperationName } from '@gsm/contract';
import type { Logger, Secret } from '@gsm/contract/runtime';
import { bearerMatches } from './auth.ts';
import { createAuditSink, type AuditSink } from './audit.ts';
import { DEFAULT_LIMITS, RateLimiter, StreamLimiter, type IpcLimits } from './limits.ts';
import { errorBody, RefusedError, STATUS } from './refusal.ts';
import { namedOperation, route, type Handler, type Known } from './router.ts';
import { listenOnSocket, resolveGroup } from './socket.ts';
import { healthReport } from './health.ts';
import { sendStream, type StreamSource } from './stream.ts';

/** What the local interface needs to start. */
export interface IpcOptions {
  readonly socketPath: string;
  /** The group that may connect: a name or a numeric ID. */
  readonly socketGroup: string;
  readonly stateDir: string;
  readonly auditDir: string;
  readonly secret: Secret;
  readonly log: Logger;
  /** Overrides for the operations a later part implements; `health` is built in. */
  readonly handlers?: Readonly<Partial<Record<OperationName, Handler>>>;
  readonly limits?: IpcLimits;
  /** The audit sink, when the handlers write to it too; one is created for `auditDir` when omitted. */
  readonly audit?: AuditSink;
  /** How many servers are registered, for `health`. */
  readonly serverCount?: () => number | undefined;
  /** The group file, replaceable in tests. */
  readonly groupFile?: string;
  /** How long a stream's client may take to read; only tests shorten it. */
  readonly streamStallMs?: number;
}

/** A running local interface. */
export interface IpcServer {
  readonly server: Server;
  /** Stops listening, closes every connection and removes the socket. */
  close(): Promise<void>;
}

/**
 * Sends a JSON response and closes the connection after an error, so a half-read request is dropped.
 * @param res - The response.
 * @param status - The HTTP status.
 * @param body - The JSON body.
 */
function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
    [PROTOCOL_HEADER]: formatProtocol(PROTOCOL_VERSION),
    ...(status >= 400 ? { connection: 'close' } : {}),
  });
  res.end(text);
}

/**
 * Answers a request that was carried out: a streaming operation's handler gives what to stream.
 * @param res - The response.
 * @param result - What the handler gave.
 * @param stallMs - How long a stream's client may take to read.
 */
async function reply(res: ServerResponse, result: unknown, stallMs: number | undefined): Promise<void> {
  if (typeof result !== 'function') {
    send(res, 200, result);
    return;
  }
  await sendStream(res, { [PROTOCOL_HEADER]: formatProtocol(PROTOCOL_VERSION) }, result as StreamSource, stallMs);
}

/**
 * Turns a failure into an error code: a refusal keeps its code, anything else is `internal`.
 * @param error - What was thrown.
 * @returns The error code.
 */
function codeOf(error: unknown): ErrorCode {
  return error instanceof RefusedError ? error.code : 'internal';
}

/**
 * The system error code of a failure, such as `EACCES`. Never the message, which can carry a path.
 * @param error - What was thrown.
 * @returns The code, or undefined when there is none.
 */
function errnoOf(error: unknown): string | undefined {
  const errno = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof errno === 'string' && /^[A-Z0-9_]+$/u.test(errno) ? errno : undefined;
}

/** Requests whose refusal the parser path already audited, so one cut short is not audited twice. Per request, never per socket: a malformed pipelined request must not hide an earlier request's refusal. */
const audited = new WeakSet<Known>();

/** The connection's latest request and what it was recognised as, for a timeout or parse error that cuts in. */
const currentBySocket = new WeakMap<Duplex, { readonly known: Known; readonly req: IncomingMessage; readonly res: ServerResponse }>();

/** Every response on a connection that is not yet written, however many requests are pipelined behind it. */
const pendingBySocket = new WeakMap<Duplex, Set<ServerResponse>>();

/**
 * Records a response as pending on its connection until it closes.
 * @param socket - The connection.
 * @param res - The response.
 */
function trackResponse(socket: Duplex, res: ServerResponse): void {
  const pending = pendingBySocket.get(socket) ?? new Set<ServerResponse>();
  pendingBySocket.set(socket, pending);
  pending.add(res);
  res.once('close', () => {
    pending.delete(res);
  });
}

/**
 * Handles one request: runs the pipeline, answers, and audits a refusal once.
 * @param options - The interface's options.
 * @param audit - The audit sink.
 * @param deps - The pipeline's dependencies.
 * @param req - The request.
 * @param res - The response.
 */
async function handle(options: IpcOptions, audit: AuditSink, deps: Parameters<typeof route>[1], req: IncomingMessage, res: ServerResponse): Promise<void> {
  const known: Known = {};
  const current = { known, req, res };
  currentBySocket.set(req.socket, current);
  trackResponse(req.socket, res);
  const releases: (() => void)[] = [];
  res.once('close', () => {
    for (const release of releases) release();
  });
  try {
    await reply(res, await route(req, deps, known, (release) => releases.push(release)), options.streamStallMs);
  } catch (error) {
    // A stream that failed part of the way has been answered: it is cut off, not refused.
    if (res.headersSent) {
      options.log.error({ operation: known.operation, serverId: known.serverId, errno: errnoOf(error) }, 'a stream failed');
      res.destroy();
      return;
    }
    const code = codeOf(error);
    // A parse-level refusal already answered and audited this request; a peer that hung up mid-body is not an internal fault.
    if (audited.has(known) || (code === 'internal' && req.socket.destroyed && !req.complete)) return;
    audit.refused({ code, status: STATUS[code], ...known });
    audited.add(known);
    if (code === 'internal') options.log.error({ operation: known.operation, serverId: known.serverId, errno: errnoOf(error) }, 'request handler failed');
    send(res, STATUS[code], errorBody(code));
  } finally {
    // A pipelined request may already have replaced this entry; only drop our own.
    if (currentBySocket.get(req.socket) === current) currentBySocket.delete(req.socket);
  }
}

/**
 * The error code for a request Node could not parse or that timed out.
 * @param error - The parser or timeout error.
 * @returns `timeout`, `too-large` (oversized headers) or `bad-request`.
 */
function unparsedCode(error: NodeJS.ErrnoException): ErrorCode {
  if (error.code === 'ERR_HTTP_REQUEST_TIMEOUT') return 'timeout';
  return error.code === 'HPE_HEADER_OVERFLOW' ? 'too-large' : 'bad-request';
}

/**
 * Answers on a raw socket (or, with no code, only closes it after what is queued is flushed) and
 * destroys it. Ending only our side would leave the read side open, so a peer that never closes
 * could hold a connection slot for ever. The answer carries the same JSON body as an ordinary
 * refusal, so `unsupported-version` still names the version the supervisor speaks.
 * @param socket - The connection.
 * @param code - The refusal to send; none when the request was already answered.
 * @param status - The HTTP status to send, when it is not the code's own.
 */
function closeWith(socket: Duplex, code?: ErrorCode, status?: number): void {
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  guardSocket(socket);
  const done = (): void => {
    socket.destroy();
  };
  if (code === undefined) {
    socket.end(done);
    return;
  }
  const text = JSON.stringify(errorBody(code));
  const head = [
    `HTTP/1.1 ${String(status ?? STATUS[code])} Error`,
    'connection: close',
    'content-type: application/json',
    `content-length: ${String(Buffer.byteLength(text))}`,
    `${PROTOCOL_HEADER}: ${formatProtocol(PROTOCOL_VERSION)}`,
  ];
  socket.end(`${head.join('\r\n')}\r\n\r\n${text}`, done);
}

/**
 * Gives a raw socket an error listener. Node removes its own before it emits `connect` (and after
 * `clientError`), so a peer that resets the connection, or an earlier response whose write fails,
 * while an answer is still waiting its turn would otherwise raise an unhandled error and end the supervisor.
 * @param socket - The connection.
 */
function guardSocket(socket: Duplex): void {
  socket.once('error', () => {
    socket.destroy();
  });
}

/**
 * Runs a raw-socket answer once every other response still pending on the connection has been
 * written, so a pipelining client gets its answers in the order it asked and a parser refusal never
 * cuts off a response that is still being prepared, whichever request the error belongs to.
 * @param socket - The connection.
 * @param own - The response of the request the answer is for, which is not waited for (none for a request that never reached a handler).
 * @param run - What to do once nothing else is pending.
 */
function afterEarlierResponses(socket: Duplex, own: ServerResponse | undefined, run: () => void): void {
  const waiting = [...(pendingBySocket.get(socket) ?? [])].filter((res) => res !== own && !res.writableFinished && !res.destroyed);
  let remaining = waiting.length;
  if (remaining === 0) {
    run();
    return;
  }
  for (const res of waiting) {
    res.once('close', () => {
      remaining -= 1;
      if (remaining === 0) run();
    });
  }
}

/**
 * Whether the peer has reset or closed the connection, so nothing more can be written to it.
 * @param error - The error Node reported.
 * @param socket - The connection.
 * @returns True when the connection is gone.
 */
function peerGone(error: NodeJS.ErrnoException, socket: Duplex): boolean {
  return error.code === 'ECONNRESET' || !socket.writable;
}

/**
 * Answers a request Node could not parse or that timed out, and audits it. Without this handler
 * Node would close such connections silently. A connection the peer reset is only closed, not audited.
 * @param audit - The audit sink.
 * @param error - The parser or timeout error.
 * @param socket - The connection.
 */
function refuseUnparsed(audit: AuditSink, error: NodeJS.ErrnoException, socket: Duplex): void {
  // A peer that reset the connection sent nothing refusable and cannot be answered (Node's own default does the same).
  if (peerGone(error, socket)) {
    socket.destroy();
    return;
  }
  const current = currentBySocket.get(socket);
  // Only a request still being received was interrupted by this error; a complete one belongs to an earlier request that audits itself.
  const interrupted = current?.req.complete === false ? current : undefined;
  // Already answered and audited (by the pipeline or an Expect refusal): only close, never answer or audit it twice.
  if (interrupted && audited.has(interrupted.known)) {
    afterEarlierResponses(socket, interrupted.res, () => {
      closeWith(socket);
    });
    return;
  }
  if (interrupted) audited.add(interrupted.known);
  // A refusal the pipeline had already chosen for this request (say `unauthorized`) outranks the framing error that cut in before it was written.
  const code = interrupted?.known.refusal ?? unparsedCode(error);
  const status = code === 'too-large' ? 431 : STATUS[code];
  // The malformed request is not the earlier complete one, so it takes none of that request's operation.
  audit.refused({ code, status, ...interrupted?.known });
  afterEarlierResponses(socket, interrupted?.res, () => {
    closeWith(socket, code, status);
  });
}

/**
 * Starts the supervisor's local interface on its Unix socket. No TCP listener is opened, and nothing
 * here depends on the API or the web app.
 * @param options - Socket, secret, audit directory and handlers.
 * @returns The running interface.
 * @throws {SocketError} When the socket cannot be prepared or bound.
 */
export async function startIpcServer(options: IpcOptions): Promise<IpcServer> {
  const limits = options.limits ?? DEFAULT_LIMITS;
  const gid = resolveGroup(options.socketGroup, options.groupFile);
  const startedAt = performance.now();
  const handlers: Partial<Record<OperationName, Handler>> = {
    health: () =>
      healthReport({
        stateDir: options.stateDir,
        auditDir: options.auditDir,
        uptimeSeconds: () => Math.floor((performance.now() - startedAt) / 1000),
        serverCount: options.serverCount ?? (() => 0),
        auditFailing: () => audit.failing(),
      }),
    ...options.handlers,
  };
  const audit = options.audit ?? createAuditSink(options.auditDir, options.log);
  const deps = {
    secret: options.secret,
    limits,
    handlers,
    streams: new StreamLimiter(limits.maxStreams),
    consoleRate: new RateLimiter(limits.consoleInputMax, limits.consoleInputWindowMs),
  };
  const server = createServer(
    { maxHeaderSize: limits.maxHeaderBytes, headersTimeout: limits.headersTimeoutMs, requestTimeout: limits.requestTimeoutMs, connectionsCheckingInterval: limits.timeoutCheckMs },
    (req, res) => void handle(options, audit, deps, req, res),
  );
  server.maxConnections = limits.maxConnections;
  server.on('clientError', (error, socket) => {
    refuseUnparsed(audit, error, socket);
  });
  // Node answers an unsupported Expect header itself, with no request event; answer and audit it once instead.
  server.on('checkExpectation', (req, res) => {
    // Authentication still comes first: an unauthenticated peer is told so, whatever it sent.
    const code: ErrorCode = bearerMatches(req.headers.authorization, options.secret) ? 'bad-request' : 'unauthorized';
    const status = code === 'bad-request' ? 417 : STATUS[code];
    // Registered like any request, so a framing error that follows in the same read neither audits nor answers it again.
    const operation = namedOperation(req);
    const known: Known = { refusal: code, ...(operation === undefined ? {} : { operation }) };
    const entry = { known, req, res };
    currentBySocket.set(req.socket, entry);
    trackResponse(req.socket, res);
    audited.add(known);
    res.once('close', () => {
      if (currentBySocket.get(req.socket) === entry) currentBySocket.delete(req.socket);
    });
    audit.refused({ code, status, ...known });
    res.writeHead(status, { connection: 'close', 'content-length': 0, [PROTOCOL_HEADER]: formatProtocol(PROTOCOL_VERSION) });
    res.end();
  });
  // Without a listener Node sends `100 Continue` before authentication; authenticate first, then let the normal pipeline answer.
  server.on('checkContinue', (req, res) => {
    if (bearerMatches(req.headers.authorization, options.secret)) res.writeContinue();
    server.emit('request', req, res);
  });
  // Node destroys a CONNECT silently when nothing listens for it; answer and audit it instead, authentication first.
  server.on('connect', (req, socket) => {
    const code: ErrorCode = bearerMatches(req.headers.authorization, options.secret) ? 'unknown-operation' : 'unauthorized';
    audit.refused({ code, status: STATUS[code], operation: namedOperation(req) });
    guardSocket(socket);
    afterEarlierResponses(socket, undefined, () => {
      closeWith(socket, code);
    });
  });
  await listenOnSocket(server, options.socketPath, gid);
  // A failed accept (for example out of file descriptors) is a server 'error'; unhandled, it would end the process.
  server.on('error', (error: NodeJS.ErrnoException) => {
    options.log.error({ code: error.code }, 'the local socket reported an error');
  });
  return {
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}
