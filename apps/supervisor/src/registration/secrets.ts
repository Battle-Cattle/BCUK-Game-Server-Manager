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
  /** What the server's secret file holds, with anything left by a change that could not finish. */
  readonly file: Secrets;
  /** Those of them that the saved registration names. */
  readonly stored: Secrets;
  readonly next: Secrets;
  /** A name the new registration uses but must not find another registration's value under. */
  readonly withheld?: string;
}

/** The registration saved now, and whether the one being saved is the same registration. */
export interface SavedRegistration {
  readonly registration: Registration;
  /** False for another registration of the ID: its secrets are kept until the new one is saved, never taken over. */
  readonly inherits: boolean;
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
 * @param registration - The saved registration, if there is one.
 * @param file - What the server's secret file holds.
 * @returns The secrets.
 */
function heldSecrets(registration: Registration | undefined, file: Secrets): Secrets {
  if (registration === undefined) return new Map();
  const named = namedSecret(registration);
  return new Map([...file].filter(([name]) => name === named));
}

/**
 * The value kept for a name sent without one.
 * @param name - The secret's name.
 * @param stored - What the saved registration holds.
 * @param inherits - Whether the one being saved is that same registration.
 * @returns The stored value, never another registration's.
 */
function inheritedSecret(name: string, stored: Secrets, inherits: boolean): Secret | undefined {
  return inherits ? stored.get(name) : undefined;
}

/**
 * The secrets a registration leaves a server with: those its probe names, as supplied or else as stored
 * for the same registration.
 * @param registration - The validated registration.
 * @param supplied - The secrets sent with it.
 * @param saved - The registration saved now, if there is one.
 * @param file - What the server's secret file holds.
 * @returns The change, or undefined when a supplied secret is one the probe does not name.
 */
export function secretChange(
  registration: Registration,
  supplied: Readonly<Record<string, string>>,
  saved: SavedRegistration | undefined,
  file: Secrets,
): SecretChange | undefined {
  const named = namedSecret(registration);
  if (Object.keys(supplied).some((name) => name !== named)) return undefined;
  const stored = heldSecrets(saved?.registration, file);
  const next = new Map<string, Secret>();
  if (named === undefined) return { file, stored, next };
  const inherits = saved?.inherits === true;
  const value = Object.hasOwn(supplied, named) ? supplied[named] : undefined;
  const secret = value === undefined ? inheritedSecret(named, stored, inherits) : new Secret(value);
  if (secret !== undefined) next.set(named, secret);
  const withheld = !inherits && secret === undefined ? named : undefined;
  return { file, stored, next, ...(withheld === undefined ? {} : { withheld }) };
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
    total += Buffer.byteLength(secret.reveal());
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
 * What the file holds while the definition is being saved: the old secrets as well as the new, so that
 * whichever definition a restart finds has its own. A new value under the same name replaces the old one:
 * the definition does not say which value goes with it, so a process stopped in between keeps the new one.
 * A withheld name is left out, so a process stopped in between loses that value rather than handing it on.
 * @param change - The change.
 * @returns The secrets.
 */
function whileSaving(change: SecretChange): Secrets {
  const both = new Map([...change.stored, ...change.next]);
  if (change.withheld !== undefined) both.delete(change.withheld);
  return both;
}

/**
 * Whether the file is to hold something else than the saved registration has there, before the
 * definition is saved. Writing the same values again is no change.
 * @param change - The change.
 * @returns `replaced` when a value of the registration differs, `removed` when left-over secrets go.
 */
function fileChange(change: SecretChange): { readonly replaced: boolean; readonly removed: boolean } {
  const to = whileSaving(change);
  // A withheld value is gone from the file too, so it has to come back if the save fails.
  const replaced = sizeNotIn(to, change.stored) > 0 || sizeNotIn(change.stored, to) > 0;
  return { replaced, removed: [...change.file.keys()].some((name) => !to.has(name)) };
}

/**
 * @param change - The change.
 * @returns Whether {@link storeSecrets} leaves the file holding something else.
 */
export function changesSecretFile(change: SecretChange): boolean {
  const { replaced, removed } = fileChange(change);
  return replaced || removed;
}

/**
 * Replaces the secrets in a server's file, removing the file when none are left.
 * @param deps - What the operations work with.
 * @param request - The request.
 * @param from - What the file holds.
 * @param to - What it is to hold.
 * @param written - Called once the file has changed, even if the call then fails.
 */
async function replaceSecrets(deps: SecretDeps, request: SecretRequest, from: Secrets, to: Secrets, written?: () => void): Promise<void> {
  const replaced = (): void => {
    written?.();
    record(deps, request, 'server.secret_set', sizeNotIn(to, from));
    // A name that is gone, not a value that was replaced.
    const dropped = new Map([...from].filter(([name]) => !to.has(name)));
    record(deps, request, 'server.secret_removed', sizeNotIn(dropped, new Map()));
  };
  if (to.size === 0) await deps.secrets.remove(request.serverId, replaced);
  else await deps.secrets.write(request.serverId, to, replaced);
}

/**
 * Stores the secrets of a registration that is about to be saved, so that a saved one never lacks them,
 * and removes any left by a change that could not finish. Unchanged ones are written again, which makes
 * durable a write whose directory sync failed, and are not recorded again.
 * @param deps - What the operations work with.
 * @param request - The request.
 * @param change - The change.
 * @param changed - Called once the file holds something else, even if the call then fails: with true when a
 * new value is in place, with false when only left-over secrets were removed.
 */
export async function storeSecrets(deps: SecretDeps, request: SecretRequest, change: SecretChange, changed: (replaced: boolean) => void): Promise<void> {
  await replaceSecrets(deps, request, change.file, whileSaving(change), () => {
    const { replaced, removed } = fileChange(change);
    if (replaced || removed) changed(replaced);
  });
}

/**
 * Removes the secrets that a saved registration no longer names.
 * @param deps - What the operations work with.
 * @param request - The request.
 * @param change - The change.
 */
export async function dropSecrets(deps: SecretDeps, request: SecretRequest, change: SecretChange): Promise<void> {
  const from = whileSaving(change);
  if ([...from.keys()].every((name) => change.next.has(name))) return;
  await replaceSecrets(deps, request, from, change.next);
}

/**
 * Puts back the secrets a server held before a registration that was not saved.
 * @param deps - What the operations work with.
 * @param request - The request.
 * @param change - The change to undo.
 */
export async function restoreSecrets(deps: SecretDeps, request: SecretRequest, change: SecretChange): Promise<void> {
  await replaceSecrets(deps, request, whileSaving(change), change.stored);
}

/**
 * Removes the secrets of a server that is no longer registered, including a file left by an interrupted removal.
 * @param deps - What the operations work with.
 * @param request - The request.
 */
export async function clearSecrets(deps: SecretDeps, request: SecretRequest): Promise<void> {
  await replaceSecrets(deps, request, await deps.secrets.read(request.serverId), new Map());
}
