import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Type from 'typebox';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listAdapterMetadata, saveAdapterMetadata, upgradeAdapterMetadata } from '../src/db/adapter-metadata.ts';
import { ConfigSchemaError, createConfigSchemaRegistry, type VersionedConfig } from '../src/db/config-schemas.ts';
import { openDatabase } from '../src/db/database.ts';
import { DATABASE_FILE, openManagerDatabase } from '../src/db/index.ts';
import { MIGRATIONS_DIR, migrate, type MigrationError } from '../src/db/migrate.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gsm-db-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Writes migration files into a fresh directory.
 * @param files - File name to SQL.
 * @returns The directory.
 */
function migrationsDir(files: Record<string, string>): string {
  const out = join(dir, 'migrations');
  mkdirSync(out, { recursive: true });
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(out, name), sql);
  return out;
}

describe('database settings', () => {
  it('creates the database and its WAL files owner-only, and leaves an existing file alone', () => {
    const path = join(dir, 'private.db');
    const db = openDatabase(path);
    db.exec('CREATE TABLE t (n INTEGER) STRICT; INSERT INTO t VALUES (1)');
    const files = readdirSync(dir).filter((name) => name.startsWith('private.db'));
    expect(files.length).toBeGreaterThan(1);
    for (const name of files) expect(statSync(join(dir, name)).mode & 0o077).toBe(0);
    db.close();
    const existing = join(dir, 'existing.db');
    writeFileSync(existing, '');
    chmodSync(existing, 0o644);
    openDatabase(existing).close();
    expect(statSync(existing).mode & 0o777).toBe(0o644); // not tightened to 0600
  });

  it('uses WAL, foreign keys, FULL synchronous and a busy timeout', () => {
    const db = openDatabase(join(dir, 'a.db'));
    expect(db.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
    expect(db.prepare('PRAGMA foreign_keys').get()).toMatchObject({ foreign_keys: 1 });
    expect(db.prepare('PRAGMA synchronous').get()).toMatchObject({ synchronous: 2 });
    expect(db.prepare('PRAGMA busy_timeout').get()).toMatchObject({ timeout: 5000 });
    db.close();
  });

  it('keeps the original error when SQLite already rolled the transaction back', () => {
    const db = openDatabase(':memory:');
    db.exec('CREATE TABLE t (n INTEGER PRIMARY KEY) STRICT; INSERT INTO t VALUES (1)');
    const insertDuplicate = (): void => {
      db.transaction(() => {
        db.exec('INSERT OR ROLLBACK INTO t VALUES (1)');
      });
    };
    expect(insertDuplicate).toThrow(/UNIQUE/);
    db.close();
  });

  it('does not leak the connection when initialisation fails', () => {
    const notADatabase = join(dir, 'garbage.db');
    writeFileSync(notADatabase, 'this is not a sqlite database file, it only has to be long enough to be read as a header');
    expect(() => openDatabase(notADatabase)).toThrow(/not a database/);
  });

  it('rolls a transaction back when it throws', () => {
    const db = openDatabase(':memory:');
    db.exec('CREATE TABLE t (n INTEGER) STRICT');
    expect(() =>
      db.transaction(() => {
        db.prepare('INSERT INTO t VALUES (1)').run();
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(db.prepare('SELECT count(*) AS c FROM t').get()).toMatchObject({ c: 0 });
    db.close();
  });
});

describe('migrations', () => {
  it('applies the shipped migrations from empty and is idempotent on restart', () => {
    const db = openManagerDatabase(dir);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'adapter_metadata'").get()).toBeDefined();
    expect(migrate(db)).toEqual([]);
    expect(db.prepare("SELECT count(*) AS c FROM sqlite_master WHERE name IN ('servers', 'server_ports', 'activity_events', 'activity_ingest')").get()).toMatchObject({ c: 4 });
    expect(db.prepare('SELECT count(*) AS c FROM schema_migrations').get()).toMatchObject({ c: 4 });
    db.close();
    openManagerDatabase(dir).close();
    expect(readFileSync(join(dir, DATABASE_FILE)).length).toBeGreaterThan(0);
    expect(fileURLToPath(MIGRATIONS_DIR).endsWith('/migrations/')).toBe(true);
  });

  it('closes the database and fails when the recorded history was tampered with', () => {
    openManagerDatabase(dir).close();
    const raw = openDatabase(join(dir, DATABASE_FILE));
    raw.prepare("UPDATE schema_migrations SET checksum = 'x'").run();
    raw.close();
    expect(() => openManagerDatabase(dir)).toThrow(expect.objectContaining({ code: 'checksum_mismatch' }) as MigrationError);
  });

  it('applies new files later and rolls a failing file back whole', () => {
    const db = openDatabase(':memory:');
    const first = migrationsDir({ '0001_a.sql': 'CREATE TABLE a (n INTEGER) STRICT;' });
    expect(migrate(db, first)).toEqual(['0001_a.sql']);
    writeFileSync(join(first, '0002_b.sql'), 'CREATE TABLE b (n INTEGER) STRICT; SELECT * FROM missing;');
    expect(() => migrate(db, first)).toThrow();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'b'").get()).toBeUndefined();
    writeFileSync(join(first, '0002_b.sql'), 'CREATE TABLE b (n INTEGER) STRICT;');
    expect(migrate(db, first)).toEqual(['0002_b.sql']);
  });

  it('fails when an applied file changed or went missing', () => {
    const db = openDatabase(':memory:');
    const files = migrationsDir({ '0001_a.sql': 'CREATE TABLE a (n INTEGER) STRICT;' });
    migrate(db, files);
    writeFileSync(join(files, '0001_a.sql'), 'CREATE TABLE a (n INTEGER, m INTEGER) STRICT;');
    expect(() => migrate(db, files)).toThrow(expect.objectContaining({ code: 'checksum_mismatch' }) as MigrationError);
    rmSync(join(files, '0001_a.sql'));
    expect(() => migrate(db, files)).toThrow(expect.objectContaining({ code: 'missing_file' }) as MigrationError);
  });

  it('rejects a badly named file and a gap in the numbering', () => {
    const db = openDatabase(':memory:');
    expect(() => migrate(db, migrationsDir({ 'init.sql': 'SELECT 1;' }))).toThrow(expect.objectContaining({ code: 'bad_file_name' }) as MigrationError);
    rmSync(join(dir, 'migrations'), { recursive: true });
    expect(() => migrate(db, migrationsDir({ '0002_a.sql': 'SELECT 1;' }))).toThrow(expect.objectContaining({ code: 'gap' }) as MigrationError);
  });
});

describe('two connections to one database', () => {
  it('lets a second connection read and write while the first is open', () => {
    const first = openManagerDatabase(dir);
    const second = openDatabase(join(dir, DATABASE_FILE));
    const open = createConfigSchemaRegistry({ mock: [{ version: 1, schema: Type.Object({}, { additionalProperties: true }) }] });
    saveAdapterMetadata(first, { adapterId: 'mock', edition: 'x', configSchemaVersion: 1, metadata: { a: 1 } });
    expect(listAdapterMetadata(second, open)).toHaveLength(1);
    saveAdapterMetadata(second, { adapterId: 'mock', edition: 'y', configSchemaVersion: 1, metadata: {} });
    expect(listAdapterMetadata(first, open)).toHaveLength(2);
    first.close();
    second.close();
  });
});

describe('versioned configuration schemas', () => {
  const v1 = Type.Object({ name: Type.String() });
  const v2 = Type.Object({ name: Type.String(), slots: Type.Integer() });
  const registry = createConfigSchemaRegistry({
    mock: [
      { version: 1, schema: v1 },
      { version: 2, schema: v2, upgrade: (prev) => ({ ...(prev as object), slots: 10 }) },
    ],
  });

  it('migrates stored adapter metadata after a schema-version bump, all or nothing', () => {
    const db = openManagerDatabase(dir);
    saveAdapterMetadata(db, { adapterId: 'mock', edition: 'x', configSchemaVersion: 1, metadata: { name: 'n' } });
    saveAdapterMetadata(db, { adapterId: 'mock', edition: 'y', configSchemaVersion: 2, metadata: { name: 'm', slots: 3 } });
    expect(upgradeAdapterMetadata(db, registry)).toBe(1);
    expect(listAdapterMetadata(db, registry)[0]).toMatchObject({ configSchemaVersion: 2, metadata: { name: 'n', slots: 10 } });
    expect(upgradeAdapterMetadata(db, registry)).toBe(0);
    saveAdapterMetadata(db, { adapterId: 'mock', edition: 'z', configSchemaVersion: 1, metadata: { wrong: true } });
    expect(() => upgradeAdapterMetadata(db, registry)).toThrow(ConfigSchemaError);
    expect(db.prepare("SELECT config_schema_version AS v FROM adapter_metadata WHERE edition = 'z'").get()).toMatchObject({ v: 1 });
    expect(() => listAdapterMetadata(db, registry)).toThrow(ConfigSchemaError);
    db.close();
  });

  it('refuses unknown adapters, newer-than-known data and invalid versions', () => {
    const code = (fn: () => unknown): string | undefined => {
      try {
        fn();
      } catch (error) {
        return (error as ConfigSchemaError).code;
      }
      return undefined;
    };
    expect(code(() => registry.upgrade('other', { version: 1, data: {} }))).toBe('unknown_adapter');
    expect(code(() => registry.upgrade('mock', { version: 3, data: {} }))).toBe('newer_than_known');
    const zero: VersionedConfig = { version: 0, data: {} };
    expect(code(() => registry.upgrade('mock', zero))).toBe('invalid');
    expect(registry.currentVersion('mock')).toBe(2);
  });

  it('validates current-version metadata and reports a throwing upgrade step as a schema error', () => {
    const db = openDatabase(':memory:');
    db.exec(readFileSync(join(fileURLToPath(MIGRATIONS_DIR), '0001_adapter_metadata.sql'), 'utf8'));
    saveAdapterMetadata(db, { adapterId: 'mock', edition: 'x', configSchemaVersion: 2, metadata: { name: 'n' } });
    expect(() => upgradeAdapterMetadata(db, registry)).toThrow(ConfigSchemaError);
    const throwing = createConfigSchemaRegistry({
      g: [{ version: 1, schema: v1 }, { version: 2, schema: v2, upgrade: () => { throw new Error('upgrade failed'); } }],
    });
    expect(() => throwing.upgrade('g', { version: 1, data: { name: 'n' } })).toThrow(ConfigSchemaError);
    db.close();
  });

  it('refuses an upgrade step that produces invalid data', () => {
    const bad = createConfigSchemaRegistry({ g: [{ version: 1, schema: v1 }, { version: 2, schema: v2, upgrade: (prev) => prev }] });
    expect(() => bad.upgrade('g', { version: 1, data: { name: 'n' } })).toThrow(ConfigSchemaError);
  });

  it('rejects definitions with gaps, no versions or a missing upgrade step', () => {
    expect(() => createConfigSchemaRegistry({ g: [] })).toThrow(ConfigSchemaError);
    expect(() => createConfigSchemaRegistry({ g: [{ version: 2, schema: v1 }] })).toThrow(ConfigSchemaError);
    expect(() => createConfigSchemaRegistry({ g: [{ version: 1, schema: v1 }, { version: 2, schema: v2 }] })).toThrow(ConfigSchemaError);
  });
});
