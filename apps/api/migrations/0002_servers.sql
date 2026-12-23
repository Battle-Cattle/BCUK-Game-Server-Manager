-- The server registry (#19, spec 6): one row per server instance, its ports, and the desired and
-- observed lifecycle states as separate columns so a start request is never read as a started
-- server. The game block is {adapter id, schema version, data} (ADR 0005 section 8).
CREATE TABLE servers (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  -- A new one for every registration: an id is a slug that can be registered again after a delete (#97).
  registration_id TEXT NOT NULL UNIQUE CHECK (length(registration_id) = 36),
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 100),
  game TEXT NOT NULL,
  edition TEXT NOT NULL,
  implementation TEXT NOT NULL,
  install_dir TEXT NOT NULL,
  data_dir TEXT NOT NULL,
  working_dir TEXT NOT NULL,
  launch TEXT NOT NULL CHECK (json_valid(launch)),
  runtime_requirements TEXT NOT NULL CHECK (json_valid(runtime_requirements)),
  resource_limits TEXT NOT NULL CHECK (json_valid(resource_limits)),
  install_source TEXT NOT NULL CHECK (install_source IN ('manager', 'imported')),
  desired_state TEXT NOT NULL DEFAULT 'stopped' CHECK (desired_state IN ('running', 'stopped')),
  observed_state TEXT NOT NULL DEFAULT 'unknown'
    CHECK (observed_state IN ('unknown', 'stopped', 'starting', 'running', 'stopping', 'failed', 'stale')),
  game_schema_version INTEGER NOT NULL CHECK (game_schema_version >= 1),
  game_data TEXT NOT NULL CHECK (json_valid(game_data)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- A port belongs to one server; the same protocol and port cannot be claimed twice on the host.
CREATE TABLE server_ports (
  server_id TEXT NOT NULL REFERENCES servers (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
  protocol TEXT NOT NULL CHECK (protocol IN ('tcp', 'udp')),
  PRIMARY KEY (server_id, name),
  UNIQUE (protocol, port)
) STRICT;
