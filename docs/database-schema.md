# Database schema reference

The manager's own SQLite database ([ADR 0001](adr/0001-stack-and-repository-layout.md) section 11, D8), `manager.db` in `GSM_DATA_DIR`. Only `apps/api` opens it and only the API migrates it; the supervisor keeps its own files ([ADR 0002](adr/0002-process-supervisor.md) D3). Nothing here depends on the BCUK-Bot-4 database.

World files, server installs, game logs and backup archives are **never** stored in the database: only metadata and file paths.

## Mechanism (`apps/api/src/db/`)

| Module | Role |
| --- | --- |
| `database.ts` | The one module that touches the driver (`node:sqlite`): `prepare`, `exec`, `transaction`, `close`. WAL, `foreign_keys = ON`, a 5 s busy timeout, `synchronous = FULL`. Transactions use `BEGIN IMMEDIATE`. |
| `migrate.ts` | Applies `apps/api/migrations/NNNN_description.sql` in order, each in one transaction, recording a SHA-256 checksum in `schema_migrations`. Startup **fails** (`MigrationError`) if an applied file changed or went missing, a name is malformed or a number is skipped. |
| `config-schemas.ts` | Per-adapter versioned configuration schemas (TypeBox) with an upgrade step between versions, so one game's shape is not forced on another (spec 17). |
| `adapter-metadata.ts` | Reads and writes `adapter_metadata`. Reads (`listAdapterMetadata`) validate every record against its adapter's schema and return it at the newest version, so a caller never receives data the registry rejects; `upgradeAdapterMetadata` writes the upgraded records back in one transaction at startup. |
| `index.ts` | `openManagerDatabase(dataDir)`: open and migrate. |

Migration files are never edited once merged: a change is a new file. The release artifact carries `migrations/` beside `dist/`.

## Tables

All tables are `STRICT`. Each part that needs tables adds its own migration (#19 servers and state, #21 activity and audit, #28 and #29 sessions, grants and service keys, and so on).

### `schema_migrations`

| Column | Type | Notes |
| --- | --- | --- |
| `name` | TEXT PK | The migration file name. |
| `checksum` | TEXT | SHA-256 of the file as applied. |
| `applied_at` | TEXT | ISO 8601 time. |

### `adapter_metadata` (0001)

| Column | Type | Notes |
| --- | --- | --- |
| `adapter_id`, `edition` | TEXT, primary key together | For example a game and its distribution. |
| `config_schema_version` | INTEGER, at least 1 | The schema version `metadata` was written with. |
| `metadata` | TEXT, valid JSON | Validated against that version's schema when read. |
| `updated_at` | TEXT | ISO 8601 time. |

## Versioned configuration

An adapter lists its schema versions `1, 2, 3, ...` with no gaps; every version above 1 supplies `upgrade(previous)`. `registry.upgrade` validates the stored data against its own version, applies each step, validates the result and refuses data newer than the build knows (`newer_than_known`). Failures raise `ConfigSchemaError` with a stable `code`, and never include configuration values.
