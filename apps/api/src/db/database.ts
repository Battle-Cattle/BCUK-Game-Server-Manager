import { closeSync, openSync } from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

/** The only module that touches the database driver, so it can be swapped in one place (ADR 0001 D8). */
export interface Db {
  /**
   * Prepares a statement.
   * @param sql - The SQL text.
   * @returns The prepared statement.
   */
  prepare(sql: string): StatementSync;
  /**
   * Runs SQL that returns no rows, such as a migration file.
   * @param sql - One or more statements.
   */
  exec(sql: string): void;
  /**
   * Runs the function in one transaction: committed when it returns, rolled back when it throws.
   * @param fn - The work to do.
   * @returns What the function returned.
   */
  transaction<T>(fn: () => T): T;
  /** Closes the connection. */
  close(): void;
}

/** Milliseconds a writer waits for another connection's lock before failing. */
const BUSY_TIMEOUT_MS = 5000;

/**
 * Creates the file with mode 0600 when it is absent, and does nothing to an existing one (which may
 * be read-only, and keeps its mode).
 * @param path - The database file.
 */
function createOwnerOnly(path: string): void {
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
}

/**
 * Opens (creating when absent) the manager database with the ADR 0001 D8 settings: WAL,
 * foreign keys on, a busy timeout and `synchronous = FULL`. `recursive_triggers` is on so that an
 * `INSERT OR REPLACE` cannot delete a row past a delete trigger (the activity log's append-only guard).
 * @param path - The database file (created owner-only when absent), or `:memory:` in a test.
 * @returns The open database.
 */
export function openDatabase(path: string): Db {
  // Create the file owner-only first: SQLite gives its -wal and -shm files the main file's mode, and the
  // activity quarantine keeps raw refused lines. An existing file keeps its mode.
  if (path !== ':memory:') createOwnerOnly(path);
  const raw = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
  try {
    raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON; PRAGMA synchronous = FULL;');
  } catch (error) {
    raw.close(); // do not leak the connection when another process holds the lock
    throw error;
  }
  return {
    prepare: (sql) => raw.prepare(sql),
    exec: (sql) => {
      raw.exec(sql);
    },
    transaction: (fn) => {
      // BEGIN IMMEDIATE takes the write lock first, so two connections queue on the busy timeout
      // instead of failing on a deferred upgrade.
      raw.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        raw.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          raw.exec('ROLLBACK');
        } catch {
          // SQLite already rolled back (for example INSERT OR ROLLBACK); keep the original error.
        }
        throw error;
      }
    },
    close: () => {
      raw.close();
    },
  };
}

