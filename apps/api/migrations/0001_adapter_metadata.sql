-- Adapter and edition metadata, stored with the schema version of its configuration so a version
-- bump can migrate it (spec 17, ADR 0001 D8). Tables for servers, state, audit and the rest are
-- added by the parts that need them (#19, #21, #28 and later).
CREATE TABLE adapter_metadata (
  adapter_id TEXT NOT NULL,
  edition TEXT NOT NULL,
  config_schema_version INTEGER NOT NULL CHECK (config_schema_version >= 1),
  metadata TEXT NOT NULL CHECK (json_valid(metadata)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (adapter_id, edition)
) STRICT;
