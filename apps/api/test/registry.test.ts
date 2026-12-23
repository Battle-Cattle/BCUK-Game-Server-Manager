import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import Type from 'typebox';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createConfigSchemaRegistry, type ConfigSchemaRegistry } from '../src/db/config-schemas.ts';
import type { Db } from '../src/db/database.ts';
import { openDatabase } from '../src/db/database.ts';
import { migrate } from '../src/db/migrate.ts';
import { canonicalDirectory, pathsOverlap } from '@gsm/contract/runtime';
import { createServer, deleteServer, getServer, listServers, setDesiredState, setObservedState, updateServer, verifyServerDirectories } from '../src/registry/registry.ts';
import { RegistryError, type NewServer, type ServerRef } from '../src/registry/types.ts';

let dir: string;
let db: Db;
let schemas: ConfigSchemaRegistry;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'gsm-registry-')));
  db = openDatabase(':memory:');
  migrate(db);
  schemas = createConfigSchemaRegistry({
    nullable: [{ version: 1, schema: Type.Union([Type.Null(), Type.Object({ a: Type.String() })]) }],
    mock: [
      { version: 1, schema: Type.Object({ motd: Type.String() }) },
      { version: 2, schema: Type.Object({ motd: Type.String(), slots: Type.Integer() }), upgrade: (previous) => ({ ...(previous as object), slots: 10 }) },
    ],
  });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Builds a valid server input, with its own directory and port.
 * @param id - The server id.
 * @param port - Its game port.
 * @param overrides - Fields to replace.
 * @returns The input.
 */
function input(id: string, port: number, overrides: Partial<NewServer> = {}): NewServer {
  const made: NewServer = {
    id,
    displayName: `Server ${id}`,
    game: 'mock',
    edition: 'vanilla',
    implementation: 'mock-server',
    installDir: join(dir, id),
    launch: { executable: '/usr/bin/mock', args: ['--serve'], env: {} },
    ports: [{ name: 'game', port, protocol: 'tcp' }],
    installSource: 'manager',
    gameData: { motd: 'hi', slots: 20 },
    ...overrides,
  };
  // Registration needs existing directories, so create them (a path that cannot be created is left for the test).
  for (const path of [made.installDir, made.dataDir, made.workingDir]) {
    if (path === undefined) continue;
    try {
      mkdirSync(path, { recursive: true });
    } catch {
      // for example a dangling symlink: the registry must refuse it
    }
  }
  return made;
}

/**
 * The registration a server id holds now; for an id that is not registered, one that matches nothing.
 * @param id - The server id.
 * @returns The reference.
 */
function ref(id: string): ServerRef {
  // Read straight from the table: some tests leave a game block no record can be built from.
  const row = db.prepare('SELECT registration_id FROM servers WHERE id = ?').get(id) as { registration_id: string } | undefined;
  return { id, registrationId: row?.registration_id ?? 'none' };
}

/**
 * Runs a function and returns the registry error code it raised.
 * @param fn - The function.
 * @returns The code, or `undefined` when nothing was raised.
 */
function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof RegistryError ? error.code : `other:${String(error)}`;
  }
  return undefined;
}

describe('registering servers', () => {
  it('stores a server desired stopped and observed unknown, with defaults filled in', () => {
    const server = createServer(db, schemas, input('a', 25565));
    expect(server).toMatchObject({ id: 'a', desiredState: 'stopped', observedState: 'unknown', installDir: join(dir, 'a'), dataDir: join(dir, 'a'), workingDir: join(dir, 'a'), gameSchemaVersion: 2 });
    expect(server.ports).toEqual([{ name: 'game', port: 25565, protocol: 'tcp' }]);
    expect(getServer(db, schemas, 'a')).toEqual(server);
    expect(getServer(db, schemas, 'missing')).toBeUndefined();
  });

  it('allows several independent instances of one game', () => {
    createServer(db, schemas, input('a', 25565));
    createServer(db, schemas, input('b', 25566));
    expect(listServers(db, schemas).map((s) => s.id)).toEqual(['a', 'b']);
  });

  it('rejects a duplicate id', () => {
    createServer(db, schemas, input('a', 25565));
    expect(codeOf(() => createServer(db, schemas, input('a', 25566, { installDir: join(dir, 'other') })))).toBe('duplicate_id');
  });

  it('rejects overlapping installation and data directories, in either direction', () => {
    createServer(db, schemas, input('a', 25565, { dataDir: join(dir, 'a-data') }));
    expect(codeOf(() => createServer(db, schemas, input('b', 25566, { installDir: join(dir, 'a', 'nested') })))).toBe('directory_overlap');
    expect(codeOf(() => createServer(db, schemas, input('c', 25567, { installDir: dir })))).toBe('directory_overlap');
    expect(codeOf(() => createServer(db, schemas, input('d', 25568, { dataDir: join(dir, 'a-data') })))).toBe('directory_overlap');
    expect(listServers(db, schemas)).toHaveLength(1);
  });

  it('allows sibling directories whose names share a prefix', () => {
    createServer(db, schemas, input('a', 25565));
    expect(() => createServer(db, schemas, input('b', 25566, { installDir: join(dir, 'a2') }))).not.toThrow();
  });

  it('rejects a port another server holds, per protocol, and leaves nothing behind', () => {
    createServer(db, schemas, input('a', 25565));
    expect(codeOf(() => createServer(db, schemas, input('b', 25565)))).toBe('port_conflict');
    expect(getServer(db, schemas, 'b')).toBeUndefined();
    expect(() => createServer(db, schemas, input('c', 25565, { ports: [{ name: 'game', port: 25565, protocol: 'udp' }] }))).not.toThrow();
  });

  it('rejects repeated port names, bad paths and a malformed record', () => {
    const twice = [{ name: 'game', port: 1000, protocol: 'tcp' as const }, { name: 'game', port: 1001, protocol: 'tcp' as const }];
    expect(codeOf(() => createServer(db, schemas, input('a', 1, { ports: twice })))).toBe('invalid');
    expect(codeOf(() => createServer(db, schemas, input('a', 1, { installDir: 'relative/dir' })))).toBe('invalid');
    expect(codeOf(() => createServer(db, schemas, input('a', 1, { installDir: `${dir}/x/../y` })))).toBe('invalid');
    expect(codeOf(() => createServer(db, schemas, input('A b', 1)))).toBe('invalid');
    expect(codeOf(() => createServer(db, schemas, input('a', 70000)))).toBe('invalid');
  });

  it('rejects one protocol and port claimed twice inside a server, but allows tcp and udp together', () => {
    const twice = [{ name: 'game', port: 1000, protocol: 'tcp' as const }, { name: 'query', port: 1000, protocol: 'tcp' as const }];
    expect(codeOf(() => createServer(db, schemas, input('a', 1, { ports: twice })))).toBe('port_conflict');
    const both = [{ name: 'game', port: 1000, protocol: 'tcp' as const }, { name: 'query', port: 1000, protocol: 'udp' as const }];
    createServer(db, schemas, input('b', 1, { ports: both }));
    expect(codeOf(() => updateServer(db, schemas, ref('b'), { ports: twice }))).toBe('port_conflict');
  });

  it('rejects game data that does not match the adapter schema, and an unknown adapter', () => {
    expect(() => createServer(db, schemas, input('a', 1, { gameData: { motd: 5 } }))).toThrow(/does not match/);
    expect(() => createServer(db, schemas, input('a', 1, { game: 'nope' }))).toThrow(/no configuration schema/);
  });
});

describe('desired and observed state', () => {
  it('update independently, so a start request is never a started server', () => {
    createServer(db, schemas, input('a', 25565));
    setDesiredState(db, ref('a'), 'running');
    expect(getServer(db, schemas, 'a')).toMatchObject({ desiredState: 'running', observedState: 'unknown' });
    setObservedState(db, ref('a'), 'running');
    setDesiredState(db, ref('a'), 'stopped');
    expect(getServer(db, schemas, 'a')).toMatchObject({ desiredState: 'stopped', observedState: 'running' });
  });

  it('refuses unknown states and missing servers', () => {
    createServer(db, schemas, input('a', 25565));
    expect(codeOf(() => {
      setDesiredState(db, ref('a'), 'paused' as never);
    })).toBe('invalid');
    expect(codeOf(() => {
      setObservedState(db, ref('a'), 'guessing' as never);
    })).toBe('invalid');
    expect(codeOf(() => {
      setDesiredState(db, ref('zzz'), 'running');
    })).toBe('not_found');
    expect(codeOf(() => {
      setObservedState(db, ref('zzz'), 'running');
    })).toBe('not_found');
  });
});

describe('registration identity (#97)', () => {
  it('rejects work meant for a registration that was deleted and replaced under the same id', () => {
    const old = createServer(db, schemas, input('a', 25565));
    deleteServer(db, old, 'a');
    const replacement = createServer(db, schemas, input('a', 25565));
    expect(replacement.registrationId).not.toBe(old.registrationId);
    for (const stale of [
      () => {
        setDesiredState(db, old, 'running');
      },
      () => {
        setObservedState(db, old, 'failed');
      },
      () => {
        updateServer(db, schemas, old, { displayName: 'late' });
      },
      () => {
        deleteServer(db, old, 'a');
      },
    ]) {
      expect(codeOf(stale)).toBe('stale_registration');
    }
    expect(getServer(db, schemas, 'a')).toEqual(replacement);
  });

  it('keeps the identity through changes', () => {
    const made = createServer(db, schemas, input('a', 25565));
    setObservedState(db, made, 'running');
    expect(updateServer(db, schemas, made, { displayName: 'renamed' }).registrationId).toBe(made.registrationId);
  });
});

describe('metadata versioning', () => {
  it('round-trips game metadata through the versioned schema and upgrades old blocks on read', () => {
    createServer(db, schemas, input('a', 25565));
    expect(getServer(db, schemas, 'a')?.gameData).toEqual({ motd: 'hi', slots: 20 });
    db.prepare('UPDATE servers SET game_schema_version = 1, game_data = ? WHERE id = ?').run('{"motd":"old"}', 'a');
    expect(getServer(db, schemas, 'a')).toMatchObject({ gameSchemaVersion: 2, gameData: { motd: 'old', slots: 10 } });
  });

  it('refuses to read a block newer than the build knows', () => {
    createServer(db, schemas, input('a', 25565));
    db.prepare('UPDATE servers SET game_schema_version = 9 WHERE id = ?').run('a');
    expect(() => getServer(db, schemas, 'a')).toThrow(/newer than this build knows/);
  });

  it('lists a server with an unreadable game block as config invalid instead of failing the list', () => {
    createServer(db, schemas, input('a', 25565));
    createServer(db, schemas, input('b', 25566));
    db.prepare('UPDATE servers SET game_schema_version = 9 WHERE id = ?').run('a');
    const listed = listServers(db, schemas);
    expect(listed.map((server) => server.id)).toEqual(['a', 'b']);
    expect(listed[0]).toMatchObject({ configError: 'newer_than_known', gameData: undefined });
    expect(listed[1]?.configError).toBeUndefined();
  });

  it('ignores undefined entries in an update instead of wiping stored fields', () => {
    createServer(db, schemas, input('a', 25565));
    const updated = updateServer(db, schemas, ref('a'), { ports: undefined, installDir: undefined, displayName: 'Kept' });
    expect(updated).toMatchObject({ displayName: 'Kept', installDir: join(dir, 'a') });
    expect(updated.ports).toEqual([{ name: 'game', port: 25565, protocol: 'tcp' }]);
  });

  it('repairs an unreadable game block only by a replacement, never one newer than this build', () => {
    createServer(db, schemas, input('a', 25565));
    db.prepare('UPDATE servers SET game_data = ? WHERE id = ?').run('{"motd":5}', 'a');
    expect(codeOf(() => updateServer(db, schemas, ref('a'), { displayName: 'x' }))).toBe('invalid');
    expect(updateServer(db, schemas, ref('a'), { gameData: { motd: 'fixed', slots: 1 } }).gameData).toEqual({ motd: 'fixed', slots: 1 });
    db.prepare('UPDATE servers SET game_schema_version = 9 WHERE id = ?').run('a');
    expect(codeOf(() => updateServer(db, schemas, ref('a'), { gameData: { motd: 'x', slots: 1 } }))).toBe('invalid');
  });

  it('keeps an explicit null game block on update', () => {
    createServer(db, schemas, input('n', 25570, { game: 'nullable', gameData: { a: 'x' } }));
    expect(updateServer(db, schemas, ref('n'), { gameData: null }).gameData).toBeNull();
    expect(updateServer(db, schemas, ref('n'), { displayName: 'Same data' }).gameData).toBeNull();
  });
});

describe('updating and deleting', () => {
  it('changes editable fields and keeps the rest, including the states', () => {
    createServer(db, schemas, input('a', 25565));
    setObservedState(db, ref('a'), 'running');
    const updated = updateServer(db, schemas, ref('a'), { displayName: 'Renamed', ports: [{ name: 'game', port: 25570, protocol: 'tcp' }], gameData: { motd: 'new', slots: 5 } });
    expect(updated).toMatchObject({ displayName: 'Renamed', observedState: 'running', gameData: { motd: 'new', slots: 5 } });
    expect(updated.ports).toEqual([{ name: 'game', port: 25570, protocol: 'tcp' }]);
  });

  it('keeps its own ports and directories without conflicting with itself', () => {
    createServer(db, schemas, input('a', 25565));
    expect(() => updateServer(db, schemas, ref('a'), { displayName: 'Same' })).not.toThrow();
  });

  it('applies the same conflict rules as registration, rolling back on failure', () => {
    createServer(db, schemas, input('a', 25565));
    createServer(db, schemas, input('b', 25566));
    expect(codeOf(() => updateServer(db, schemas, ref('b'), { ports: [{ name: 'game', port: 25565, protocol: 'tcp' }] }))).toBe('port_conflict');
    expect(codeOf(() => updateServer(db, schemas, ref('b'), { installDir: join(dir, 'a') }))).toBe('directory_overlap');
    expect(getServer(db, schemas, 'b')?.ports).toEqual([{ name: 'game', port: 25566, protocol: 'tcp' }]);
    expect(codeOf(() => updateServer(db, schemas, ref('zzz'), { displayName: 'x' }))).toBe('not_found');
    expect(codeOf(() => updateServer(db, schemas, ref('a'), Object.assign({ displayName: 'x' }, { id: 'other' })))).toBe('invalid');
  });

  it('deletes only with the id as confirmation and frees its ports', () => {
    createServer(db, schemas, input('a', 25565));
    expect(codeOf(() => {
      deleteServer(db, ref('a'), 'yes');
    })).toBe('confirmation_required');
    expect(getServer(db, schemas, 'a')).toBeDefined();
    deleteServer(db, ref('a'), 'a');
    expect(getServer(db, schemas, 'a')).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM server_ports').get()).toEqual({ n: 0 });
    expect(codeOf(() => {
      deleteServer(db, ref('a'), 'a');
    })).toBe('not_found');
    expect(() => createServer(db, schemas, input('b', 25565))).not.toThrow();
  });
});

describe('directory canonicalisation', () => {
  it('resolves symlinks so a link cannot hide an overlap', () => {
    const real = join(dir, 'real');
    mkdirSync(real);
    symlinkSync(real, join(dir, 'link'));
    createServer(db, schemas, input('a', 25565, { installDir: real }));
    expect(codeOf(() => createServer(db, schemas, input('b', 25566, { installDir: join(dir, 'link', 'inner') })))).toBe('directory_overlap');
  });

  it('refuses a directory that does not exist, a file, and a dangling symlink', () => {
    const missing = input('a', 25565);
    rmSync(missing.installDir, { recursive: true });
    expect(codeOf(() => createServer(db, schemas, missing))).toBe('invalid');
    writeFileSync(join(dir, 'file'), '');
    expect(codeOf(() => createServer(db, schemas, input('b', 25566, { installDir: join(dir, 'file') })))).toBe('invalid');
    symlinkSync(join(dir, 'future'), join(dir, 'dangling'));
    expect(codeOf(() => createServer(db, schemas, input('c', 25567, { installDir: join(dir, 'dangling') })))).toBe('invalid');
    expect(listServers(db, schemas)).toHaveLength(0);
  });

  it('compares stored directories again, so a symlink made later cannot alias them', () => {
    createServer(db, schemas, input('a', 25565, { installDir: join(dir, 'x') }));
    rmSync(join(dir, 'x'), { recursive: true });
    mkdirSync(join(dir, 'real'));
    symlinkSync(join(dir, 'real'), join(dir, 'x'));
    expect(codeOf(() => createServer(db, schemas, input('b', 25566, { installDir: join(dir, 'real', 'sub') })))).toBe('directory_overlap');
  });

  it('compares a stored directory that no longer resolves as it was stored, without blocking others', () => {
    createServer(db, schemas, input('a', 25565));
    rmSync(join(dir, 'a'), { recursive: true });
    expect(() => createServer(db, schemas, input('b', 25566))).not.toThrow();
    expect(codeOf(() => createServer(db, schemas, input('c', 25567, { installDir: join(dir, 'a') })))).toBe('directory_overlap');
  });

  it.skipIf(sep === '\\')('accepts a POSIX directory whose name looks like a parent component after a backslash', () => {
    mkdirSync(join(dir, '..\\inst'));
    expect(canonicalDirectory(join(dir, '..\\inst'))).toBe(join(dir, '..\\inst'));
  });

  it('keeps a literal backslash in a directory name', () => {
    mkdirSync(join(dir, '\\inst'));
    expect(canonicalDirectory(join(dir, '\\inst'))).toBe(join(dir, '\\inst'));
  });

  it('refuses relative paths, traversal and NUL, and compares paths by segment', () => {
    expect(canonicalDirectory('rel')).toBeUndefined();
    expect(canonicalDirectory('/a/../b')).toBeUndefined();
    expect(canonicalDirectory('/a\0b')).toBeUndefined();
    expect(canonicalDirectory('/')).toBe('/');
    expect(pathsOverlap('/a/b', '/a/b')).toBe(true);
    expect(pathsOverlap('/a', '/a/b')).toBe(true);
    expect(pathsOverlap('/a/b', '/a/bc')).toBe(false);
    expect(pathsOverlap('/a/..x', '/a')).toBe(true);
  });
});

describe('verifyServerDirectories (#98)', () => {
  it('returns the record when every directory still matches its registration', () => {
    createServer(db, schemas, input('a', 25565));
    expect(verifyServerDirectories(db, schemas, 'a').installDir).toBe(join(dir, 'a'));
  });

  it('refuses an unknown server', () => {
    expect(codeOf(() => verifyServerDirectories(db, schemas, 'nope'))).toBe('not_found');
  });

  it('refuses a directory replaced by a symlink to another server directory', () => {
    createServer(db, schemas, input('a', 25565));
    createServer(db, schemas, input('b', 25566));
    rmSync(join(dir, 'a'), { recursive: true });
    symlinkSync(join(dir, 'b'), join(dir, 'a'));
    expect(codeOf(() => verifyServerDirectories(db, schemas, 'a'))).toBe('directory_changed');
  });

  it('refuses a working directory that was repointed, and one that was removed', () => {
    createServer(db, schemas, input('a', 25565, { workingDir: join(dir, 'a') }));
    createServer(db, schemas, input('b', 25566));
    expect(verifyServerDirectories(db, schemas, 'a').workingDir).toBe(join(dir, 'a'));
    rmSync(join(dir, 'a'), { recursive: true });
    expect(codeOf(() => verifyServerDirectories(db, schemas, 'a'))).toBe('directory_changed');
  });

  it('refuses a directory another server now claims', () => {
    createServer(db, schemas, input('a', 25565));
    createServer(db, schemas, input('b', 25566));
    db.prepare('UPDATE servers SET data_dir = ? WHERE id = ?').run(join(dir, 'a'), 'b');
    expect(codeOf(() => verifyServerDirectories(db, schemas, 'a'))).toBe('directory_changed');
  });

  it('is not blocked by a peer repointed elsewhere or removed, which fails on its own', () => {
    createServer(db, schemas, input('a', 25565));
    createServer(db, schemas, input('b', 25566));
    createServer(db, schemas, input('c', 25567));
    mkdirSync(join(dir, 'elsewhere'));
    rmSync(join(dir, 'b'), { recursive: true });
    symlinkSync(join(dir, 'elsewhere'), join(dir, 'b'));
    rmSync(join(dir, 'c'), { recursive: true });
    expect(verifyServerDirectories(db, schemas, 'a').id).toBe('a');
    expect(codeOf(() => verifyServerDirectories(db, schemas, 'b'))).toBe('directory_changed');
    expect(codeOf(() => verifyServerDirectories(db, schemas, 'c'))).toBe('directory_changed');
  });

  it('refuses a server whose directory a peer was repointed into', () => {
    createServer(db, schemas, input('a', 25565));
    createServer(db, schemas, input('b', 25566));
    rmSync(join(dir, 'b'), { recursive: true });
    symlinkSync(join(dir, 'a'), join(dir, 'b'));
    expect(codeOf(() => verifyServerDirectories(db, schemas, 'a'))).toBe('directory_changed');
    expect(codeOf(() => verifyServerDirectories(db, schemas, 'b'))).toBe('directory_changed');
  });
});
