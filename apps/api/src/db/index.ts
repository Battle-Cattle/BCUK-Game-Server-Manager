import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase, type Db } from './database.ts';
import { migrate } from './migrate.ts';

/** The database file name inside the manager's data directory. */
export const DATABASE_FILE = 'manager.db';

/**
 * Opens the manager's database in its data directory and brings it to the newest schema. The API
 * is the only process that migrates (ADR 0001 D8); it fails rather than run on a changed history.
 * @param dataDir - The manager's data directory (`GSM_DATA_DIR`).
 * @returns The open, migrated database.
 */
export function openManagerDatabase(dataDir: string): Db {
  mkdirSync(dataDir, { recursive: true, mode: 0o750 });
  const db = openDatabase(join(dataDir, DATABASE_FILE));
  try {
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
