import type { Actor, OperationName, Registration, ServerState } from '@gsm/contract';
import { definitionHash, validateRegistration, type Policy, type StateRecord } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { claimedByOther, hasMoved, identifyDirectories, sameDirectories, type DirectorySet } from '../directories/identity.ts';
import type { AuditSink, ChangeRecord } from '../ipc/audit.ts';
import { RefusedError } from '../ipc/refusal.ts';
import type { Handler } from '../ipc/router.ts';
import { StoreError, type DefinitionEntry, type DefinitionStore } from '../store/definitions.ts';
import type { SecretStore } from '../store/secrets.ts';
import { createKeyedLock, type KeyedLock } from './lock.ts';
import {
  changesSecrets,
  clearSecrets,
  dropSecrets,
  heldSecrets,
  restoreSecrets,
  secretChange,
  storeSecrets,
  type SecretChange,
} from './secrets.ts';

/** The states in which a definition may be changed or removed. Until #24 reports running state, only the stored one is read. */
const CHANGEABLE: ReadonlySet<ServerState> = new Set<ServerState>(['stopped', 'failed']);

/** `server` serialises calls for one server; `claim` serialises the claiming of directories across servers. */
interface Locks {
  readonly server: KeyedLock;
  readonly claim: KeyedLock;
}

/** What the registration operations work with. */
export interface RegistrationDeps {
  readonly store: DefinitionStore;
  readonly secrets: SecretStore;
  readonly policy: Policy;
  /** The permitted directory for installs: every registered root lies below it. */
  readonly installRoot: string;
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
  readonly secrets?: Readonly<Record<string, string>>;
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
 * What a registration does to the server's secrets. Secrets left by a registration that is gone are not kept.
 * @param deps - What the operations work with.
 * @param request - The request.
 * @param registration - The validated registration.
 * @param existing - The server's record, if it is registered.
 * @returns The change.
 * @throws {RefusedError} `refused` for a secret the probe does not name.
 */
async function plannedSecrets(
  deps: RegistrationDeps,
  request: RegisterRequest,
  registration: Registration,
  existing: StateRecord | undefined,
): Promise<SecretChange> {
  const held = existing === undefined ? new Map() : heldSecrets(existing.registration, await deps.secrets.read(request.serverId));
  const change = secretChange(registration, request.secrets ?? {}, held);
  if (change === undefined) throw new RefusedError('refused');
  return change;
}

/** How far a failed save got. */
interface FailedSave {
  readonly hash: string;
  readonly secrets: SecretChange;
  readonly progress: { readonly applied: boolean; readonly secretsWritten: boolean };
  /** The same definition was whole on disk before. */
  readonly wasStartable: boolean;
}

/**
 * Records a save that failed after it had changed something, and gives the definition still in force
 * its secrets back.
 * @param deps - What the operations work with.
 * @param request - The request.
 * @param failed - How far the save got.
 */
async function afterFailedSave(deps: RegistrationDeps, request: RemoveRequest, failed: FailedSave): Promise<void> {
  const { hash, secrets, progress, wasStartable } = failed;
  const tookEffect = progress.secretsWritten || (progress.applied && !wasStartable);
  if (tookEffect) deps.audit.changed({ ...changeOf('server.register', request, hash), outcome: 'failure' });
  if (!progress.secretsWritten || progress.applied) return;
  await restoreSecrets(deps, request, secrets).catch((failure: unknown) => {
    deps.log.error({ serverId: request.serverId, err: failure }, 'the previous secrets could not be restored');
  });
}

/**
 * Stores a definition and its secrets, unless the server's state forbids changing it, and records it. A save can fail
 * after it has already taken effect (committed a new definition, or repaired the files of the same one),
 * and repeating it then changes nothing, so that case is recorded here.
 * @param deps - What the operations work with.
 * @param request - The request.
 * @param claimed - The validated registration and the directories it claims.
 * @returns The definition hash.
 * @throws {RefusedError} `conflict` for a changed definition or secret outside `stopped` and `failed`, `refused` for
 * a secret the probe does not name.
 */
async function saveRecorded(deps: RegistrationDeps, request: RegisterRequest, claimed: DefinitionEntry): Promise<string> {
  const { registration, directories } = claimed;
  const { serverId } = request;
  const hash = definitionHash(registration);
  const existing: StateRecord | undefined = await stored(deps.log, serverId, () => deps.store.read(serverId));
  // An identical definition is accepted in any state: it rewrites the files, which repairs a lost launch file.
  // The same paths naming other directories are a change, and so is another secret (ADR 0005 section 8).
  const changes = existing?.definitionHash !== hash || !sameDirectories(existing.directories, directories);
  const secrets = await plannedSecrets(deps, request, registration, existing);
  if ((changes || changesSecrets(secrets)) && existing !== undefined && !CHANGEABLE.has(existing.lifecycle)) {
    throw new RefusedError('conflict');
  }
  // The definition a start would use now. If this cannot be read, the call fails before writing anything.
  const before = await deps.store.loadForStart(serverId);
  const beforeWrite = async (): Promise<void> => {
    // A file left by an earlier registration of this ID must not become this one's.
    if (existing === undefined) await clearSecrets(deps, request);
    await storeSecrets(deps, request, secrets, () => { progress.secretsWritten = true; });
  };
  const progress = { applied: false, secretsWritten: false };
  try {
    await stored(deps.log, serverId, () => deps.store.save(serverId, registration, directories, { beforeWrite, applied: () => { progress.applied = true; } }));
    await dropSecrets(deps, request, secrets);
  } catch (error) {
    // Rewriting files that were already whole changes nothing.
    await afterFailedSave(deps, request, { hash, secrets, progress, wasStartable: before.ok && !changes });
    throw error;
  }
  deps.audit.changed({ ...changeOf('server.register', request, hash), outcome: 'success' });
  return hash;
}

/**
 * The directories a registration may claim. Calls must not overlap, so that two servers cannot claim
 * one directory at once. The claim a server already holds is not checked against the others again: it is
 * checked before every use.
 * @param deps - What the operations work with.
 * @param serverId - The server.
 * @param registration - The validated registration.
 * @returns The directories.
 * @throws {RefusedError} `refused` for a directory that is not canonical or not permitted, `conflict` when
 * another registration claims one, or cannot be shown not to: its record cannot be read or one of its
 * directories has been moved.
 */
async function claimDirectories(deps: RegistrationDeps, serverId: string, registration: Registration): Promise<DirectorySet> {
  const directories = identifyDirectories(registration, deps.installRoot);
  if (directories === undefined) throw new RefusedError('refused');
  const existing = await stored(deps.log, serverId, () => deps.store.read(serverId));
  // Asking again for the claim it already holds grants nothing, so another server's fault does not stop the repair.
  if (existing !== undefined && sameDirectories(existing.directories, directories)) return directories;
  const { records, unreadable } = await deps.store.list();
  // Its own unreadable record is left for the save, which refuses it.
  const unknown = unreadable.filter((id) => id !== serverId);
  if (unknown.length > 0) deps.log.error({ serverId, unreadable: unknown }, 'a stored server record cannot be used, so no directory can be claimed');
  const others = records.filter((record) => record.serverId !== serverId);
  // A directory that has been moved could now be inside one asked for here.
  const moved = others.filter((record) => hasMoved(record)).map((record) => record.serverId);
  if (moved.length > 0) deps.log.error({ serverId, moved }, 'a registered directory has been moved, so no directory can be claimed');
  if (unknown.length > 0 || moved.length > 0 || claimedByOther(directories, others)) throw new RefusedError('conflict');
  return directories;
}

/**
 * `registerDefinition`.
 * @param deps - What the operations work with.
 * @param locks - The per-server lock, and the one under which directories are claimed.
 * @param request - The request.
 * @returns The response.
 * @throws {RefusedError} `refused` for an invalid definition, directory or secret, `conflict` for the state or a directory another server claims.
 */
async function register(deps: RegistrationDeps, locks: Locks, request: RegisterRequest): Promise<{ serverId: string; definitionHash: string }> {
  const result = validateRegistration(request.registration, deps.policy);
  if (!result.ok) throw new RefusedError('refused');
  const { serverId } = request;
  const { registration } = result;
  return locks.server(serverId, () =>
    locks.claim('directories', async () => {
      const directories = await claimDirectories(deps, serverId, registration);
      return { serverId, definitionHash: await saveRecorded(deps, request, { registration, directories }) };
    }),
  );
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
  const progress = { applied: false };
  try {
    await stored(deps.log, serverId, () => deps.store.remove(serverId, () => { progress.applied = true; }));
    await clearSecrets(deps, request);
  } catch (error) {
    if (progress.applied) deps.audit.changed({ ...record, outcome: 'failure' });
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
      await clearSecrets(deps, request);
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
  const locks: Locks = { server: createKeyedLock(), claim: createKeyedLock() };
  // The router has checked each request against its operation's schema before a handler sees it.
  return {
    registerDefinition: (request) => register(deps, locks, request as unknown as RegisterRequest),
    removeDefinition: (request) => remove(deps, locks.server, request as unknown as RemoveRequest),
  };
}
