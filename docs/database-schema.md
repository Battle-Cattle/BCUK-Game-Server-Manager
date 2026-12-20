# Database schema reference

The manager's own SQLite database ([ADR 0001](adr/0001-stack-and-repository-layout.md) section 11, D8), `manager.db` in `GSM_DATA_DIR`. Only `apps/api` opens it and only the API migrates it; the supervisor keeps its own files ([ADR 0002](adr/0002-process-supervisor.md) D3). Nothing here depends on the BCUK-Bot-4 database.

World files, server installs, game logs and backup archives are **never** stored in the database: only metadata and file paths.

## Mechanism (`apps/api/src/db/`)

| Module | Role |
| --- | --- |
| `database.ts` | The one module that touches the driver (`node:sqlite`): `prepare`, `exec`, `transaction`, `close`. WAL, `foreign_keys = ON`, `recursive_triggers = ON` (so `INSERT OR REPLACE` cannot delete a row past the activity log's delete trigger), a 5 s busy timeout, `synchronous = FULL`. Transactions use `BEGIN IMMEDIATE`. |
| `migrate.ts` | Applies `apps/api/migrations/NNNN_description.sql` in order, each in one transaction, recording a SHA-256 checksum in `schema_migrations`. Startup **fails** (`MigrationError`) if an applied file changed or went missing, a name is malformed or a number is skipped. |
| `config-schemas.ts` | Per-adapter versioned configuration schemas (TypeBox) with an upgrade step between versions, so one game's shape is not forced on another (spec 17). |
| `adapter-metadata.ts` | Reads and writes `adapter_metadata`. Reads (`listAdapterMetadata`) validate every record against its adapter's schema and return it at the newest version, so a caller never receives data the registry rejects; `upgradeAdapterMetadata` writes the upgraded records back in one transaction at startup. |
| `../registry/` | The server registry (#19): `registry.ts` (create, read, update, list, delete, and the two lifecycle setters), `paths.ts` (canonicalisation and overlap), `types.ts` (schemas, record, `RegistryError`). |
| `../activity/` | The activity and audit log (#21): `log.ts` (`recordEvent`, `listEvents`) and `reconcile.ts` (`reconcileSupervisorAudit`). |
| `index.ts` | `openManagerDatabase(dataDir)`: open and migrate. |

Nothing is deployed yet, so an unreleased migration may be edited in place; once a release has been installed, a change is a new file. The release artifact carries `migrations/` beside `dist/`.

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

### `servers` (0002)

One row per server instance (spec 6). `id` is a lower-case slug. `install_dir`, `data_dir` and `working_dir` are canonical absolute paths of **existing directories** (`data_dir` and `working_dir` default to the install directory): the operating system resolves them (`realpathSync.native`), so symlinks and `..` after a link are settled by the kernel; a path that is relative, contains `..` or NUL, does not exist, is a file or does not resolve (a dangling link, an unreadable entry) is refused. An installer therefore creates the directory before registering the server. No two servers may have overlapping install or data directories (equal, or one inside the other); stored paths are resolved again on every check, so a symlink made later cannot alias them. The check is only as current as the filesystem at that moment, so a consumer must re-establish a directory's identity and ownership before using it (#22, #34). `launch`, `runtime_requirements` and `resource_limits` are JSON. `install_source` is `manager` or `imported`.

`desired_state` (`running`, `stopped`; default `stopped`) and `observed_state` (`unknown`, `stopped`, `starting`, `running`, `stopping`, `failed`, `stale`; default `unknown`) are separate columns written by separate functions, so a start request is never read as a started server. The supervisor stays the authority for runtime facts (ADR 0002 section 6); the registry holds the manager's copy. The game block is `game_schema_version` plus `game_data` (ADR 0005 section 8), validated against the adapter's versioned schema on write and read, and upgraded in memory on read.

### `server_ports` (0002)

`(server_id, name)` is the key and `(protocol, port)` is unique across the host, so a port conflict is refused by the database as well as by the registry. Rows go with their server (`ON DELETE CASCADE`). Deleting a server removes only these records, never game files.

### `activity_events` (0003)

The append-only activity and audit log (spec 11 and 18; ADR 0003 section 11). One row per event: `seq` (storage order; breaks ties), `occurred_ms` (`occurred_at` as epoch milliseconds, the order readers see: `listEvents` lists by it and pages with a keyset cursor on `(occurred_ms, seq)`, so an audit file ingested late after a failure still appears where the supervisor wrote it, #113). A reader pages with the last event of the previous page (`before`); an event recovered later that sorts into a range already visited appears only on a fresh read from the newest page, so an empty page does not mean reconciliation has finished. The event time must be one `Date.parse` reads: `isValidActivityEvent` refuses others, so such a line is quarantined rather than stored or dropped, `id` (the recorder's UUID, unique, so an event ingested twice is stored once), `occurred_at`, `recorded_at`, `source` (`api` or `supervisor`), `type` (the closed catalogue `ACTIVITY_EVENT_TYPES` in the contract: server created, imported, deleted, start, stop, restart, crash, forced termination, configuration change, installation failure, and the authentication and authorisation events), `server_id` (no foreign key: history outlives the server), the actor (`actor_type` `user`, `service`, `recovery` or `system`; `actor_id` a Discord id, key id or process name; `via` `browser` or `bot`), `outcome` (`success`, `failure`, `denied`), `request_id` and `details` (JSON). Triggers refuse every `UPDATE` and `DELETE`; retention is a later migration that replaces the delete trigger on purpose. `details` is redacted before it is stored (secret-named keys including compound code names such as `recovery_code`, bearer and basic text, depth and size limits). Redaction is a second line of defence: a recorder builds `details` from fixed fields, never from a raw request, command line or console text, and each event type has a closed `details` schema in the contract (`ACTIVITY_DETAILS_SCHEMAS`: named fields, fixed value sets or narrow identifier patterns, no extra fields, lists no longer than redaction keeps) that `recordEvent`, `appendAuditLine` and reconciliation enforce, so an event with other fields is refused (#105). Console input is recorded as its size only (ADR 0002). Identifiers that name a short thing (a permission, a key id) refuse vendor token prefixes and unbroken runs of 24 or more letters and digits, because a pasted token would look like that. Two kinds of id come from a registry the manager defines, not from a request, and so are only checked against the registry's own pattern: the adapter and launch definition ids, and configuration field names (which also refuse vendor prefixes). A recorder must take those from the registry or the adapter's schema, never from request text, and a configuration-change recorder must summarise a field name the audit schema cannot carry instead of failing the change it describes. Later parts add backup, restore, update and inactivity types with the code that records them.

### `activity_ingest` (0003)

How many bytes of each supervisor audit file have been ingested, plus the file's inode and a SHA-256 of every byte ingested so far. A file that fails that check (replaced or rewritten in place, even at equal size) is read again from the start and the event ids de-duplicate it.

### `activity_quarantine` (0003)

Complete audit lines that reconciliation refused (#111), keyed by the SHA-256 of the line so a re-read keeps one copy. A refused line is written in the same transaction that moves the `activity_ingest` checkpoint past it, so it is never lost; blank lines and lines over the size limit (never held in memory) are not kept, and the spool still holds them. `line` holds the refused line's original bytes (a BLOB), so a line that is not valid UTF-8 is kept exactly. The text is untrusted and may hold what the schema refuses: it is never logged or returned by the activity API, and every status or listing below carries counts and metadata only. `openDatabase` creates `manager.db` with mode 0600 (SQLite gives its `-wal` and `-shm` files the same mode).

`activity_quarantine_source (line_hash, file)` records **every** audit file a refused line was seen in, so a file can be shown clear by line (#115). `listQuarantine(db)` returns hash, size, time and files for each held line.

**Bounded progress (#115).** The table is bounded (1000 lines, 8 MiB). When a refused line does not fit, the pass keeps everything before it (valid events and refused lines that fit), moves the checkpoint to the start of that line, and reports the file in `ReconcileResult.stalled` (`reason: 'quarantine_full'`); `activity_ingest.stalled` stores the same, and `stalledFiles(db)` lists it, separately from `quarantineStatus(db)` (occupancy). A stalled file makes no progress until capacity is freed, then continues from the same line. `failedFiles` is for files that could not be read or stored at all, so the two reasons are distinguishable. Both are names only.

**Disposition (#115).** `exportAndReleaseLine(db, hash, dir)` writes the held line to `<dir>/<hash>.line` (owner-only, never overwritten, flushed, with every directory entry it created and the evidence directory), and only then removes the row and its source rows. An existing evidence file (a retry) is opened without following a symlink and must be an owner-only regular file with exactly the held bytes; it is flushed again before the row is released. Every directory above the evidence directory must also flush, or the row is kept. Anything else keeps the row. A release removes the row and **every** source association for that hash, so it affects each monthly spool that held the same bytes. A partial evidence file left by a crash makes later attempts at that destination refuse (the bytes differ): isolate it and retry into a clean destination. The hash identifies content, not authority: the caller must enforce operator authority before calling. The call returns nothing when the row was already gone (another release or replay took it), so a receipt is never given for a release this call did not make. The caller (an operator action behind the authorisation of #22) decides who may call it. `replayQuarantine(db)` reads the lines again with the current reader, stores those it accepts once and removes them; a line whose event id is stored with the **same** content is a duplicate and is removed, while one whose id is stored with different content (or source) is an identity conflict, counted in `conflicts` and kept. `remaining` counts only lines still refused, so `remaining: 0` does not mean the quarantine is empty while `conflicts` is above 0; neither releases custody. A caller must treat `stalled` as incomplete processing even when `failedFiles` is absent, and run the pass again after capacity is freed.

**Retention and schema changes.** Audit files are kept until every line in them is reconciled and the quarantine holds nothing from them. A file that held a line over the size limit must also be kept after its checkpoint reaches the end of the file with no quarantine rows: that line was counted but never copied, so the spool holds its only copy until it is dispositioned by hand. `activity_quarantine_source` lists every file a refused line was seen in. That is **necessary, not sufficient**, for retiring a file: no source row naming it and no stalled status do not show that it was ingested (a file that failed its first read, or one with an unfinished last line, satisfies both). Retiring a spool file also needs positive completion evidence for the same file instance: an `activity_ingest` row whose offset equals the file's size, with the same inode and prefix hash as the file now on disk, and a final newline (#22 owns the check). **Decision (#115):** a line over the size limit is not quarantined as a hash and offset reference; the spool stays its only copy, and the file is kept as stated above. Run `replayQuarantine` after the reader changes to accept more than it did.

## Supervisor events while the API is down

The supervisor writes each event with `appendAuditLine` (`@gsm/contract/runtime`) to `audit/YYYY-MM.jsonl` in its own directory (ADR 0002 D3): one `O_APPEND` record, completed after a short write or reported as an error, flushed (and the directory entries of the file and the audit directory too, on every append, since a path that exists does not prove an earlier flush finished and either may have been recreated; the file is opened without following a symlink, as the reader skips one; the audit directory's parent must already exist, as the deployment provides it, so no ancestor of unknown durability is created), redacted; an unfinished last line left by a crash is closed with a newline first so the next event is never joined to it. The API calls `reconcileSupervisorAudit(db, dir)` at start and on a timer: it reads only regular files named `YYYY-MM.jsonl`, ingests complete lines in one transaction per file, forces `source` to `supervisor`, skips invalid and blank lines (counted, never echoed; a non-blank invalid line is kept in `activity_quarantine` for replay), treats a missing directory as no events but raises any other read error so an unreadable directory is not mistaken for an idle one, leaves a half-written last line for the next pass and de-duplicates by event id, so a replay, a truncated or a replaced file stores nothing twice. Wiring it to the configured directory and a timer is part of #22.

## Versioned configuration

An adapter lists its schema versions `1, 2, 3, ...` with no gaps; every version above 1 supplies `upgrade(previous)`. `registry.upgrade` validates the stored data against its own version, applies each step, validates the result and refuses data newer than the build knows (`newer_than_known`). Failures raise `ConfigSchemaError` with a stable `code`, and never include configuration values.
