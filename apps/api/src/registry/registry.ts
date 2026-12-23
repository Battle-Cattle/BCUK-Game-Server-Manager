import { randomUUID } from 'node:crypto';
import Value from 'typebox/value';
import { canonicalDirectory, pathsOverlap } from '@gsm/contract/runtime';
import type { Db } from '../db/database.ts';
import { ConfigSchemaError, type ConfigSchemaRegistry } from '../db/config-schemas.ts';
import {
  DESIRED_STATES,
  NewServerSchema,
  OBSERVED_STATES,
  RegistryError,
  ServerUpdateSchema,
  type DesiredState,
  type NewServer,
  type ObservedState,
  type ServerPort,
  type ServerRecord,
  type ServerRef,
  type ServerUpdate,
} from './types.ts';

interface ServerRow {
  id: string;
  registration_id: string;
  display_name: string;
  game: string;
  edition: string;
  implementation: string;
  install_dir: string;
  data_dir: string;
  working_dir: string;
  launch: string;
  runtime_requirements: string;
  resource_limits: string;
  install_source: 'manager' | 'imported';
  desired_state: DesiredState;
  observed_state: ObservedState;
  game_schema_version: number;
  game_data: string;
  ports: string;
  created_at: string;
  updated_at: string;
}

/** One statement for a server and its ports, so a read sees a single snapshot (WAL readers do not block writers). */
const SELECT_SERVER = `SELECT s.*, (SELECT json_group_array(json_object('name', name, 'port', port, 'protocol', protocol))
    FROM (SELECT name, port, protocol FROM server_ports WHERE server_id = s.id ORDER BY name)) AS ports FROM servers s`;

/** The stored shape of a server before the fields the caller may leave out are filled in. */
type Resolved = Omit<ServerRecord, 'registrationId' | 'desiredState' | 'observedState' | 'createdAt' | 'updatedAt'>;

/**
 * Canonicalises one path field or refuses the request.
 * @param field - The field name, for the message.
 * @param path - The path as supplied.
 * @returns The canonical path.
 */
function mustCanonicalise(field: string, path: string): string {
  const canonical = canonicalDirectory(path);
  if (canonical === undefined) throw new RegistryError('invalid', `${field} must be an absolute path to an existing directory (no ".." segment)`);
  return canonical;
}

/**
 * Fills defaults (the data and working directories default to the install directory),
 * canonicalises every path and validates the game block against the adapter's newest schema.
 * @param input - A validated new server, or the merge of a stored one with an update.
 * @param schemas - The adapters' versioned schemas.
 * @returns The record fields to store.
 */
function resolve(input: NewServer, schemas: ConfigSchemaRegistry): Resolved {
  const installDir = mustCanonicalise('installDir', input.installDir);
  const game = schemas.upgrade(input.game, { version: schemas.currentVersion(input.game), data: input.gameData });
  return {
    id: input.id,
    displayName: input.displayName,
    game: input.game,
    edition: input.edition,
    implementation: input.implementation,
    installDir,
    dataDir: input.dataDir === undefined ? installDir : mustCanonicalise('dataDir', input.dataDir),
    workingDir: input.workingDir === undefined ? installDir : mustCanonicalise('workingDir', input.workingDir),
    launch: input.launch,
    runtimeRequirements: input.runtimeRequirements ?? {},
    resourceLimits: input.resourceLimits ?? {},
    ports: input.ports,
    installSource: input.installSource,
    gameSchemaVersion: game.version,
    gameData: game.data,
  };
}

/**
 * Whether any of a server's install or data directories is, or lies inside or around, another server's.
 * Stored paths of the others are resolved again: a symlink made since may now alias them (one that
 * no longer resolves is compared as stored).
 * @param db - The open database.
 * @param id - The server being checked, whose own row is skipped.
 * @param mine - The canonical install and data directories to test.
 * @param skipDrifted - Compare each peer directory by where it resolves now, and ignore one that no longer
 * resolves at all. Use-time verification sets it: a peer repointed elsewhere cannot block a healthy server, one
 * repointed into this server's directories still overlaps, and an unresolvable one is refused at its own verification.
 * @returns True when one overlaps another server's.
 */
function overlapsOthers(db: Db, id: string, mine: readonly string[], skipDrifted = false): boolean {
  const others = db.prepare('SELECT install_dir, data_dir FROM servers WHERE id <> ?').all(id) as unknown as Pick<ServerRow, 'install_dir' | 'data_dir'>[];
  const stored = others.flatMap((other) => [other.install_dir, other.data_dir]);
  const theirs = skipDrifted
    ? stored.flatMap((dir) => canonicalDirectory(dir) ?? [])
    : stored.map((dir) => canonicalDirectory(dir) ?? dir);
  return mine.some((dir) => theirs.some((other) => pathsOverlap(dir, other)));
}

/**
 * Refuses a server whose install or data directory is, or lies inside or around, another server's.
 * @param db - The open database.
 * @param server - The server being stored.
 */
function checkDirectories(db: Db, server: Resolved): void {
  if (overlapsOthers(db, server.id, [server.installDir, server.dataDir])) {
    throw new RegistryError('directory_overlap', 'an install or data directory overlaps another server');
  }
}

/**
 * Refuses duplicate port names within a server and any protocol and port another server holds.
 * @param db - The open database.
 * @param server - The server being stored.
 */
function checkPorts(db: Db, server: Resolved): void {
  if (new Set(server.ports.map((port) => port.name)).size !== server.ports.length) throw new RegistryError('invalid', 'port names must be unique within a server');
  if (new Set(server.ports.map((port) => `${port.protocol}/${String(port.port)}`)).size !== server.ports.length) {
    throw new RegistryError('port_conflict', 'a protocol and port can be claimed only once within a server');
  }
  const taken = db.prepare('SELECT 1 FROM server_ports WHERE protocol = ? AND port = ? AND server_id <> ?');
  for (const { protocol, port } of server.ports) {
    if (taken.get(protocol, port, server.id)) throw new RegistryError('port_conflict', `${protocol} port ${String(port)} is already claimed by another server`);
  }
}

/**
 * Replaces a server's port rows.
 * @param db - The open database.
 * @param id - The server.
 * @param ports - Its ports.
 */
function writePorts(db: Db, id: string, ports: readonly ServerPort[]): void {
  db.prepare('DELETE FROM server_ports WHERE server_id = ?').run(id);
  const insert = db.prepare('INSERT INTO server_ports (server_id, name, port, protocol) VALUES (?, ?, ?, ?)');
  for (const { name, port, protocol } of ports) insert.run(id, name, port, protocol);
}

/**
 * Brings a stored game block to the adapter's newest schema version in memory (nothing is written).
 * @param schemas - The adapters' versioned schemas.
 * @param row - The server row.
 * @param tolerant - When true, an unreadable block is reported on the record instead of thrown.
 * @returns The game block fields of the record.
 */
function readGameBlock(schemas: ConfigSchemaRegistry, row: ServerRow, tolerant: boolean): Pick<ServerRecord, 'gameSchemaVersion' | 'gameData' | 'configError'> {
  try {
    const game = schemas.upgrade(row.game, { version: row.game_schema_version, data: JSON.parse(row.game_data) });
    return { gameSchemaVersion: game.version, gameData: game.data };
  } catch (error) {
    if (!tolerant || !(error instanceof ConfigSchemaError)) throw error;
    return { gameSchemaVersion: row.game_schema_version, gameData: undefined, configError: error.code };
  }
}

/**
 * Converts a stored row to a record.
 * @param schemas - The adapters' versioned schemas.
 * @param row - The server row, with its ports.
 * @param tolerant - Report an unreadable game block on the record instead of throwing.
 * @returns The record.
 */
function toRecord(schemas: ConfigSchemaRegistry, row: ServerRow, tolerant = false): ServerRecord {
  return {
    id: row.id,
    registrationId: row.registration_id,
    displayName: row.display_name,
    game: row.game,
    edition: row.edition,
    implementation: row.implementation,
    installDir: row.install_dir,
    dataDir: row.data_dir,
    workingDir: row.working_dir,
    launch: JSON.parse(row.launch) as ServerRecord['launch'],
    runtimeRequirements: JSON.parse(row.runtime_requirements) as ServerRecord['runtimeRequirements'],
    resourceLimits: JSON.parse(row.resource_limits) as ServerRecord['resourceLimits'],
    ports: JSON.parse(row.ports) as ServerPort[],
    installSource: row.install_source,
    desiredState: row.desired_state,
    observedState: row.observed_state,
    ...readGameBlock(schemas, row, tolerant),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Reads one server row.
 * @param db - The open database.
 * @param id - The server id.
 * @returns The row, or `undefined`.
 */
function findRow(db: Db, id: string): ServerRow | undefined {
  return db.prepare(`${SELECT_SERVER} WHERE s.id = ?`).get(id) as ServerRow | undefined;
}

/**
 * Reads the row of one registration.
 * @param db - The open database.
 * @param server - The server and the registration the caller means.
 * @returns The row.
 * @throws {RegistryError} `not_found` when the id is not registered, `stale_registration` when it has been registered again since.
 */
function mustFind(db: Db, server: ServerRef): ServerRow {
  const row = findRow(db, server.id);
  if (!row) throw new RegistryError('not_found', `server "${server.id}" does not exist`);
  if (row.registration_id !== server.registrationId) throw new RegistryError('stale_registration', `server "${server.id}" has been registered again since`);
  return row;
}

/**
 * Registers a server. Duplicate ids, overlapping directories and port conflicts are refused; a new
 * server is desired `stopped` and observed `unknown`.
 * @param db - The open database.
 * @param schemas - The adapters' versioned schemas.
 * @param input - The server to register.
 * @returns The stored record.
 * @throws {RegistryError} When the input is invalid or conflicts with another server.
 */
export function createServer(db: Db, schemas: ConfigSchemaRegistry, input: NewServer): ServerRecord {
  if (!Value.Check(NewServerSchema, input)) throw new RegistryError('invalid', 'server fields do not match the registry schema');
  const server = resolve(input, schemas);
  const now = new Date().toISOString();
  return db.transaction(() => {
    if (findRow(db, server.id)) throw new RegistryError('duplicate_id', `server "${server.id}" already exists`);
    checkDirectories(db, server);
    checkPorts(db, server);
    db.prepare(
      `INSERT INTO servers (id, registration_id, display_name, game, edition, implementation, install_dir, data_dir, working_dir, launch,
         runtime_requirements, resource_limits, install_source, game_schema_version, game_data, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      server.id, randomUUID(), server.displayName, server.game, server.edition, server.implementation, server.installDir, server.dataDir,
      server.workingDir, JSON.stringify(server.launch), JSON.stringify(server.runtimeRequirements), JSON.stringify(server.resourceLimits),
      server.installSource, server.gameSchemaVersion, JSON.stringify(server.gameData), now, now,
    );
    writePorts(db, server.id, server.ports);
    return toRecord(schemas, findRow(db, server.id) as ServerRow);
  });
}

/**
 * Reads one server.
 * @param db - The open database.
 * @param schemas - The adapters' versioned schemas.
 * @param id - The server id.
 * @returns The record, or `undefined` when there is none.
 */
export function getServer(db: Db, schemas: ConfigSchemaRegistry, id: string): ServerRecord | undefined {
  const row = findRow(db, id);
  return row ? toRecord(schemas, row) : undefined;
}

/**
 * Lists every server in a stable order. A server whose game block cannot be read is still listed,
 * with `configError` set and no game data, so one bad row neither hides itself nor fails the list.
 * @param db - The open database.
 * @param schemas - The adapters' versioned schemas.
 * @returns The records.
 */
export function listServers(db: Db, schemas: ConfigSchemaRegistry): ServerRecord[] {
  const rows = db.prepare(`${SELECT_SERVER} ORDER BY s.id`).all() as unknown as ServerRow[];
  return rows.map((row) => toRecord(schemas, row, true));
}

/**
 * Changes a server's editable fields, re-checking directories and ports against the others. The
 * id, game and install source are fixed, and the lifecycle states have their own functions.
 * @param db - The open database.
 * @param schemas - The adapters' versioned schemas.
 * @param target - The registration to change.
 * @param update - The fields to change.
 * @returns The stored record.
 * @throws {RegistryError} When the server is missing, the update is invalid or it conflicts.
 */
export function updateServer(db: Db, schemas: ConfigSchemaRegistry, target: ServerRef, update: ServerUpdate): ServerRecord {
  const { id } = target;
  if (!Value.Check(ServerUpdateSchema, update)) throw new RegistryError('invalid', 'update fields do not match the registry schema');
  const changes = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined)) as ServerUpdate;
  return db.transaction(() => {
    const row = mustFind(db, target);
    // Read tolerantly so a corrupt game block can be repaired by supplying a replacement.
    const current = toRecord(schemas, row, true);
    if (current.configError !== undefined && (current.configError === 'newer_than_known' || changes.gameData === undefined)) {
      throw new RegistryError('invalid', 'the stored game block cannot be read; only a replacement game block can update this server, and not one newer than this build knows');
    }
    // Directories already default to the install dir when stored, so an update only replaces what it names.
    const merged: NewServer = { ...current, ports: [...current.ports], ...changes, gameData: changes.gameData === undefined ? current.gameData : changes.gameData };
    const server = resolve(merged, schemas);
    checkDirectories(db, server);
    checkPorts(db, server);
    db.prepare(
      `UPDATE servers SET display_name = ?, edition = ?, implementation = ?, install_dir = ?, data_dir = ?, working_dir = ?,
         launch = ?, runtime_requirements = ?, resource_limits = ?, game_schema_version = ?, game_data = ?, updated_at = ? WHERE id = ?`,
    ).run(
      server.displayName, server.edition, server.implementation, server.installDir, server.dataDir, server.workingDir,
      JSON.stringify(server.launch), JSON.stringify(server.runtimeRequirements), JSON.stringify(server.resourceLimits),
      server.gameSchemaVersion, JSON.stringify(server.gameData), new Date().toISOString(), id,
    );
    writePorts(db, id, server.ports);
    return toRecord(schemas, findRow(db, id) as ServerRow);
  });
}

/**
 * Sets one lifecycle column, leaving the other untouched.
 * @param db - The open database.
 * @param column - The column to set.
 * @param server - The registration.
 * @param value - The state, already checked.
 */
function setState(db: Db, column: 'desired_state' | 'observed_state', server: ServerRef, value: string): void {
  db.transaction(() => {
    mustFind(db, server);
    db.prepare(`UPDATE servers SET ${column} = ?, updated_at = ? WHERE id = ?`).run(value, new Date().toISOString(), server.id);
  });
}

/**
 * Records what the manager wants the supervisor to keep true. It says nothing about what is happening.
 * @param db - The open database.
 * @param server - The registration.
 * @param state - The desired state.
 * @throws {RegistryError} When the server is missing or registered again, or the state is unknown.
 */
export function setDesiredState(db: Db, server: ServerRef, state: DesiredState): void {
  if (!DESIRED_STATES.includes(state)) throw new RegistryError('invalid', 'unknown desired state');
  setState(db, 'desired_state', server, state);
}

/**
 * Records what the supervisor last reported. A start request never sets this to `running`.
 * @param db - The open database.
 * @param server - The registration the report is about.
 * @param state - The observed state.
 * @throws {RegistryError} When the server is missing or registered again, or the state is unknown.
 */
export function setObservedState(db: Db, server: ServerRef, state: ObservedState): void {
  if (!OBSERVED_STATES.includes(state)) throw new RegistryError('invalid', 'unknown observed state');
  setState(db, 'observed_state', server, state);
}

/**
 * Deletes a server's registry record and ports. Game files are never touched here: removing them
 * is a separate, explicit operation.
 * @param db - The open database.
 * @param server - The registration to delete, so a late confirmation cannot remove its replacement.
 * @param confirm - Must equal the server id, so a delete is always a deliberate act.
 * @throws {RegistryError} When the confirmation does not match, or the server is missing or registered again.
 */
export function deleteServer(db: Db, server: ServerRef, confirm: string): void {
  if (confirm !== server.id) throw new RegistryError('confirmation_required', 'deleting a server needs its id as confirmation');
  db.transaction(() => {
    mustFind(db, server);
    db.prepare('DELETE FROM servers WHERE id = ?').run(server.id);
  });
}

/**
 * Re-establishes a registered server's directory identity immediately before use (#98). Registration
 * proves only that the directories were distinct then; a writer able to change a path can alias it
 * afterwards. Every consumer that launches, writes, backs up or deletes under a registered
 * directory calls this first and uses the returned record's paths, never an earlier read. Each
 * install, data and working directory is resolved again by the operating system and must still equal
 * its registration, and the install and data directories must not overlap another server's.
 *
 * This narrows the window between check and use but cannot close it: a consumer opens the verified
 * path promptly and keeps its own file handles (or `openat`-style access) where it can.
 * @param db - The open database.
 * @param schemas - The adapters' versioned schemas.
 * @param id - The server.
 * @returns The record read now, whose directories were verified just before it was returned.
 * @throws {RegistryError} `not_found` for an unknown server; `directory_changed` when a directory no
 * longer resolves to its registered path or is now claimed by another server.
 */
export function verifyServerDirectories(db: Db, schemas: ConfigSchemaRegistry, id: string): ServerRecord {
  const row = findRow(db, id);
  if (!row) throw new RegistryError('not_found', `server "${id}" does not exist`);
  const record = toRecord(schemas, row, true);
  for (const dir of [record.installDir, record.dataDir, record.workingDir]) {
    if (canonicalDirectory(dir) !== dir) throw new RegistryError('directory_changed', 'a registered directory no longer resolves to its registered path');
  }
  if (overlapsOthers(db, id, [record.installDir, record.dataDir], true)) {
    throw new RegistryError('directory_changed', 'a registered directory is now claimed by another server');
  }
  return record;
}
