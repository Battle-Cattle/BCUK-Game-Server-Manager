import type { Db } from './database.ts';
import type { ConfigSchemaRegistry } from './config-schemas.ts';

/** A stored adapter and edition record. */
export interface AdapterMetadata {
  readonly adapterId: string;
  readonly edition: string;
  readonly configSchemaVersion: number;
  readonly metadata: unknown;
}

interface Row {
  adapter_id: string;
  edition: string;
  config_schema_version: number;
  metadata: string;
}

/**
 * Inserts or replaces an adapter and edition record.
 * @param db - The open database.
 * @param record - The record to store.
 */
export function saveAdapterMetadata(db: Db, record: AdapterMetadata): void {
  db.prepare(
    `INSERT INTO adapter_metadata (adapter_id, edition, config_schema_version, metadata, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (adapter_id, edition) DO UPDATE SET config_schema_version = excluded.config_schema_version,
       metadata = excluded.metadata, updated_at = excluded.updated_at`,
  ).run(record.adapterId, record.edition, record.configSchemaVersion, JSON.stringify(record.metadata), new Date().toISOString());
}

/**
 * Reads the stored records without validating them; only the upgrade helper and the validated
 * reader below use it.
 * @param db - The open database.
 * @returns Every record, in a stable order.
 */
function loadRecords(db: Db): AdapterMetadata[] {
  const rows = db.prepare('SELECT adapter_id, edition, config_schema_version, metadata FROM adapter_metadata ORDER BY adapter_id, edition').all() as unknown as Row[];
  return rows.map((row) => ({
    adapterId: row.adapter_id,
    edition: row.edition,
    configSchemaVersion: row.config_schema_version,
    metadata: JSON.parse(row.metadata) as unknown,
  }));
}

/**
 * Lists the stored adapter and edition records, each validated against its adapter's schema and
 * brought to the newest version in memory (nothing is written), so a caller never receives data
 * its registry would reject (spec 17).
 * @param db - The open database.
 * @param registry - The adapters' versioned schemas.
 * @returns Every record, in a stable order.
 * @throws {ConfigSchemaError} When a record does not match its schema.
 */
export function listAdapterMetadata(db: Db, registry: ConfigSchemaRegistry): AdapterMetadata[] {
  return loadRecords(db).map((record) => {
    const current = registry.upgrade(record.adapterId, { version: record.configSchemaVersion, data: record.metadata });
    return { ...record, configSchemaVersion: current.version, metadata: current.data };
  });
}

/**
 * Brings every stored record to its adapter's newest schema version, all or nothing, so a
 * schema-version bump migrates stored metadata at startup (spec 17).
 * @param db - The open database.
 * @param registry - The adapters' versioned schemas.
 * @returns How many records were upgraded.
 * @throws {ConfigSchemaError} When a record cannot be upgraded; nothing is changed then.
 */
export function upgradeAdapterMetadata(db: Db, registry: ConfigSchemaRegistry): number {
  return db.transaction(() => {
    let upgraded = 0;
    for (const record of loadRecords(db)) {
      // Current-version records are validated too, so invalid stored metadata is never skipped.
      const next = registry.upgrade(record.adapterId, { version: record.configSchemaVersion, data: record.metadata });
      if (next.version === record.configSchemaVersion) continue;
      saveAdapterMetadata(db, { ...record, configSchemaVersion: next.version, metadata: next.data });
      upgraded += 1;
    }
    return upgraded;
  });
}
