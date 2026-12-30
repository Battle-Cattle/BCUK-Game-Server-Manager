import type { Actor, OperationName, Registration } from '@gsm/contract';
import { definitionHash, validateRegistration, type Policy, type StateRecord } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { claimedByOther, hasMoved, identifyDirectories, sameDirectories, type DirectorySet } from '../directories/identity.ts';
import type { AuditSink, ChangeRecord } from '../ipc/audit.ts';
import type { ChangeLedger } from './changes.ts';
import type { ToolRegistry } from '../jobs/registry.ts';
import { RefusedError } from '../ipc/refusal.ts';
import type { Handler } from '../ipc/router.ts';
import { isIdle } from '../lifecycle/idle.ts';
import { stored } from '../ipc/stored.ts';
import type { DefinitionEntry, DefinitionStore } from '../store/definitions.ts';
import type { SecretStore } from '../store/secrets.ts';
import { createKeyedLock, type KeyedLock } from './lock.ts';
import { changesSecretFile, changesSecrets, clearSecrets, dropSecrets, restoreSecrets, secretChange, storeSecrets, type SecretChange } from './secrets.ts';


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
  /** The tools a registration's jobs may name. */
  readonly tools: ToolRegistry;
  /** The permitted directory for installs: every registered root lies below it. */
  readonly installRoot: string;
  readonly audit: AuditSink;
  /** Keeps each change's audit line until it is written. */
  readonly changes: ChangeLedger;
  readonly log: Logger;
  /** Serialises calls for one server; shared with every other handler that writes a server's record. */
  readonly serverLock: KeyedLock;
}

/** A `removeDefinition` request that passed its schema. */
interface RemoveRequest {
  readonly serverId: string;
  readonly registrationId: string;
  readonly actor: Actor;
}

/** A `registerDefinition` request that passed its schema. */
interface RegisterRequest extends RemoveRequest {
  readonly registration: Registration;
  readonly secrets?: Readonly<Record<string, string>>;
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
 * @param existing - The server's record, if it is registered, under this registration or another.
 * @returns The change.
 * @throws {RefusedError} `refused` for a secret the probe does not name.
 */
async function plannedSecrets(
  deps: RegistrationDeps,
  request: RegisterRequest,
  registration: Registration,
  existing: StateRecord | undefined,
): Promise<SecretChange> {
  const file = await deps.secrets.read(request.serverId);
  const saved = existing && { registration: existing.registration, inherits: existing.registrationId === request.registrationId };
  const change = secretChange(registration, request.secrets ?? {}, saved, file);
  if (change === undefined) throw new RefusedError('refused');
  return change;
}

/**
 * What, beside the state record, can show that a registration took effect.
 * @param changes - Whether the definition or its directories differ from the stored one.
 * @param secrets - What happens to the secrets.
 * @param startable - Whether the stored definition can be started now.
 * @returns The traces.
 */
function tracesOf(changes: boolean, secrets: SecretChange, startable: boolean): Parameters<ChangeLedger['begin']>[2] {
  const rewrites = changesSecretFile(secrets);
  return { secrets: rewrites, repairs: !changes && !startable, unchanged: !changes && startable && !rewrites };
}

/**
 * A success is answered only when the audit log can come to say the same.
 * @param recorded - What settling the change answered.
 * @throws {Error} When the outcome could be neither written nor kept: a later recovery reports a failure.
 */
function requireRecorded(recorded: boolean): void {
  if (!recorded) throw new Error('the change was made, but its outcome cannot be recorded');
}

/** How far a failed save got. */
interface FailedSave {
  readonly secrets: SecretChange;
  readonly progress: { readonly applied: boolean; readonly secretsChanged: boolean; readonly secretsReplaced: boolean };
  /** The same definition was whole on disk before. */
  readonly wasStartable: boolean;
  readonly change: Awaited<ReturnType<ChangeLedger['begin']>>;
}

/**
 * Records a save that failed after it had changed something, and gives the definition still in force
 * its secrets back.
 * @param deps - What the operations work with.
 * @param request - The request.
 * @param failed - How far the save got.
 */
async function afterFailedSave(deps: RegistrationDeps, request: RemoveRequest, failed: FailedSave): Promise<void> {
  const { secrets, progress, wasStartable, change } = failed;
  // Putting the previous secrets back changes the file, even where writing them did not.
  const restores = progress.secretsReplaced && !progress.applied;
  const tookEffect = progress.secretsChanged || restores || (progress.applied && !wasStartable);
  if (tookEffect) await change.done('failure', progress.applied);
  else change.cancel();
  if (!restores) return;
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
  const { registration, directories, registrationId } = claimed;
  const { serverId } = request;
  const hash = definitionHash(registration);
  const existing: StateRecord | undefined = await stored(deps.log, serverId, () => deps.store.read(serverId));
  // An identical definition is accepted in any state: it rewrites the files, which repairs a lost launch file.
  // The same paths naming other directories are a change, and so is another secret (ADR 0005 section 8).
  // Another registration of the ID is a change too, and takes over nothing, the stored secrets included.
  const same = existing?.registrationId === registrationId ? existing : undefined;
  const changes = same?.definitionHash !== hash || !sameDirectories(same.directories, directories);
  const secrets = await plannedSecrets(deps, request, registration, existing);
  if ((changes || changesSecrets(secrets)) && existing !== undefined && !isIdle(existing)) {
    throw new RefusedError('conflict');
  }
  // The definition a start would use now. If this cannot be read, the call fails before writing anything.
  const before = await deps.store.loadForStart(serverId);
  const progress = { applied: false, secretsChanged: false, secretsReplaced: false };
  const traces = tracesOf(changes, secrets, before.ok);
  const change = await deps.changes.begin(changeOf('server.register', request, hash), registrationId, traces);
  const beforeWrite = (): Promise<void> =>
    storeSecrets(deps, request, secrets, (differs, replaced) => {
      progress.secretsChanged = differs;
      progress.secretsReplaced = replaced;
    });
  try {
    await stored(deps.log, serverId, () => deps.store.save(serverId, { ...claimed, changeId: change.id }, { beforeWrite, applied: () => { progress.applied = true; } }));
    await dropSecrets(deps, request, secrets);
  } catch (error) {
    // Rewriting files that were already whole changes nothing.
    await afterFailedSave(deps, request, { secrets, progress, wasStartable: before.ok && !changes, change });
    throw error;
  }
  requireRecorded(await change.done('success'));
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
 * Every job's tool is in the registry with its pinned digest. Running a job checks it again.
 * @param deps - What the operations work with.
 * @param serverId - The server.
 * @param registration - The validated registration.
 * @throws {RefusedError} `refused` for a tool that is not registered or fails its check.
 */
async function requireTools(deps: RegistrationDeps, serverId: string, registration: Registration): Promise<void> {
  for (const toolId of new Set(registration.jobs?.map((job) => job.toolId))) {
    const tool = await deps.tools.verify(toolId);
    if (tool.ok) continue;
    deps.log.error({ serverId, toolId, problem: tool.problem }, 'a job names a tool that cannot be used');
    throw new RefusedError('refused');
  }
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
  // Nothing is awaited before joining the server's queue, so a later removal cannot overtake this.
  return locks.server(serverId, async () => {
    await stored(deps.log, serverId, () => deps.changes.recover(serverId));
    await requireTools(deps, serverId, registration);
    return locks.claim('directories', async () => {
      const directories = await claimDirectories(deps, serverId, registration);
      return { serverId, definitionHash: await saveRecorded(deps, request, { registrationId: request.registrationId, registration, directories }) };
    });
  });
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
  const change = await deps.changes.begin(changeOf('server.remove', request, existing.definitionHash), existing.registrationId, { secrets: false, repairs: false });
  const progress = { applied: false };
  try {
    await stored(deps.log, serverId, () => deps.store.remove(serverId, () => { progress.applied = true; }));
    await clearSecrets(deps, request);
  } catch (error) {
    if (progress.applied) await change.done('failure');
    else change.cancel();
    throw error;
  }
  requireRecorded(await change.done('success'));
}

/**
 * `removeDefinition`.
 * @param deps - What the operations work with.
 * @param lock - The per-server lock.
 * @param request - The request.
 * @returns The response.
 * @throws {RefusedError} `unknown-server`, or `conflict` for the state or another registration of the ID.
 */
async function remove(deps: RegistrationDeps, lock: KeyedLock, request: RemoveRequest): Promise<{ accepted: true }> {
  const { serverId } = request;
  return lock(serverId, async () => {
    await stored(deps.log, serverId, () => deps.changes.recover(serverId));
    const existing = await stored(deps.log, serverId, () => deps.store.read(serverId));
    if (existing === undefined) {
      // Still clears what an interrupted removal left behind: the secrets first, so that nothing
      // wrong with the store's other files keeps them.
      await clearSecrets(deps, request);
      await stored(deps.log, serverId, () => deps.store.remove(serverId));
      throw new RefusedError('unknown-server');
    }
    // A removal of an earlier registration must not take the one that replaced it.
    if (existing.registrationId !== request.registrationId) throw new RefusedError('conflict');
    if (!isIdle(existing)) throw new RefusedError('conflict');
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
  const locks: Locks = { server: deps.serverLock, claim: createKeyedLock() };
  // The router has checked each request against its operation's schema before a handler sees it.
  return {
    registerDefinition: (request) => register(deps, locks, request as unknown as RegisterRequest),
    removeDefinition: (request) => remove(deps, locks.server, request as unknown as RemoveRequest),
  };
}
