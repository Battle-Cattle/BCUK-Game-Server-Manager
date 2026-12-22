import type { Actor, Registration } from '@gsm/contract';
import { Secret } from '@gsm/contract/runtime';
import type { AuditSink, SecretRecord } from '../ipc/audit.ts';
import type { Secrets, SecretStore } from '../store/secrets.ts';

/** What the secret operations work with. */
interface SecretDeps {
  readonly secrets: SecretStore;
  readonly audit: AuditSink;
}

/** The server a request names, and who sent it. */
interface SecretRequest {
  readonly serverId: string;
  readonly actor: Actor;
}

/** The secrets a server holds and those its registration leaves it with. */
export interface SecretChange {
  readonly stored: Secrets;
  readonly next: Secrets;
}

/**
 * @param registration - A registration.
 * @returns The name of the secret its probe uses, if any.
 */
function namedSecret(registration: Registration): string | undefined {
  const { probe } = registration.definition;
  return probe.kind === 'none' ? undefined : probe.secretId;
}

/**
 * The secrets a server holds: those in its file that its saved registration names. Anything else was left
 * by a change that could not finish, and is not kept.
 * @param registration - The saved registration.
 * @param file - What the server's secret file holds.
 * @returns The secrets.
 */
export function heldSecrets(registration: Registration, file: Secrets): Secrets {
  const named = namedSecret(registration);
  return new Map([...file].filter(([name]) => name === named));
}

/**
 * The secrets a registration leaves a server with: those its probe names, as supplied or else as stored.
 * @param registration - The validated registration.
 * @param supplied - The secrets sent with it.
 * @param stored - The secrets the server holds now.
 * @returns The change, or undefined when a supplied secret is one the probe does not name.
 */
export function secretChange(registration: Registration, supplied: Readonly<Record<string, string>>, stored: Secrets): SecretChange | undefined {
  const named = namedSecret(registration);
  if (Object.keys(supplied).some((name) => name !== named)) return undefined;
  const next = new Map<string, Secret>();
  if (named !== undefined) {
    const value = Object.hasOwn(supplied, named) ? supplied[named] : undefined;
    const secret = value === undefined ? stored.get(named) : new Secret(value);
    if (secret !== undefined) next.set(named, secret);
  }
  return { stored, next };
}

/**
 * The size of the secrets that are not the same in another set.
 * @param secrets - The secrets to measure.
 * @param other - What they are compared with.
 * @returns Their total size in bytes.
 */
function sizeNotIn(secrets: Secrets, other: Secrets): number {
  let total = 0;
  for (const [name, secret] of secrets) {
    if (other.get(name)?.reveal() === secret.reveal()) continue;
    const bytes: number = Buffer.byteLength(secret.reveal());
    total += bytes;
  }
  return total;
}

/**
 * @param change - A change of secrets.
 * @returns Whether it changes anything.
 */
export function changesSecrets(change: SecretChange): boolean {
  return sizeNotIn(change.stored, change.next) > 0 || sizeNotIn(change.next, change.stored) > 0;
}

/**
 * Records secrets that were set or removed: their size only, never a name or a value.
 * @param deps - What the operations work with.
 * @param request - The request that did it.
 * @param type - What happened.
 * @param size - The size of the secrets, in bytes.
 */
function record(deps: SecretDeps, request: SecretRequest, type: SecretRecord['type'], size: number): void {
  if (size === 0) return;
  const { serverId, actor } = request;
  deps.audit.secretChanged({ type, serverId, userId: actor.userId, role: actor.role, requestId: actor.requestId, size });
}

/**
 * Removes every secret a server holds, including a file left by an interrupted removal.
 * @param deps - What the operations work with.
 * @param request - The request.
 * @param stored - The secrets to record as removed.
 */
async function removeSecrets(deps: SecretDeps, request: SecretRequest, stored: Secrets): Promise<void> {
  await deps.secrets.remove(request.serverId, () => {
    record(deps, request, 'server.secret_removed', sizeNotIn(stored, new Map()));
  });
}

/**
 * Stores the secrets of a registration that is about to be saved, so that a saved one never lacks them.
 * Unchanged ones are written again, which makes durable a write whose directory sync failed, and are not
 * recorded again.
 * @param deps - What the operations work with.
 * @param request - The request.
 * @param change - The change.
 * @param written - Called once changed secrets are in place, even if the call then fails.
 */
export async function storeSecrets(deps: SecretDeps, request: SecretRequest, change: SecretChange, written?: () => void): Promise<void> {
  const { stored, next } = change;
  if (next.size === 0) return;
  await deps.secrets.write(request.serverId, next, () => {
    if (changesSecrets(change)) written?.();
    record(deps, request, 'server.secret_set', sizeNotIn(next, stored));
    // A name that is gone, not a value that was replaced.
    const dropped = new Map([...stored].filter(([name]) => !next.has(name)));
    record(deps, request, 'server.secret_removed', sizeNotIn(dropped, new Map()));
  });
}

/**
 * Removes the secrets of a saved registration that keeps none.
 * @param deps - What the operations work with.
 * @param request - The request.
 * @param change - The change.
 */
export async function dropSecrets(deps: SecretDeps, request: SecretRequest, change: SecretChange): Promise<void> {
  if (change.next.size === 0) await removeSecrets(deps, request, change.stored);
}

/**
 * Puts back the secrets a server held before a registration that was not saved.
 * @param deps - What the operations work with.
 * @param request - The request.
 * @param change - The change to undo.
 */
export async function restoreSecrets(deps: SecretDeps, request: SecretRequest, change: SecretChange): Promise<void> {
  const back = { stored: change.next, next: change.stored };
  await storeSecrets(deps, request, back);
  await dropSecrets(deps, request, back);
}

/**
 * Removes the secrets of a server that is no longer registered.
 * @param deps - What the operations work with.
 * @param request - The request.
 */
export async function clearSecrets(deps: SecretDeps, request: SecretRequest): Promise<void> {
  await removeSecrets(deps, request, await deps.secrets.read(request.serverId));
}
