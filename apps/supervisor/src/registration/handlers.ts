import type { Actor, OperationName, Registration, ServerState } from '@gsm/contract';
import { definitionHash, validateRegistration, type Policy, type StateRecord } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import type { AuditSink, ChangeRecord } from '../ipc/audit.ts';
import { RefusedError } from '../ipc/refusal.ts';
import type { Handler } from '../ipc/router.ts';
import { StoreError, type DefinitionStore } from '../store/definitions.ts';
import { createKeyedLock, type KeyedLock } from './lock.ts';

/** The states in which a definition may be changed or removed. Until #24 reports running state, only the stored one is read. */
const CHANGEABLE: ReadonlySet<ServerState> = new Set<ServerState>(['stopped', 'failed']);

/** What the registration operations work with. */
export interface RegistrationDeps {
  readonly store: DefinitionStore;
  readonly policy: Policy;
  readonly audit: AuditSink;
  readonly log: Logger;
}

/** A `removeDefinition` request that passed its schema. */
interface RemoveRequest {
  readonly serverId: string;
  readonly actor: Actor;
}

/** A `registerDefinition` request that passed its schema. */
interface RegisterRequest extends RemoveRequest {
  readonly registration: Registration;
  readonly secrets?: unknown;
}

/**
 * Runs a store call, turning a record that must not be touched into a refusal and logging it for the
 * operator.
 * @param log - The logger.
 * @param serverId - The server.
 * @param call - The store call.
 * @returns What the call returns.
 * @throws {RefusedError} `conflict` for a corrupt or newer record, `refused` for one too large to store.
 */
async function stored<T>(log: Logger, serverId: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof StoreError) {
      log.error({ serverId, problem: error.problem }, 'a stored server record cannot be used');
      throw new RefusedError('conflict');
    }
    if (error instanceof RangeError) throw new RefusedError('refused');
    throw error;
  }
}

/**
 * The audit record of a change, without its outcome.
 * @param type - What happened.
 * @param request - The request that did it.
 * @param definitionHash - The definition stored or removed.
 * @returns The record.
 */
function changeOf(type: 'server.register' | 'server.remove', request: RemoveRequest, definitionHash: string): Omit<ChangeRecord, 'outcome'> {
  const { serverId, actor } = request;
  return { type, serverId, userId: actor.userId, role: actor.role, requestId: actor.requestId, definitionHash };
}

/**
 * The definition a start would use.
 * @param store - The store.
 * @param serverId - The server.
 * @returns Its hash, or undefined when there is none or the files cannot be read.
 */
function startableHash(store: DefinitionStore, serverId: string): Promise<string | undefined> {
  return store.loadForStart(serverId).then((loaded) => (loaded.ok ? loaded.definitionHash : undefined), () => undefined);
}

/**
 * Stores a definition, unless the server's state forbids changing it, and records it. A save can fail
 * after it has already taken effect (committed a new definition, or repaired the files of the same one),
 * and repeating it then changes nothing, so that case is recorded here.
 * @param deps - What the operations work with.
 * @param request - The request.
 * @param registration - The validated registration.
 * @returns The definition hash.
 * @throws {RefusedError} `conflict` for a changed definition outside `stopped` and `failed`.
 */
async function saveRecorded(deps: RegistrationDeps, request: RemoveRequest, registration: Registration): Promise<string> {
  const { serverId } = request;
  const hash = definitionHash(registration);
  const existing: StateRecord | undefined = await stored(deps.log, serverId, () => deps.store.read(serverId));
  // An identical definition is accepted in any state: it rewrites the files, which repairs a lost launch file.
  const changes = existing?.definitionHash !== hash;
  if (changes && existing !== undefined && !CHANGEABLE.has(existing.lifecycle)) throw new RefusedError('conflict');
  const before = await startableHash(deps.store, serverId);
  try {
    await stored(deps.log, serverId, () => deps.store.save(serverId, registration));
  } catch (error) {
    const tookEffect = before !== hash && (await startableHash(deps.store, serverId)) === hash;
    if (tookEffect) deps.audit.changed({ ...changeOf('server.register', request, hash), outcome: 'failure' });
    throw error;
  }
  deps.audit.changed({ ...changeOf('server.register', request, hash), outcome: 'success' });
  return hash;
}

/**
 * `registerDefinition`.
 * @param deps - What the operations work with.
 * @param lock - The per-server lock.
 * @param request - The request.
 * @returns The response.
 * @throws {RefusedError} `not-implemented` with secrets (#124), `refused` for an invalid definition, `conflict` for the state.
 */
async function register(deps: RegistrationDeps, lock: KeyedLock, request: RegisterRequest): Promise<{ serverId: string; definitionHash: string }> {
  if (request.secrets !== undefined) throw new RefusedError('not-implemented');
  const result = validateRegistration(request.registration, deps.policy);
  if (!result.ok) throw new RefusedError('refused');
  const { serverId } = request;
  return lock(serverId, async () => ({ serverId, definitionHash: await saveRecorded(deps, request, result.registration) }));
}

/**
 * Removes a stored definition and records it. A removal can fail after it has already unregistered the
 * server, and repeating it then finds nothing to record, so that case is recorded here.
 * @param deps - What the operations work with.
 * @param request - The request.
 * @param existing - The record being removed.
 */
async function removeRecorded(deps: RegistrationDeps, request: RemoveRequest, existing: StateRecord): Promise<void> {
  const { serverId } = request;
  const record = changeOf('server.remove', request, existing.definitionHash);
  try {
    await stored(deps.log, serverId, () => deps.store.remove(serverId));
  } catch (error) {
    // A state file that cannot be read back is still there, so nothing is recorded.
    const gone = await deps.store.read(serverId).then((left) => left === undefined, () => false);
    if (gone) deps.audit.changed({ ...record, outcome: 'failure' });
    throw error;
  }
  deps.audit.changed({ ...record, outcome: 'success' });
}

/**
 * `removeDefinition`.
 * @param deps - What the operations work with.
 * @param lock - The per-server lock.
 * @param request - The request.
 * @returns The response.
 * @throws {RefusedError} `unknown-server`, or `conflict` for the state.
 */
async function remove(deps: RegistrationDeps, lock: KeyedLock, request: RemoveRequest): Promise<{ accepted: true }> {
  const { serverId } = request;
  return lock(serverId, async () => {
    const existing = await stored(deps.log, serverId, () => deps.store.read(serverId));
    if (existing === undefined) {
      // Still clears a launch file an interrupted removal left behind.
      await stored(deps.log, serverId, () => deps.store.remove(serverId));
      throw new RefusedError('unknown-server');
    }
    if (!CHANGEABLE.has(existing.lifecycle)) throw new RefusedError('conflict');
    await removeRecorded(deps, request, existing);
    return { accepted: true } as const;
  });
}

/**
 * The handlers for registering and removing definitions. Both are serialised per server.
 * @param deps - Store, policy, audit sink and logger.
 * @returns The handlers, for the local interface.
 */
export function registrationHandlers(deps: RegistrationDeps): Readonly<Partial<Record<OperationName, Handler>>> {
  const lock = createKeyedLock();
  // The router has checked each request against its operation's schema before a handler sees it.
  return {
    registerDefinition: (request) => register(deps, lock, request as unknown as RegisterRequest),
    removeDefinition: (request) => remove(deps, lock, request as unknown as RemoveRequest),
  };
}
