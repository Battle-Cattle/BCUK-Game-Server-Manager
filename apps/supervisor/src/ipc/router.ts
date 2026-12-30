import type { IncomingMessage } from 'node:http';
import { isOperationName, isValidRequest, OPERATIONS, parseProtocol, PROTOCOL_HEADER, PROTOCOL_VERSION, type ErrorCode, type OperationName } from '@gsm/contract';
import type { Secret } from '@gsm/contract/runtime';
import { bearerMatches } from './auth.ts';
import { readJsonBody } from './body.ts';
import type { RateLimiter, StreamLimiter} from './limits.ts';
import { type IpcLimits } from './limits.ts';
import { RefusedError } from './refusal.ts';

/**
 * Runs one operation: it gives the response body, or for a streaming operation a `StreamSource`. The
 * operations without one are `not-implemented`.
 */
export type Handler = (request: Readonly<Record<string, unknown>>) => unknown;

/** What the pipeline learned about a request, kept for the audit line of a refusal. */
export interface Known {
  operation?: OperationName;
  /** The refusal the synchronous checks (secret, operation, protocol) already chose, which the parser must keep if it cuts in before the answer is written. */
  refusal?: ErrorCode;
  serverId?: string;
  requestId?: string;
}

/** What the pipeline needs. */
export interface RouterDeps {
  readonly secret: Secret;
  readonly limits: IpcLimits;
  readonly handlers: Readonly<Partial<Record<OperationName, Handler>>>;
  readonly streams: StreamLimiter;
  readonly consoleRate: RateLimiter;
}

/**
 * The operation a path names, whatever the method, so a refusal can say which operation it was for.
 * Only names of the closed set are returned: an unknown name or a raw path is never recorded.
 * @param req - The request.
 * @returns The operation name, or undefined when the path names none.
 */
export function namedOperation(req: IncomingMessage): OperationName | undefined {
  const path = (req.url ?? '').split('?')[0] ?? '';
  const name = path.startsWith('/v1/') ? path.slice(4) : '';
  return isOperationName(name) ? name : undefined;
}

/**
 * The operation a path names: `POST /v1/<operation>` only.
 * @param req - The request.
 * @returns The operation name.
 * @throws {RefusedError} `unknown-operation` for any other method, path or name.
 */
function routeOf(req: IncomingMessage): OperationName {
  const name = namedOperation(req);
  if (req.method !== 'POST' || name === undefined) throw new RefusedError('unknown-operation');
  return name;
}

/**
 * Checks the protocol header: it must be present and well formed, and its major must be the one this
 * supervisor speaks.
 * @param req - The request.
 * @throws {RefusedError} `bad-request` or `unsupported-version`.
 */
function negotiate(req: IncomingMessage): void {
  const header = req.headers[PROTOCOL_HEADER];
  const version = parseProtocol(typeof header === 'string' ? header : undefined);
  if (version === undefined) throw new RefusedError('bad-request');
  if (version.major !== PROTOCOL_VERSION.major) throw new RefusedError('unsupported-version');
}

/**
 * Notes the server ID and request ID of a validated body, for the audit line.
 * @param body - A body that passed its schema.
 * @param known - Where to record them.
 */
function noteIdentity(body: Readonly<Record<string, unknown>>, known: Known): void {
  if (typeof body['serverId'] === 'string') known.serverId = body['serverId'];
  const actor = body['actor'];
  const requestId = typeof actor === 'object' && actor !== null ? (actor as Record<string, unknown>)['requestId'] : undefined;
  if (typeof requestId === 'string') known.requestId = requestId;
}

/**
 * The checks that need no body: secret, operation, protocol version. A refusal is recorded in
 * `known` before it is thrown, because the parser can report a framing error in the same read,
 * before the caller's catch has run, and must not replace the refusal already chosen.
 * @param req - The request.
 * @param deps - The secret.
 * @param known - Filled in as the request is understood.
 * @returns The operation the request asks for.
 * @throws {RefusedError} `unauthorized`, `unknown-operation`, `bad-request` or `unsupported-version`.
 */
function admit(req: IncomingMessage, deps: RouterDeps, known: Known): OperationName {
  const named = namedOperation(req);
  if (named !== undefined) known.operation = named;
  try {
    if (!bearerMatches(req.headers.authorization, deps.secret)) throw new RefusedError('unauthorized');
    const operation = routeOf(req);
    negotiate(req);
    return operation;
  } catch (error) {
    if (error instanceof RefusedError) known.refusal = error.code;
    throw error;
  }
}

/**
 * Runs the checks in order: secret, operation, protocol version, body, schema, rate, stream cap,
 * then the handler. Authentication comes first so an unauthenticated peer learns nothing else.
 * @param req - The request.
 * @param deps - Secret, limits and handlers.
 * @param known - Filled in as the request is understood.
 * @param onClose - Registers a callback for when the response is done (to free a stream slot).
 * @returns The response body.
 * @throws {RefusedError} For every refusal.
 */
export async function route(req: IncomingMessage, deps: RouterDeps, known: Known, onClose: (release: () => void) => void): Promise<unknown> {
  const operation = admit(req, deps, known);
  const body = await readJsonBody(req, deps.limits.maxBodyBytes);
  if (!isValidRequest(operation, body)) throw new RefusedError('bad-request');
  const request = body as Readonly<Record<string, unknown>>;
  noteIdentity(request, known);
  if ((operation === 'sendConsoleInput' || operation === 'sendJobInput') && !deps.consoleRate.allow(known.serverId ?? '')) throw new RefusedError('rate-limited');
  if (OPERATIONS[operation].streaming) {
    const release = deps.streams.acquire();
    if (release === undefined) throw new RefusedError('busy');
    onClose(release);
  }
  const handler = deps.handlers[operation];
  if (handler === undefined) throw new RefusedError('not-implemented');
  return handler(request);
}
