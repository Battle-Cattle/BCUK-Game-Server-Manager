# ADR 0004: Minecraft initial scope

- **Status:** **Proposed** on 2026-12-15. The four owner choices in section 9 were made the same day; the ADR as a whole is **not yet accepted** by the repo owner.
- **Date:** 2026-12-15
- **Issue:** [#14](https://github.com/Battle-Cattle/BCUK-Game-Server-Manager/issues/14) (part 6 of 8 of #1)
- **Inputs:** [`docs/spec.md`](../spec.md) sections 8, 9, 11, 12 and 18; [`minecraft-assessment.md`](../phase-0/minecraft-assessment.md) (this issue); [`host-assessment.md`](../phase-0/host-assessment.md); [ADR 0001](0001-stack-and-repository-layout.md); [ADR 0002](0002-process-supervisor.md) (launch definition, stop strategy, stdin); [ADR 0003](0003-authentication-and-permissions.md) (`console`, `administer`).
- **Reads with:** the assessment's sourcing note. Several Java facts come from the community wiki and are **unconfirmed until tested on a real server** (assessment section 12). Where this ADR relies on one, it says so and the Phase 3 issue that tests it.

## 1. Context

The owner decided on 2026-11-26 that the first Minecraft target is **Java Edition, Vanilla**, with Paper and other distributions and Bedrock deferred (#47). This ADR confirms that with the verification results and settles the choices Phase 3 (#4) needs before it starts: which versions, how installs are verified, how the EULA is handled, how the server is launched and stopped, and where the player count comes from.

The host has one JDK, **OpenJDK 25**, 11 GiB of RAM with no swap, and Ubuntu 26.04. The current Java release is **26.4** (2026-12-08), which needs Java 25.

## 2. Decisions

| # | Decision | Chosen | Not chosen |
|---|---|---|---|
| S1 | First target | **Java Edition, Vanilla**. Paper and other Java distributions, Bedrock and mod or plugin management are deferred | Starting with Paper, or Bedrock first |
| S2 | Versions in the first release | **Releases that run on the Java already installed** (today Java 25, so 26.x), chosen from the manifest by its `javaVersion` | Releases from 1.21.9 (needs Java 21 too); any release |
| S3 | Install integrity | Manifest to per-version JSON to `server.jar`, **SHA-1 and size verified**, HTTPS to an exact allowlist of two Mojang hosts (`piston-meta` for metadata, `piston-data` for the JAR), nothing runs before verification | Trusting the download without a check |
| S4 | EULA | **Per install, accepted in the UI** by a person with `administer`; the manager then writes `eula=true` and audits who and when | Global acceptance; never written by the manager |
| S5 | Launch | A validated launch definition: manager-chosen `java`, an **allowlist of JVM arguments**, `-jar server.jar --nogui`, per-instance directory, ports and memory limit | Free-form command lines |
| S6 | Console and stop | stdin through the supervisor (ADR 0002) and the **management server**; **RCON off and unused**; graceful stop only | RCON as the console; signal-based stop; force-kill |
| S7 | Player count | **Management server first, status ping as fallback**; query unused; log parsing never | Ping only; management server only |
| S8 | Backup preparation | A **stopped-server copy** is the only one called consistent. A live copy (`save-off`, `save-all flush`, copy, `save-on`, with a guaranteed `save-on` and completion from the management server's `saved` notice) is labelled **world-consistent only** | Copying a running world without the sequence |
| S9 | Configuration | `server.properties` edited **only while stopped**, through a typed allowlist of keys; manager-owned keys are not user-editable | Free-form file editing |
| S10 | Bedrock | Kept open by the constraints in section 8; **no Bedrock work in the first release** | Sharing Java's model with Bedrock |

## 3. S1 and S2: scope and versions

**Scope.** Vanilla only. Paper, Fabric, Forge, NeoForge and Bedrock stay in #47, and #46 (plugins and mods) does not apply to Vanilla. The adapter is registered under the shared contract (ADR 0005) as `minecraft-java` with the distribution `vanilla`, so a later distribution is a new variant under the same adapter or a new adapter, not a rewrite.

**Which versions.** The adapter lists **release** versions from `version_manifest_v2.json` and offers those whose per-version `javaVersion.majorVersion` matches a **Java runtime the manager has found on the host**. Today that is Java 25, which covers 26.x. The adapter reads `javaVersion` instead of keeping its own table, so a future Java requirement is handled without a code change.

- **Snapshots, pre-releases and release candidates** are not offered in the first release.
- **Importing an older server** (for example one on Java 21) is allowed. It is detected and shown, but the manager **cannot start it** until the required Java is installed, and says so (a capability reported as unavailable, with the reason). Its player count can use only the status ping, because the management server needs 1.21.9 or later, and a server older than that has none.
- **No second JDK management** in the first release. Choosing between several Java installs is deferred with the wider version range.
- The version string is **never parsed as `1.x`**: the game moved to `26.x` numbering in 2026, so the id is an opaque token ordered by the manifest.

## 4. S3 and S4: install integrity and the EULA

1. The manager fetches the manifest over HTTPS and takes the per-version URL and SHA-1 from it.
2. It fetches the per-version JSON, checks its SHA-1 against the manifest entry, and takes `downloads.server` (`url`, `sha1`, `size`) and `javaVersion`.
3. It downloads `server.jar` **only from an exact-host allowlist**: `piston-meta.mojang.com` for the manifest and the per-version JSON, and `piston-data.mojang.com` for `server.jar` (the JAR is on a different host from the manifest). It uses HTTPS and refuses a redirect to any other host. The download goes into a temporary file inside the instance directory, checks **size and SHA-1**, and only then moves it into place. A mismatch deletes the file and fails the install with the reason.
4. The instance directory is created with the service user's ownership and validated paths (no traversal or symlink escape, ADR 0002).
5. The first run is blocked until the **EULA** is accepted. The UI shows the link and the version, and a person with `administer` ticks it. The manager then writes `eula=true`, and the audit log records who accepted it, when, and for which server and version. The manager **never writes `eula=true` silently**, and an imported server with `eula=false` stays that way until a person accepts it.

The assessment could not read the EULA text or the download page (both returned 503), so **the owner reads the EULA before the first install** (assessment section 12, #39).

## 5. S5 and S6: launch, console and stop

**Launch definition** (consumed by ADR 0002's supervisor; the adapter supplies it, the supervisor owns the process):

- `executable`: the Java binary the **manager** chose from the installed runtimes. A user cannot supply a path.
- `arguments`: `-Xms`, `-Xmx` and a small allowlist of tuning flags chosen from a closed set, then `-jar server.jar --nogui`. Anything else is rejected. The 26.x launcher defaults (ZGC, compact object headers, pre-touch) are **not** copied: whether they suit a shared 11 GiB host is a test item (assessment section 12).
- `workingDirectory`: the instance directory. Environment: a closed allowlist, no secrets.
- **Memory:** `-Xmx` plus headroom for off-heap, set as the server's memory ceiling through the limits ADR 0002 provides (the per-server limit under the group ceiling of `gsm-games.slice`), so one server cannot starve the bot, its database or Caddy. The numbers are set per server by a person with `configure` and checked against the host's total.
- **Ports:** game (TCP), management server (TCP, loopback) and, if enabled by a future decision, query (UDP), each allocated per instance from a configured range and checked for conflicts.

**Console.** The supervisor's holder owns each server's stdin and stdout (ADR 0002), so the console stream (ADR 0003 `console`) and registered commands reach the server without a shell. The **management server** is a second channel for the player count and save notices only; it is **not** a stop strategy, because ADR 0002 allows only a console command written to stdin or an allowed signal, and this ADR does not extend the holder contract. Commands the manager sends are **registered and validated** (`stop`, `save-off`, `save-all`, `save-on`, `list`, `whitelist`, `op`, `deop`, `kick`, `say`), with player names and messages checked. A free-form console is a separate permission (`console`), never forwarded to `execute` or `function`-style commands without that permission.

**RCON.** Off by default and not used. It is cleartext, needs a password in a file, and splits long output with no reliable end marker. A server that is **imported with RCON on** is left as it is, and the manager does not use or manage that port.

**Stop.** Graceful only. The stop strategy declared to the supervisor is a **console command** (`stop`, written to stdin by the holder) with the timeout and the escalation rules ADR 0002 already defines. Whether SIGTERM also saves the world is **undocumented**, so no signal is used as a graceful stop until a test shows it does (#41). There is no silent force-kill.

**Startup detection.** The signal is **not documented**. The adapter uses the first of: the management server's `started` notification, a well-formed status-ping reply, and the log line, with the final choice made by a test in #41. A server that has not shown any of them within the start timeout is reported as *not ready*, not as running.

**File access.** ADR 0002 makes the install roots owned by `gsm-game`, and the manager runs as its own service user, but it does not say how the manager creates and edits game files (installing `server.jar`, writing `eula.txt` and `server.properties`, reading the management secret). This ADR **requires**, and hands to the deployment issues to confirm: install roots owned `gsm-game:gsm-game`, mode `2770` (setgid, so files keep the group); the manager's service user a **member of `gsm-game`**; and the game unit run with `UMask=0007`, so files the game creates are group-writable and never world-readable. The manager writes files with mode `0660`. Because all game servers run as `gsm-game` (ADR 0002 accepts no isolation between servers), one server can read another's management secret; that is accepted here and recorded in the risks.

## 6. S7: player count

- **Primary: the management server** (`minecraft:players`, `minecraft:server/status`, with join and leave notifications). The manager enables it at install: `management-server-enabled=true`, **host `localhost`**, a per-instance port, a **generated secret**, and allowed origins set so the manager can connect. The **manager generates the secret and writes it into `server.properties` while the server is stopped**, and keeps no second copy. It reads it from that file to connect. The file is owned by `gsm-game` with group `gsm-game` and mode `0660`, and the manager's service user is a member of the group `gsm-game` (section 5, *File access*), so only those two identities can read it and other local users cannot. The manager **never logs it, audits it, returns it from the API or sends it to the console stream**. Whether TLS stays on or is switched off for a loopback-only socket is decided by test (#42), because a keystore is extra state to manage.
- **Fallback: the status ping** (TCP, Server List Ping). It gives `players.online` and `players.max`, and works on any version. A reply may be **a cached snapshot**: a reviewer reading the 26.3 server source reports that the status snapshot is rebuilt about every **5 seconds** (unverified here; tested in #42), so the reply's arrival time is **not** the time the count was taken. It is used when the management server is unavailable, unsupported (older imports) or disabled by an owner. The sample list may be hidden (`hide-online-players`) or absent, so the **list** may be partial, but the **count** is still valid.
- **Not used:** query (UDP, cached 5 seconds, a wrong token gives no reply so offline and refused cannot be told apart) and RCON `list` (the output format is undocumented). **Log parsing is never a source**, because inferred joins and leaves are wrong after a crash, a restart or log rotation.
- **Reliability rules** (the result type itself is ADR 0005):
  - The count carries its **source and a timestamp**, and a maximum age. For the **management server** the timestamp is when its reply or notification arrived. For the **status ping** it is the arrival time **minus the snapshot interval** (assumed 5 seconds until #42 measures it), so a cached count never looks fresher than it is.
  - A timeout, a refused connection, a malformed reply, a server that is starting, stopping, saving or paused, and a stale value are all **`unavailable`**, never zero.
  - A server paused by `pause-when-empty-seconds` is **not** treated as empty: only the server's own answer counts.
  - If neither source can report, the adapter **declares no reliable player count** and inactivity shutdown stays **off** with an explanation (spec 12).

## 7. S8 and S9: backup preparation and configuration

**Backup preparation** (the engine is #56 and Phase 5; this is the Minecraft part, #44):

1. Confirm writes are on, then `save-off`. If they were already off, **do not proceed**, and report it.
2. `save-all flush`. The command blocks the server briefly. The plain command output does not say the save has finished, so the adapter waits for the management server's **`saved`** notification, and without one it does **not claim** even a world-consistent copy.
3. The backup engine copies the world folder, which has **two layouts** (the pre-26.1 `region`, `DIM-1`, `DIM1` and the 26.1 `dimensions/…` layout). The adapter lists the folders and does not assume `world_nether` and `world_the_end`.
4. **`save-on` always runs**, including after a failure or a timeout. It is retried, and the backup is reported as failed if it cannot be confirmed. A server restart also resets `save-off`.

**What a live copy does and does not give.** `save-off` stops writes to the level files only. **Player, advancement and statistics files are still written** while the copy runs, so a live copy can hold player data from a different moment than the world (for example a dropped item present in neither the world files nor the player file, or the reverse). The adapter therefore reports two levels: **`consistent`** only for a copy taken with the server **stopped** (or another mechanism that is specified and verified, such as a filesystem snapshot, which this ADR does not choose), and **`world-consistent`** for the live sequence above. It never calls a live copy `consistent`. Whether live backups are allowed, and whether a scheduled stop-copy-start is offered, is decided with the backup engine (#56).

**Configuration.**
- `server.properties` is edited **only while the server is stopped**, since the wiki says a restart is needed.
- The adapter keeps a **typed allowlist** of editable keys (for example `motd`, `max-players`, `difficulty`, `gamemode`, `level-seed` before first start, `online-mode`, `white-list`, `enforce-whitelist`, `pause-when-empty-seconds`) with a type and range for each.
- **Manager-owned keys** are set by the manager and cannot be changed by a user: `server-port`, `server-ip`, `enable-rcon`, `rcon.*`, `enable-query`, `query.port`, `management-server-*` and `level-name` after creation.
- The whitelist default changed in 26.3 (`white-list=true`), so the manager **reads the value** and never assumes. The offline-mode UUID rule applies when writing whitelist or ops entries by hand: read `online-mode` first.

## 8. S10: keeping Bedrock open

Bedrock is deferred, but nothing in Phase 3 or ADR 0005 may assume, for Bedrock, any of:

1. a manifest or a Java runtime;
2. RCON, query, or the management server;
3. a verified player-count source (the RakNet ping is deprecated in 26.60 and `/list` output is undocumented), so the **default is no reliable count and no inactivity shutdown**;
4. Java's backup sequence (Bedrock uses `save hold`, `save query` and `save resume`) or world layout;
5. `whitelist.json`, `ops.json` and the ban files (Bedrock uses `allowlist.json` and `permissions.json`);
6. one TCP game port (Bedrock uses UDP, with two ports and a LAN-visibility binding).

The adapter is therefore `minecraft-java`, and Bedrock is a separate variant under the shared contract when #47 is taken up.

## 9. Validation

| Area | Test | Pass |
|---|---|---|
| Install integrity | Fake manifest with a wrong SHA-1, a wrong size and a foreign host | Each refused; nothing placed or run |
| Version selection | Manifest with entries needing Java 21, 25 and 8; host with only Java 25 | Only the Java 25 releases are offered; an imported Java 21 server is shown but cannot start, with the reason |
| EULA | Install, then start without accepting; accept as a person without `administer` | Start refused; acceptance refused; `eula=true` written only on a valid acceptance and audited |
| Launch definition | An argument outside the allowlist, a relative executable, a path escape | Refused before any process starts |
| Stop | Graceful stop with a fake server that ignores `stop` | The supervisor's timeout rules apply; no silent kill |
| Count: valid | Management server returns 0 players and then 3 | Zero is zero only while fresh and from a valid reply; 3 is reported with its source and time |
| Count: failure | Timeout, refused connection, malformed JSON, a stale value, a server that is starting | Each is `unavailable`, never zero; inactivity countdown is suspended |
| Count: fallback | Management server off or unsupported | The status ping is used and labelled; a hidden sample leaves the count valid and the list partial |
| Count: none | Neither source available | No reliable count is declared and inactivity shutdown is off with an explanation |
| Secrets | Run the suite with debug logging; read the audit log, API output and console stream | The management secret appears in none of them |
| Backup preparation | Fake server that fails `save-all flush`, never sends `saved`, or is killed mid-way | `save-on` is retried or the failure is reported; no consistency claim without `saved` |
| Backup level | Live copy while a fake player file changes; stopped copy | The live copy is labelled `world-consistent`, never `consistent`; only the stopped copy is `consistent` |
| Stop strategy | Adapter's declared stop strategy | A console command on stdin only; no management-server stop |
| Download host | Per-version JSON naming `piston-data`, a foreign host, and a redirect to a foreign host | `piston-data` accepted; the others refused |
| File access | Manager service user writes `server.properties` and reads the secret; a user outside the group reads it | The manager can; the other user cannot |
| Layouts | World folder in the old and the 26.1 layout | Both are listed and backed up; no hard-coded nether folders |
| Config | Edit `server.properties` while running, a manager-owned key, a value out of range | Refused with the reason; edits applied only when stopped |
| Import | A directory with Paper markers, one with RCON on, one with `eula=false` | Paper refused or marked; RCON left alone; EULA stays false; inactivity shutdown stays off |
| Capability honesty | Adapter capability list for Vanilla | Declares nothing for mods, plugins, Bedrock or a count it cannot verify |

## 10. Consequences, risks and alternatives

**Good.** The first release has one distribution, one Java version and one set of paths to test. Installs are verified. A player count is only ever reported with its source and age. Bedrock and the other distributions can be added without reworking the contract.

**Risks and costs.**
- **Third-party sourcing.** Management-server behaviour, shutdown on signals, the world layout and `list` output rest on the community wiki or on automated page extraction. They are tested in #41, #42 and #44 before the adapter declares the capability. If the management server turns out not to be reliable, the ping becomes primary and the first release still works.
- **The management server's protocol is young** (3.0.0 and 3.1.0 changed within 26.2 and 26.3), so the adapter pins the protocol version it supports and treats a different one as `unavailable`.
- **The manager enables a network service and keeps a secret in a file** for each server. It is loopback-only and group-readable by `gsm-game` and the manager, so one game server can read another's secret (ADR 0002 accepts no isolation between servers), and it is one more thing to protect.
- **Only 26.x at first.** Users with an older Vanilla server can import and view it but cannot start it from the manager until a later release adds the Java 21 runtime.
- **A single Java** means a future Java bump affects every instance at once.

**Alternatives considered.**
- *Support from 1.21.9 or any release.* Needs several JDKs, a version-to-Java choice per instance and a larger test matrix. Deferred.
- *Ping only.* Simpler and works everywhere, but the count is the whole basis of inactivity shutdown, and the list can be hidden or rejected by `allowed-connection-ids`.
- *RCON as the console.* Cleartext, a password per server, and unreliable output boundaries.
- *Global EULA acceptance.* Less visible per server and harder to audit.

## 11. Hand-offs to other issues

| To | What it must settle or build from this ADR |
|---|---|
| #16 adapter contract (ADR 0005) | The capability list for Vanilla; the player-count result type with source, timestamp, maximum age, `unavailable` and `stale`; the rule that a server without a reliable count has inactivity shutdown off; Bedrock constraints (section 8) |
| #38 adapter skeleton and launch definition | Section 5: the closed launch definition, Java chosen by the manager, per-instance ports and memory |
| #39 installation and versions | Sections 3 and 4: manifest, SHA-1 and size check, the EULA step, the first-run `server.properties` including the management server |
| #40 import and detection | Section 3 (older and other-distribution imports) and the world layouts |
| #41 console, startup and shutdown | Section 5: stdin, `stop`, the startup signal and the SIGTERM test |
| #42 player count and list | Section 6, including the TLS decision and the protocol-version pin |
| #43 configuration and player administration | Section 7: the typed key allowlist, offline UUIDs, whitelist reload |
| #44 world management and backup preparation | Section 7: the save sequence and the two layouts |
| #45 multi-instance tests | Per-instance ports and memory; real-server tests of the open items |
| #56 backup engine | The completion signal (`saved`), the guaranteed `save-on`, and the two consistency levels (`consistent` for a stopped copy, `world-consistent` for a live one) |
| #23, #24, #69 deployment (ADR 0002 hand-off) | The file-access rule in section 5: install root ownership and mode, the manager in group `gsm-game`, `UMask=0007` |
| #46, #47 | Deferred; they reopen S1, S2 and S10 when taken up |

## 12. Owner choices

Made on 2026-12-15 when this ADR was drafted:

1. **S2:** releases that run on the installed Java (26.x), not a wider range.
2. **S7:** the management server first, the status ping as the fallback.
3. **S4:** the EULA accepted per install in the UI.
4. **S6:** RCON off by default and not used.

The earlier owner decision of 2026-11-26 (Java Vanilla first; Paper, other distributions and Bedrock deferred) is **S1**. The rest (the launch definition, the backup sequence, the configuration allowlist and the section 8 constraints) are my proposal and need the owner's review. After acceptance: #14 closes when the PR that adds this ADR merges (it carries `Closes #14`), and #16, #38, #39, #40, #41, #42, #43, #44, #45, #56 and the Hytale recheck (#15) get a dated note against this ADR.
