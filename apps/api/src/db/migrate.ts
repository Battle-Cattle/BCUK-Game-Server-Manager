import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './database.ts';

/** Where the numbered `.sql` files live, in the checkout and in a release artifact alike. */
export const MIGRATIONS_DIR = new URL('../../migrations/', import.meta.url);

const FILE_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

/** Raised when the migration files and the recorded history disagree. Startup must stop. */
export class MigrationError extends Error {
  readonly code: 'checksum_mismatch' | 'missing_file' | 'bad_file_name' | 'gap';

  /**
   * @param code - A stable machine-readable reason.
   * @param message - What is wrong, naming the file.
   */
  constructor(code: MigrationError['code'], message: string) {
    super(message);
    this.name = 'MigrationError';
    this.code = code;
  }
}

interface MigrationFile {
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
}

/**
 * Reads the numbered migration files in order, checking their names run 0001, 0002, ... with no gap.
 * @param dir - The directory holding the files.
 * @returns The files with their SHA-256 checksums.
 * @throws {MigrationError} When a name is malformed or a number is skipped.
 */
function readMigrations(dir: string): MigrationFile[] {
  const names = readdirSync(dir).filter((name) => name.endsWith('.sql')).sort();
  return names.map((name, index) => {
    const match = FILE_NAME.exec(name);
    if (!match) throw new MigrationError('bad_file_name', `migration file "${name}" must be named NNNN_description.sql`);
    if (Number(match[1]) !== index + 1) throw new MigrationError('gap', `migration "${name}" is out of sequence (expected number ${String(index + 1)})`);
    const sql = readFileSync(join(dir, name), 'utf8');
    return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  });
}

/**
 * Applies every migration not yet recorded, each in its own transaction, and verifies the ones
 * already applied are byte-for-byte unchanged. Safe to run on every start.
 * @param db - The open database.
 * @param dir - The directory of migration files.
 * @returns The names of the migrations applied by this call.
 * @throws {MigrationError} When an applied file changed or has gone missing.
 */
export function migrate(db: Db, dir: string = fileURLToPath(MIGRATIONS_DIR)): string[] {
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT',
  );
  const files = readMigrations(dir);
  const applied = new Map(
    (db.prepare('SELECT name, checksum FROM schema_migrations').all() as { name: string; checksum: string }[]).map((row) => [row.name, row.checksum]),
  );
  for (const name of applied.keys()) {
    if (!files.some((file) => file.name === name)) throw new MigrationError('missing_file', `applied migration "${name}" is missing from ${dir}`);
  }
  const done: string[] = [];
  for (const file of files) {
    const recorded = applied.get(file.name);
    if (recorded === undefined) {
      applyOne(db, file);
      done.push(file.name);
    } else if (recorded !== file.checksum) {
      throw new MigrationError('checksum_mismatch', `applied migration "${file.name}" has changed since it was applied`);
    }
  }
  return done;
}

/**
 * Runs one migration and records it, atomically.
 * @param db - The open database.
 * @param file - The migration.
 */
function applyOne(db: Db, file: MigrationFile): void {
  db.transaction(() => {
    db.exec(file.sql);
    db.prepare('INSERT INTO schema_migrations (name, checksum, applied_at) VALUES (?, ?, ?)').run(file.name, file.checksum, new Date().toISOString());
  });
}
