import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { PROTOCOL_VERSION } from '@gsm/contract';
import { HOLDER_OPERATIONS, isHolderRequest, type HolderOperation, type HolderRequest } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { errorBody, RefusedError, STATUS } from '../ipc/refusal.ts';
import { listenOnSocket } from '../ipc/socket.ts';
import { sendStream, type StreamSource } from '../ipc/stream.ts';
import type { RunControl } from './control.ts';

/** Above the largest request, an `input` of 1024 characters written as escapes, up to 12 bytes each. */
const MAX_BODY_BYTES = 16 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_CONNECTIONS = 16;
/** How long closing waits for an answer still being sent. */
const CLOSE_MS = 1000;

/** The holder's socket while it serves. */
export interface ControlServer {
  /** Stops listening, lets answers finish and removes the socket. */
  close(): Promise<void>;
}

/**
 * Reads a request's body, up to the limit.
 * @param request - The request.
 * @returns The parsed JSON.
 * @throws {RefusedError} When it is too large or is not JSON.
 */
async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) throw new RefusedError('too-large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RefusedError('bad-request');
  }
}

/**
 * Whether a body says it speaks another major. This comes before the schema, as another major may have
 * other fields.
 * @param body - The parsed body.
 * @returns True when it names a major that is not this holder's.
 */
function otherMajor(body: unknown): boolean {
  const { protocol } = (body ?? {}) as { protocol?: { major?: unknown } };
  return typeof protocol?.major === 'number' && protocol.major !== PROTOCOL_VERSION.major;
}

/**
 * Which operation a request is for.
 * @param request - The request.
 * @returns The operation.
 * @throws {RefusedError} When it is none of them.
 */
function operationOf(request: IncomingMessage): HolderOperation {
  const name = /^\/v1\/([a-z]+)$/u.exec(request.url ?? '')?.[1];
  if (request.method !== 'POST' || name === undefined || !Object.hasOwn(HOLDER_OPERATIONS, name)) throw new RefusedError('unknown-operation');
  return name as HolderOperation;
}

/**
 * Checks a request and carries it out.
 * @param request - The request.
 * @param control - The run's control.
 * @returns The response body, or what to stream.
 * @throws {RefusedError} When the request is refused.
 */
async function answer(request: IncomingMessage, control: RunControl): Promise<{ body: unknown } | { stream: StreamSource }> {
  const operation = operationOf(request);
  const body = await readBody(request);
  // Before anything is acted on: the holder can be older than whoever asks (ADR 0002 section 7).
  if (otherMajor(body)) throw new RefusedError('unsupported-version');
  if (!isHolderRequest(operation, body)) throw new RefusedError('bad-request');
  if (operation === 'attest') return { body: control.attest() };
  // The guard cannot narrow by the operation's name, but each is checked against its own schema.
  if (operation === 'console') return { stream: control.console(body) };
  if (operation === 'shutdown') return { body: { accepted: true, ...(await control.shutdown()) } };
  if (operation === 'input') return { body: { accepted: true, ...(await control.input(body as HolderRequest<'input'>)) } };
  await control.stop(body as HolderRequest<'stop'>);
  return { body: { accepted: true } };
}

/**
 * Sends a JSON answer and closes the connection.
 * @param response - The response.
 * @param status - The HTTP status.
 * @param body - The body.
 */
function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
  response.end(JSON.stringify(body));
}

/**
 * Handles one request.
 * @param request - The request.
 * @param response - Its response.
 * @param control - The run's control.
 * @param log - The holder's logger.
 */
async function handle(request: IncomingMessage, response: ServerResponse, control: RunControl, log: Logger): Promise<void> {
  try {
    const answered = await answer(request, control);
    if ('stream' in answered) await sendStream(response, {}, answered.stream);
    else send(response, 200, answered.body);
  } catch (error) {
    const code = error instanceof RefusedError ? error.code : 'internal';
    if (code === 'internal') log.error({ err: error }, 'the request failed');
    else log.warn({ code }, 'a request was refused');
    // A stream that failed part of the way is cut off, so it is not taken for a whole one.
    if (response.headersSent) response.destroy();
    else send(response, STATUS[code], errorBody(code));
  }
}

/**
 * Closes a server, giving answers in flight a moment to leave.
 * @param server - The server.
 */
async function close(server: Server): Promise<void> {
  const timer = setTimeout(() => { server.closeAllConnections(); }, CLOSE_MS);
  await new Promise<void>((resolve) => {
    server.close(() => { resolve(); });
  });
  clearTimeout(timer);
}

/**
 * Serves `POST /v1/<operation>` of `HOLDER_OPERATIONS` on the holder's socket, mode `0660`, with the group
 * its directory gives it. There is no secret: the holder reads no credential, so the mode and group are
 * what restrict who can ask (ADR 0002 section 10).
 * @param path - The socket path. A socket nobody listens on is replaced.
 * @param control - The run's control.
 * @param log - The holder's logger.
 * @returns The server.
 * @throws {SocketError} When another process is listening, or the socket cannot be made.
 */
export async function serveControl(path: string, control: RunControl, log: Logger): Promise<ControlServer> {
  const server = createServer((request, response) => {
    handle(request, response, control, log).catch((error: unknown) => {
      log.error({ err: error }, 'the request cannot be answered');
      response.destroy();
    });
  });
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = REQUEST_TIMEOUT_MS;
  server.maxConnections = MAX_CONNECTIONS;
  await listenOnSocket(server, path, -1);
  // Unhandled, a later error such as an accept failing would end the holder, and with it the run's record.
  server.on('error', (error: NodeJS.ErrnoException) => {
    log.error({ code: error.code }, 'the holder socket reported an error');
  });
  return { close: () => close(server) };
}
