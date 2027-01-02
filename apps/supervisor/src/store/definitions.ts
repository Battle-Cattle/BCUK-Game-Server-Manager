import { readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SERVER_ID_PATTERN, type Registration } from '@gsm/contract';
import {
  definitionHash,
  parseLaunchRecord,
  parseStateRecord,
  RECORD_VERSION,
  type LaunchRecord,
  type OperationRecord,
  validateRegistration,
  type ParsedRecord,
  type Policy,
  type Refusal,
  type RunRecord,
  type StartRequest,
  type StateRecord,
} from '@gsm/contract/launch';
import { sameDirectories, type DirectorySet } from '../directories/identity.ts';
import { ensureDirectory, MAX_FILE_BYTES, readStoredFile, removeFile, writeFileAtomically } from './files.ts';

/** Why a stored file cannot be used. */
export type StoreProblem = 'corrupt' | 'newer-version';

/** A stored file that must be left as it is. The message is fixed text. */
export class StoreError extends Error {
  readonly problem: StoreProblem;

  /**
   * @param problem - What is wrong with the file.
   */
  constructor(problem: StoreProblem) {
    super(`the stored server record is ${problem}`);
    this.name = 'StoreError';
    this.problem = problem;
  }
}

/** Why a stored definition must not be started. */
type LoadRefusal = 'not-registered' | 'mismatch' | StoreProblem | Refusal;

type LoadResult =
  | { readonly ok: true; readonly registration: Registration; readonly definitionHash: string }
  | { readonly ok: false; readonly reason: LoadRefusal };

/** A registration and what its directory paths name. */
export interface DefinitionEntry {
  /** The manager's identity for this registration of the server ID. */
  readonly registrationId: string;
  readonly registration: Registration;
  readonly directories: DirectorySet;
  /** Names this change, so that a restart can tell whether it was committed. */
  readonly changeId?: string;
}

/** What the supervisor knows of a server's process, replaced as a whole. */
interface ProcessState {
  readonly lifecycle: StateRecord['lifecycle'];
  readonly desired: StateRecord['desired'];
  /** Omitted once no process of the run can be alive. */
  readonly run?: RunRecord;
  /** Omitted once no operation is in flight. */
  readonly op?: OperationRecord;
  readonly detail?: string;
  /** Left as it is when omitted. */
  readonly expectedRestarts?: number;
}

/** What a caller of a save is told. */
interface SaveHooks {
  /** Runs once nothing about the stored files refuses the save, before either is written. */
  readonly beforeWrite?: () => Promise<void>;
  /** Called when the files on disk come to describe this registration, even if the call then fails. */
  readonly applied?: () => void;
}

/** The state records that can be read, and the servers whose record cannot. */
interface DefinitionList {
  readonly records: StateRecord[];
  readonly unreadable: string[];
}

/**
 * The supervisor's registered definitions (ADR 0002 section 6). Calls for one server must not overlap:
 * the caller holds that server's lock.
 */
export interface DefinitionStore {
  /**
   * Stores a validated registration. The state file is written last and commits it. Under a new
   * `registrationId` nothing is carried over from what was stored before.
   * @param serverId - The server.
   * @param entry - A registration that passed `validateRegistration`, what its directory paths named
   *   (from `identifyDirectories`) and the manager's identity for it.
   * @param hooks - What the caller is told on the way.
   * @returns The definition hash.
   * @throws {StoreError} When the state file is corrupt or newer, or the launch file is newer; nothing is written.
   * @throws {RangeError} When the records would be too large to read back; nothing is written.
   */
  save(serverId: string, entry: DefinitionEntry, hooks?: SaveHooks): Promise<string>;
  /**
   * Records what is known of a server's process. The launch file is not touched.
   * @param serverId - The server.
   * @param registrationId - The registration the state belongs to.
   * @param state - The new process state.
   * @returns False, writing nothing, when the server is not registered under that identity.
   * @throws {StoreError} When the state file is corrupt or newer.
   * @throws {RangeError} When the state does not match its schema; nothing is written.
   */
  setProcessState(serverId: string, registrationId: string, state: ProcessState): Promise<boolean>;
  /**
   * Writes `start/<id>.json`, what the holder is handed for one start (ADR 0002 section 4).
   * @param request - The start request.
   * @throws {Error} When it cannot be written.
   */
  writeStartRequest(request: StartRequest): Promise<void>;
  /**
   * @returns Every state record that can be read, and the servers whose record cannot.
   * @throws {Error} When the directory cannot be listed.
   */
  list(): Promise<DefinitionList>;
  /**
   * Records until when a server's inactivity countdown is held. The launch file is not touched.
   * @param record - The server's record, as just read.
   * @param holdUntil - The time, as `toISOString` writes it.
   * @param written - Called once the new record is in place, even if the call then fails.
   */
  setHold(record: StateRecord, holdUntil: string, written?: () => void): Promise<void>;
  /**
   * Writes a committed change again, which makes durable one whose directory sync had failed.
   * @param serverId - The server.
   * @param changeId - The change.
   * @returns False, writing nothing, when the record does not hold that change.
   * @throws {StoreError} When the state file is corrupt or newer.
   */
  confirm(serverId: string, changeId: string): Promise<boolean>;
  /**
   * Makes a server's launch file durable, after a repair whose flush may have failed.
   * @param serverId - The server. Nothing is done when it has no launch file.
   */
  confirmLaunch(serverId: string): Promise<void>;
  /**
   * @param serverId - The server.
   * @returns The state record, or undefined when the server is not registered.
   * @throws {StoreError} When the state file is corrupt or newer.
   */
  read(serverId: string): Promise<StateRecord | undefined>;
  /**
   * Removes a server. The state file goes first, which unregisters it.
   * @param serverId - The server.
   * @param removed - Called when the server is unregistered, even if the call then fails.
   * @returns False when it was not registered.
   * @throws {StoreError} When the state file is corrupt or newer, or the launch file is newer; nothing is removed.
   */
  remove(serverId: string, removed?: () => void): Promise<boolean>;
  /**
   * @param serverId - The server.
   * @returns The registration to start, or why there is none: it must be stored, unchanged in both
   *   files and still allowed by the current policy.
   */
  loadForStart(serverId: string): Promise<LoadResult>;
  /**
   * @param serverId - The server.
   * @returns Whether both files are there and agree, whatever the policy says of the registration.
   */
  isWhole(serverId: string): Promise<boolean>;
  /**
   * @returns How many servers have a state file, or undefined when the directory cannot be listed.
   */
  count(): number | undefined;
}

/** Room left in a state file, under what is read back, for what later updates add to it. */
const MAX_SAVED_BYTES = MAX_FILE_BYTES - 64 * 1024;

const SERVER_ID = new RegExp(SERVER_ID_PATTERN, 'u');

/**
 * Reads and parses one of the two files.
 * @param parse - The parser for its kind.
 * @param dir - Its directory.
 * @param serverId - The server.
 * @returns The parsed record, or undefined when there is no file.
 */
async function readRecord<T>(parse: (serverId: string, text: string) => ParsedRecord<T>, dir: string, serverId: string): Promise<ParsedRecord<T> | undefined> {
  const file = await readStoredFile(join(dir, `${serverId}.json`));
  if (file.kind === 'absent') return undefined;
  if (file.kind === 'unusable') return { kind: 'corrupt' };
  return parse(serverId, file.text);
}

/**
 * @param state - The state record.
 * @param launchHash - The hash the launch file is stored under.
 * @param launch - The registration in the launch file.
 * @returns Whether the two records hold the same definition.
 */
function recordsAgree(state: StateRecord, launchHash: string, launch: Registration): boolean {
  return [launchHash, definitionHash(state.registration), definitionHash(launch)].every((other) => other === state.definitionHash);
}

/**
 * Checks that a server's two records agree with each other and with the policy.
 * @param state - The state record.
 * @param launchHash - The hash the launch file is stored under.
 * @param launch - The registration in the launch file.
 * @param policy - The current policy.
 * @returns The registration to start, or why not.
 */
function checkForStart(state: StateRecord, launchHash: string, launch: Registration, policy: Policy): LoadResult {
  const hash = state.definitionHash;
  if (!recordsAgree(state, launchHash, launch)) return { ok: false, reason: 'mismatch' };
  const result = validateRegistration(state.registration, policy);
  return result.ok ? { ok: true, registration: result.registration, definitionHash: hash } : result;
}

/** Where the two files of each server are. */
interface Directories {
  readonly servers: string;
  readonly launch: string;
  readonly start: string;
}

/**
 * A server's file in one of the directories. The ID becomes a file name, so it is checked here whatever
 * the caller did.
 * @param dir - The directory.
 * @param serverId - The server.
 * @returns The path.
 * @throws {RangeError} When the ID is not a server ID.
 */
function fileIn(dir: string, serverId: string): string {
  if (!SERVER_ID.test(serverId)) throw new RangeError('not a server ID');
  return join(dir, `${serverId}.json`);
}

/**
 * Reads a server's state record.
 * @param dirs - The store's directories.
 * @param serverId - The server.
 * @returns The record, or undefined when the server is not registered.
 * @throws {StoreError} When the file is corrupt or newer.
 */
async function readState(dirs: Directories, serverId: string): Promise<StateRecord | undefined> {
  fileIn(dirs.servers, serverId);
  const parsed = await readRecord(parseStateRecord, dirs.servers, serverId);
  if (parsed === undefined) return undefined;
  if (parsed.kind !== 'ok') throw new StoreError(parsed.kind);
  return parsed.record;
}

/**
 * The state record of a server whose files may be replaced or removed.
 * @param dirs - The store's directories.
 * @param serverId - The server.
 * @returns The record, or undefined when the server is not registered.
 * @throws {StoreError} When a file must be left as it is. A corrupt launch file is derived data and may be replaced.
 */
async function readChangeable(dirs: Directories, serverId: string): Promise<StateRecord | undefined> {
  const existing = await readState(dirs, serverId);
  const stored = await readRecord(parseLaunchRecord, dirs.launch, serverId);
  if (stored?.kind === 'newer-version') throw new StoreError(stored.kind);
  return existing;
}

/**
 * Creates the two directories when they are missing.
 * @param dirs - The store's directories.
 */
async function ensureDirectories(dirs: Directories): Promise<void> {
  await ensureDirectory(dirs.launch, 0o750);
  await ensureDirectory(dirs.servers, 0o700);
}

/**
 * What was stored for this registration. Another one's hold, process and desired state are not its own.
 * @param found - The stored record of the server ID.
 * @param registrationId - The registration.
 * @returns The record, or undefined when there is none for this registration.
 */
function sameRegistration(found: StateRecord | undefined, registrationId: string): StateRecord | undefined {
  return found?.registrationId === registrationId ? found : undefined;
}

/**
 * The state record a save writes. What the supervisor knows of the server outlives a change of its
 * definition, so a hold is never dropped by one.
 * @param existing - The record of the same registration, if any.
 * @param record - What both files hold.
 * @param entry - The registration being saved.
 * @returns The new state record.
 */
function stateOf(existing: StateRecord | undefined, record: LaunchRecord, entry: DefinitionEntry): StateRecord {
  const { registrationId, directories, changeId = existing?.changeId } = entry;
  const stateSince = existing?.stateSince ?? new Date().toISOString();
  return { ...existing, ...record, registrationId, lifecycle: existing?.lifecycle ?? 'stopped', desired: existing?.desired ?? 'stopped', stateSince, directories, ...(changeId === undefined ? {} : { changeId }) };
}

/**
 * {@link DefinitionStore.save}.
 * @param dirs - The store's directories.
 * @param serverId - The server.
 * @param entry - A validated registration and what its directory paths named.
 * @param hooks - See {@link DefinitionStore.save}.
 * @returns The definition hash.
 */
async function saveDefinition(
  dirs: Directories,
  serverId: string,
  entry: DefinitionEntry,
  hooks: SaveHooks = {},
): Promise<string> {
  const { registrationId, registration, directories } = entry;
  const existing = sameRegistration(await readChangeable(dirs, serverId), registrationId);
  const record = { schemaVersion: RECORD_VERSION, serverId, definitionHash: definitionHash(registration), registration } as const;
  const state = stateOf(existing, record, entry);
  // The hash and both texts are taken with no await between them, so a caller that changes its object cannot split them.
  const launchText = JSON.stringify(record);
  const stateText = JSON.stringify(state);
  // The launch text is the shorter of the two, so this covers both.
  if (Buffer.byteLength(stateText) > MAX_SAVED_BYTES) throw new RangeError('the registration is too large to store');
  await ensureDirectories(dirs);
  await hooks.beforeWrite?.();
  const { applied } = hooks;
  // The launch file completes the registration only when the state file already names it.
  const repairs = existing?.definitionHash === record.definitionHash && sameDirectories(existing.directories, directories);
  await writeFileAtomically(fileIn(dirs.launch, serverId), launchText, 0o640, repairs ? applied : undefined);
  await writeFileAtomically(fileIn(dirs.servers, serverId), stateText, 0o600, applied);
  return record.definitionHash;
}

/**
 * A record with its process state replaced as a whole.
 * @param existing - The stored record.
 * @param state - The new process state.
 * @returns The record to store; `stateSince` moves only when the lifecycle does.
 */
function withProcessState(existing: StateRecord, state: ProcessState): StateRecord {
  const kept = { ...existing };
  delete kept.run;
  delete kept.op;
  delete kept.detail;
  const stateSince = state.lifecycle === existing.lifecycle ? existing.stateSince : new Date().toISOString();
  return { ...kept, ...state, stateSince };
}

/**
 * {@link DefinitionStore.setProcessState}.
 * @param dirs - The store's directories.
 * @param serverId - The server.
 * @param registrationId - The registration the state belongs to.
 * @param state - The new process state.
 * @returns False when the server is not registered under that identity.
 */
async function saveProcessState(dirs: Directories, serverId: string, registrationId: string, state: ProcessState): Promise<boolean> {
  const existing = await readState(dirs, serverId);
  if (existing?.registrationId !== registrationId) return false;
  const next = withProcessState(existing, state);
  const text = JSON.stringify(next);
  // A record that could not be read back would lose the run it is meant to keep.
  if (parseStateRecord(serverId, text).kind !== 'ok' || Buffer.byteLength(text) > MAX_FILE_BYTES) throw new RangeError('the process state cannot be stored');
  await writeFileAtomically(fileIn(dirs.servers, serverId), text, 0o600);
  return true;
}

/**
 * {@link DefinitionStore.confirm}.
 * @param dirs - The store's directories.
 * @param serverId - The server.
 * @param changeId - The change.
 * @returns False when the record does not hold that change.
 */
async function confirmChange(dirs: Directories, serverId: string, changeId: string): Promise<boolean> {
  const existing = await readState(dirs, serverId);
  if (existing?.changeId !== changeId) return false;
  await writeFileAtomically(fileIn(dirs.servers, serverId), JSON.stringify(existing), 0o600);
  return true;
}

/**
 * {@link DefinitionStore.confirmLaunch}.
 * @param dirs - The store's directories.
 * @param serverId - The server.
 */
async function confirmLaunchFile(dirs: Directories, serverId: string): Promise<void> {
  const path = fileIn(dirs.launch, serverId);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  await writeFileAtomically(path, text, 0o640);
}

/**
 * {@link DefinitionStore.writeStartRequest}.
 * @param dirs - The store's directories.
 * @param request - The start request.
 */
async function saveStartRequest(dirs: Directories, request: StartRequest): Promise<void> {
  const path = fileIn(dirs.start, request.serverId);
  // Read by the game user's group, as `launch/` is.
  await ensureDirectory(dirs.start, 0o750);
  await writeFileAtomically(path, JSON.stringify(request), 0o640);
}

/**
 * {@link DefinitionStore.remove}.
 * @param dirs - The store's directories.
 * @param serverId - The server.
 * @param removed - See {@link DefinitionStore.remove}.
 * @returns False when it was not registered.
 */
async function removeDefinition(dirs: Directories, serverId: string, removed?: () => void): Promise<boolean> {
  const existing = await readChangeable(dirs, serverId);
  await ensureDirectories(dirs);
  // The start request goes first: failing on it then leaves the registration, and its secrets, to be removed again.
  await ensureDirectory(dirs.start, 0o750);
  await removeFile(fileIn(dirs.start, serverId));
  await removeFile(fileIn(dirs.servers, serverId), removed);
  // Also clears a launch file that a stopped registration or removal left behind.
  await removeFile(fileIn(dirs.launch, serverId));
  return existing !== undefined;
}

/**
 * {@link DefinitionStore.loadForStart}.
 * @param dirs - The store's directories.
 * @param policy - The current policy.
 * @param serverId - The server.
 * @returns The registration to start, or why there is none.
 */
async function loadDefinition(dirs: Directories, policy: Policy, serverId: string): Promise<LoadResult> {
  fileIn(dirs.servers, serverId);
  const state = await readRecord(parseStateRecord, dirs.servers, serverId);
  if (state === undefined) return { ok: false, reason: 'not-registered' };
  if (state.kind !== 'ok') return { ok: false, reason: state.kind };
  const stored = await readRecord(parseLaunchRecord, dirs.launch, serverId);
  if (stored === undefined) return { ok: false, reason: 'mismatch' };
  if (stored.kind !== 'ok') return { ok: false, reason: stored.kind };
  return checkForStart(state.record, stored.record.definitionHash, stored.record.registration, policy);
}

/**
 * {@link DefinitionStore.isWhole}.
 * @param dirs - The store's directories.
 * @param serverId - The server.
 * @returns Whether both files are there and agree.
 */
async function wholeDefinition(dirs: Directories, serverId: string): Promise<boolean> {
  fileIn(dirs.servers, serverId);
  const state = await readRecord(parseStateRecord, dirs.servers, serverId);
  const stored = await readRecord(parseLaunchRecord, dirs.launch, serverId);
  if (state?.kind !== 'ok' || stored?.kind !== 'ok') return false;
  return recordsAgree(state.record, stored.record.definitionHash, stored.record.registration);
}

/**
 * The servers that have a state file. Temporary files end in `.tmp`, so they are not among them.
 * @param dirs - The store's directories.
 * @returns Their IDs.
 */
function storedIds(dirs: Directories): string[] {
  try {
    return readdirSync(dirs.servers)
      .filter((name) => name.endsWith('.json') && SERVER_ID.test(name.slice(0, -5)))
      .map((name) => name.slice(0, -5));
  } catch (error) {
    // The directory is created by the first registration.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * {@link DefinitionStore.list}.
 * @param dirs - The store's directories.
 * @returns The records that can be read, and the servers whose record cannot.
 */
async function listDefinitions(dirs: Directories): Promise<DefinitionList> {
  const ids = storedIds(dirs);
  const found = await Promise.allSettled(ids.map((serverId) => readState(dirs, serverId)));
  return {
    // One removed since the listing is simply gone.
    records: found.flatMap((result) => (result.status === 'fulfilled' && result.value !== undefined ? [result.value] : [])),
    unreadable: ids.filter((_, index) => found[index]?.status === 'rejected'),
  };
}

/**
 * {@link DefinitionStore.count}.
 * @param dirs - The store's directories.
 * @returns The number of state files, or undefined when they cannot be listed.
 */
function countServers(dirs: Directories): number | undefined {
  try {
    return storedIds(dirs).length;
  } catch {
    // A fault `health` must show.
    return undefined;
  }
}

/**
 * Creates the store under the supervisor's state directory: `servers/` (the supervisor only), and
 * `launch/` and `start/` (also read by the game user's group, which the installation gives them).
 * @param stateDir - The state directory, which must exist.
 * @param policy - The policy from the root-owned file.
 * @returns The store.
 */
export function createDefinitionStore(stateDir: string, policy: Policy): DefinitionStore {
  const dirs: Directories = { servers: join(stateDir, 'servers'), launch: join(stateDir, 'launch'), start: join(stateDir, 'start') };
  return {
    save: (serverId, entry, hooks) => saveDefinition(dirs, serverId, entry, hooks),
    setProcessState: (serverId, registrationId, state) => saveProcessState(dirs, serverId, registrationId, state),
    writeStartRequest: (request) => saveStartRequest(dirs, request),
    list: () => listDefinitions(dirs),
    setHold: (record, holdUntil, written) =>
      writeFileAtomically(fileIn(dirs.servers, record.serverId), JSON.stringify({ ...record, holdUntil }), 0o600, written),
    confirm: (serverId, changeId) => confirmChange(dirs, serverId, changeId),
    confirmLaunch: (serverId) => confirmLaunchFile(dirs, serverId),
    read: (serverId) => readState(dirs, serverId),
    remove: (serverId, removed) => removeDefinition(dirs, serverId, removed),
    loadForStart: (serverId) => loadDefinition(dirs, policy, serverId),
    isWhole: (serverId) => wholeDefinition(dirs, serverId),
    count: () => countServers(dirs),
  };
}
