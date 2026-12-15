# Phase 0: Minecraft server assessment

Output of [#14](https://github.com/Battle-Cattle/BCUK-Game-Server-Manager/issues/14) (part 6 of 8 of #1). Documentation only: nothing was run, installed or changed.

- **Checked against:** `main` @ `80d986d` (2026-12-15). Where this document and [ADR 0004](../adr/0004-minecraft-initial-scope.md) differ, the ADR governs.
- **Sources read (2026-12-15):**
  - Mojang's version manifest (`piston-meta.mojang.com/mc/game/version_manifest_v2.json`) and the per-version JSON for the latest release, **26.4**. These are primary sources.
  - Microsoft's Bedrock Dedicated Server pages on learn.microsoft.com (*getting started*, *server.properties*, *commands*). Primary for Bedrock.
  - The community **Minecraft Wiki** (minecraft.wiki) for Java server behaviour: `server.properties`, Query, RCON, Server List Ping, `save-*`, `stop`, `list`, `whitelist`, `op`, `ban`, the management server, the 26.x release pages, and the RakNet and Bedrock pages. **This is a third-party source, not official documentation.** Where a fact matters for a decision it is marked, and the official or a tested source is named in section 12.
- **Not read:** `www.minecraft.net/en-us/download/server` and `.../bedrock` (both returned HTTP 503 on two attempts), the Minecraft EULA text, the parts of the 26.x wiki pages beyond the first ~40,000 characters, and every Paper, Fabric, Forge and NeoForge page.
- **Not tested:** no server was run. Everything below is what the documentation says, not observed behaviour. Where an automated page extraction contradicted the verbatim text, the verbatim text was used.
- **Status:** input to ADR 0004 (this issue), ADR 0005 (#16) and Phase 3 (#4). Not a decision.

Legend: **Confirmed** = stated by a primary source. **Wiki** = stated only by the community wiki. **Unconfirmed** = not stated, or contradictory, so test before an adapter relies on it. **Unsupported** = documented as absent.

## 1. Summary

| Question | Java Vanilla | Bedrock |
|---|---|---|
| Dedicated server available? | Yes: `server.jar` from Mojang's manifest (Confirmed) | Yes: a `.zip` from minecraft.net (Confirmed by Microsoft docs; download page itself not read) |
| Obtaining and versioning | Manifest, per-version JSON, **SHA-1** and size per file (Confirmed) | Versioned zip URLs (Wiki only); no machine-readable manifest found |
| Runtime | **Java 25** for 26.x (`javaVersion.majorVersion` 25 in the 26.4 JSON); older versions need older Java (Wiki, secondary) | Native binary; Ubuntu is the only officially supported Linux (Confirmed); needs `LD_LIBRARY_PATH=.` |
| Unattended install | No account needed to download. **EULA** must be accepted by `eula=true` (Wiki) | Download terms not read (Unconfirmed) |
| Graceful stop | `stop` on the console (Confirmed by wiki); **signal behaviour not documented** | `stop` on the console (Confirmed); signal behaviour not documented |
| Console | stdin/stdout, RCON (TCP, cleartext), and since 1.21.9 a **management server** (JSON-RPC over WebSocket) | stdin/stdout only. **No RCON** (Wiki); no query |
| Player count | Several sources, none perfect (section 5). **Management server `players`** is the most direct | No documented count source: `/list` output is not documented; RakNet ping is **deprecated** (26.60). Treat as **unavailable** until tested |
| Backup | `save-off`, `save-all flush`, copy, `save-on`; completion signal only through the management server (Wiki) | `save hold`, `save query`, `save resume` (Wiki) |
| Whitelist, ops, bans | Commands and JSON files; file edits need reload or rejoin (Wiki) | `allowlist.json` with `/allowlist reload`; `op`, `kick` (Confirmed) |
| Mods and plugins | None for Vanilla | Add-ons (behavior and resource packs); out of scope |

## 2. Obtaining, updating and versioning

### Java Edition (Vanilla)

- **Manifest.** `version_manifest_v2.json` has `latest.release` (**26.4**, released 2026-12-08 at assessment time) and `latest.snapshot`, and one entry per version with `id`, `type`, `releaseTime`, `url` and a `sha1` of the per-version JSON. Release ids are now of the form `26.x` or `26.x.y` (the game switched numbering in 2026). *Confirmed.*
- **Per-version JSON.** `downloads.server` has `url` (on `piston-data.mojang.com`, a different host from the manifest and per-version JSON on `piston-meta.mojang.com`), `sha1` and `size` (26.4: 64,185,881 bytes). `javaVersion` gives `component` (`java-runtime-epsilon`) and `majorVersion` (25). Every hash seen uses **SHA-1**; no SHA-256 was seen in the part read. *Confirmed.* The manager must verify SHA-1 and size, and also check the server URL's host.
- **Java requirement.** 26.x needs Java 25. 1.20.5 to 1.21.11 need Java 21, 1.18 to 1.20.4 need Java 17, 1.17 and 1.17.1 need Java 16, older need 8 or less. *Wiki / secondary sources;* the authoritative value is the `javaVersion` field of each version's JSON, which the adapter should read instead of keeping a table.
- **Updating.** There is no in-server updater. An update is a new `server.jar` for a chosen version, with the world kept. Downgrades are unsafe after a world has been opened by a newer version (world format upgrade). *Wiki, general knowledge; unconfirmed here.*
- **EULA.** On first run the server writes `eula.txt` with `eula=false` and exits until it is `true`. Accepting it is a **licence decision by the owner**, not something the manager may do silently. *Wiki.* The EULA text itself was not read.
- **Detecting a version.** `server.jar` contains `version.json` (id, data version, protocol version). `latest.log` also prints the version at start (Unconfirmed from the pages read).

### Bedrock Edition

- The server is a `.zip` from `minecraft.net/download/server/bedrock`. URL forms seen on the wiki: `https://www.minecraft.net/bedrockdedicatedserver/bin-linux/bedrock-server-<version>.zip` (release) and `.../bin-linux-preview/...` (preview). Wiki listed release `1.26.70.3` and preview `1.27.0.22`. There is **no manifest**; the latest version has to be scraped from the download page. *Wiki, secondary; the download page returned 503.* (Unconfirmed)
- Linux: unzip into an empty folder and run `LD_LIBRARY_PATH=. ./bedrock_server` (Confirmed). Microsoft says Ubuntu 18 or later; the wiki says Ubuntu 22.04 and glibc 2.35 or later. The host is Ubuntu 26.04, so both are met.
- Updating is replacing the binaries while keeping `worlds/`, `server.properties`, `allowlist.json` and the packs. *Unconfirmed here.*

## 3. Runtime, launch, ports and shutdown

| Item | Java Vanilla | Bedrock |
|---|---|---|
| Launch | `java -Xms… -Xmx… -jar server.jar --nogui` (`nogui` also works). The working directory holds the world and config | `LD_LIBRARY_PATH=. ./bedrock_server` in its directory |
| Game port | TCP `server-port` (25565); **query is UDP** on `query.port` | UDP `server-port` 19132 (v4) and `server-portv6` 19133. Also binds 19132/19133 for LAN visibility unless `enable-lan-visibility=false` |
| Other ports | RCON TCP 25575 (off by default), management server (off by default; port 0 means random) | none |
| Graceful stop | Console `stop`: "Saves all changes to disk, then shuts down." The wiki documents **no SIGTERM or SIGINT handling** and the wiki's own start scripts send `save-all` then `stop` through `screen`. *Signal behaviour: Unconfirmed* | Console `stop` (owner permission) |
| Stop over the management server | `minecraft:server/stop` (Wiki) | none |
| Startup detection | Not documented. Candidates: the log line, the management server's `server/started` notification, or the status ping answering. Unconfirmed | Not documented |
| Memory | JVM heap set by the launch definition. 26.x defaults: the wiki says a 4 GB default heap and ZGC for the client launcher; whether this applies to a plain `java -jar` server is unclear | Native; no heap setting |
| Resources | 11 GiB shared, no swap (host assessment): each Java server needs an explicit `-Xmx` and a systemd `MemoryMax` above it | same |

## 4. Console and administration

- **stdin/stdout (Java and Bedrock).** The console reads commands from stdin and writes to stdout and `logs/latest.log` (Java). The supervisor must therefore hold a persistent stdin for each server (ADR 0002 decides how). The wiki start scripts use `screen`/`tmux`, which the supervisor does not need to copy.
- **RCON (Java only).** TCP, Source RCON protocol: packet `Length, RequestId, Type, Payload, 0, 0`, little-endian. Type 3 login, 2 command, 0 response. A reply with the same request id means success; **request id -1 means failure**. Server-to-client payloads are at most 4096 bytes, and longer output is split, with no reliable end marker (the wiki suggests a second invalid command as a sentinel). The password and all traffic are **cleartext**. Disabled by default, and with a blank password RCON refuses to start. `broadcast-rcon-to-ops=true` by default copies command output to online operators. *Wiki.* The Bedrock server has **no RCON** (Wiki).
- **Management server (Java, 1.21.9 and later).** A JSON-RPC 2.0 API over WebSocket, configured in `server.properties`: `management-server-enabled` (default false), `-host` (localhost), `-port` (0 = random), `-secret` (40 characters, generated and **written back into `server.properties`** if empty), `-allowed-origins`, `-tls-enabled` (default true), and a PKCS12 keystore. **Reported by Mojang's 1.21.9 release notes (not verified here): the server will not start when TLS is enabled without a keystore**, and TLS defaults to enabled with an empty keystore path. First-run setup (#39) must therefore supply a keystore or an explicitly approved TLS-off setting, which #42 decides (ADR 0004 S7). Authentication: `Authorization: Bearer <secret>`. It offers `minecraft:players`, `minecraft:server/status`, `minecraft:server/save` (with `flush`), `minecraft:server/stop`, allowlist, bans, operators, game rules, settings, and notifications (`started`, `stopping`, `saving`, `saved`, players joined and left). *Wiki; the protocol version was still changing in 26.2 and 26.3 (3.0.0, 3.1.0).* It is the only source found that reports when a save has finished.
- **What is safe to send.** Commands taking a free-form player name, `execute`, `function` and anything else a person could use to run arbitrary game logic must not be forwarded raw. The manager sends registered, validated commands (`stop`, `save-*`, `list`, `whitelist`, `op`, `kick`, `say`) with arguments checked (see ADR 0004). A free console is a separate, permission-gated capability (ADR 0003 `console`).

## 5. Player count and player list (decides inactivity shutdown)

The spec makes **zero players from a valid, fresh count** the only inactivity condition, so each source is judged on whether it can say "valid", "fresh" and "unavailable".

### Java Vanilla

| Source | What it gives | Freshness and reliability | Failure modes | Verdict |
|---|---|---|---|---|
| **Management server** `minecraft:players`, `server/status`, join and leave notifications | Count and list, from inside the server | Live, request/response, with push notifications | Needs 1.21.9 or later; off by default; secret and origin rules; protocol still changing. If the socket is down the count is **unavailable** | **Best candidate** where supported. Untested |
| **Status ping** (TCP Server List Ping) | `players.online`, `players.max`, optional `players.sample` | Per request, but **possibly a cached snapshot**: a reviewer reading the 26.3 server source reports a rebuild about every 5 seconds (unverified here), so reply arrival time is not the time of the count | `enable-status=false` suppresses the reply; **26.4 adds `allowed-connection-ids`, which can reject status requests**; `hide-online-players` removes the sample but not the counts; the legacy-ping fallback (`enable-legacy-status`, 26.4) | Good fallback for the **count**; the list may be hidden or capped. Needs a timeout and a reply parsed as well-formed JSON |
| **Query** (UDP, GameSpy-style) | `numplayers`, `maxplayers`, and in the full stat the player names | The wiki says the full stat is **cached for 5 seconds**; challenge token lasts about 30 s | Off by default (`enable-query`); a wrong token gets **no reply**, so offline and refused cannot be told apart; UDP loss | Usable, but weaker than the ping. Never treat a timeout as zero |
| **RCON `list`** | Names (and UUIDs with `list uuids`) | Live | Needs RCON enabled with a password in a file and on a socket; the **output text format is not documented** on the wiki page (the commonly seen "There are N of a max of M players online:" is unverified here) | Possible, parsing is fragile. Not recommended as the primary source |
| **Log parsing** (`joined the game`, `left the game`) | Inferred | Not authoritative: lost lines, restarts, crashes and log rotation make the inferred count wrong | | **Not allowed** as a source for inactivity |

Notes for ADR 0005: freshness must be defined per source (a timestamp, a maximum age, an explicit `unavailable` and `stale` state). For the status ping the arrival time is **not** the time of the count, and no maximum age is known, so ADR 0004 treats a ping count as informational only unless #42 proves a bound. A server that is starting, saving or paused (`pause-when-empty-seconds`, default 60) may answer slowly or not at all; the paused state itself implies zero players, but **only the server's own answer may be trusted**, not the setting. A timeout is never zero.

### Bedrock

- No RCON and no query. The wiki page names `/list` (Bedrock docs: "Lists players on the server", permission Any) but its **output format is not documented**.
- The RakNet **Unconnected Pong** carries a semicolon-delimited server string, but the field layout and whether the count is accurate are not on the pages read. **RakNet was deprecated in 26.60** and NetherNet became the default dedicated-server transport in 26.50, so a RakNet ping may stop working. *Wiki.*
- Script API or add-on based counting was searched for and **not found documented**.
- Conclusion: for Bedrock the count is **Unavailable** until a source is tested, so Bedrock must declare no reliable player count and inactivity shutdown must stay disabled for it (spec 12).

## 6. Configuration, worlds and backup

- **Java files** (server working directory): `server.properties`, `eula.txt`, `whitelist.json`, `ops.json`, `banned-players.json`, `banned-ips.json`, `logs/`, `libraries/`, `versions/`, and the world folder named by `level-name` (default `world`). The wiki says **a restart is needed** after editing `server.properties`. *Wiki.*
- **World layout changed in 26.1.** The default dimensions moved under `<world>/dimensions/minecraft/{overworld,the_nether,the_end}` (they were `region` plus `DIM-1` and `DIM1`), player files moved to a `players` folder, and `data/` files are now namespaced. *From an automated summary of the 26.1 release page; not verified verbatim.* An import and a backup must therefore handle both layouts, and the adapter must not assume `world_nether` and `world_the_end`.
- **Java safe backup:** `save-off`, then `save-all flush` (which "freezes the server for a short time" and saves everything to disk), copy the world, then `save-on`. **This is not a fully consistent live backup:** `save-off` does not stop writes to the player, advancement and statistics files, so a live copy can hold player data from a different moment than the world. Only a stopped-server copy, or another verified mechanism, is consistent. *Wiki.* **There is no documented message that says the save finished**; only the management server's `saving` and `saved` notifications do. `save-off` resets on restart. A backup must always run `save-on` afterwards, even on failure, and must be skipped if writes were already off. *Wiki.*
- **Bedrock safe backup:** `save hold` (queues writes), `save query` (lists files and byte lengths to truncate to), copy and truncate to those lengths, then `save resume`. `save query` and `save resume` fail if hold is not active. *Wiki.* The world is under `worlds/<level-name>/`.
- **Bedrock files:** `server.properties` (keys such as `server-port`, `max-players` default 10, `level-name` default "Bedrock level", `allow-list` default false, `online-mode`, `enable-lan-visibility`, `content-log-file-enabled`; **no RCON or query keys**), `allowlist.json` (`name`, optional `xuid`, `ignoresPlayerLimit`), `permissions.json`, `worlds/`, `behavior_packs/`, `resource_packs/`. *Microsoft docs.* The log is `Dedicated_Server.txt` (Wiki).
- **Disk and memory.** A vanilla world grows with exploration, and the 63 GB free on the host is shared with the bot. Per-instance quotas and a retention rule are needed (Phase 5).

## 7. Whitelist, bans and operators

- **Java.** `whitelist.json` is a list of `{uuid, name}`; `ops.json` entries have `uuid`, `name`, `level` and `bypassesPlayerLimit`; ban files are `banned-players.json` and `banned-ips.json`. Commands `whitelist add|remove|list|on|off|reload`, `op`, `deop`, `ban`, `ban-ip`, `pardon`, `banlist`. Editing `whitelist.json` while running needs `whitelist reload`; editing `ops.json` needs the player to rejoin; the ban files' shape and live-edit behaviour are not documented on the pages read. *Wiki.* **The whitelist default is disputed:** `white-list=true` in the 26.4 default block (a change in 26.3), older pages say off. Do not assume either; read `server.properties`. The management server has allowlist, ban and operator methods that avoid file edits.
- **Offline UUIDs.** With `online-mode=false`, UUIDs are derived from names, and any ops, whitelist and bans need those. The adapter must read `online-mode` before writing a UUID.
- **Bedrock.** `allowlist.json` with `/allowlist add|remove|reload`; `op`, `deop`, `kick` (and `/permission`). Which commands work from the console is **not stated** on the Microsoft page, only their permission levels. *Unconfirmed.*

## 8. Mods and plugins (recorded for the deferred scope)

- **Vanilla:** none. #46 does not apply to it.
- **Others (not researched here):** Paper (plugins), Fabric, Forge and NeoForge (mods) each have their own loader, directory layout and version rules. This assessment did not read their documentation, so nothing about them is claimed. #47 must research them when picked up.
- **Bedrock:** behavior and resource packs at the server and world level (Microsoft docs). Not Java-style mods; the adapter must not share Java's model.

## 9. Detecting an existing installation

| Signal | Java Vanilla | Bedrock |
|---|---|---|
| Marker files | `server.properties` and `eula.txt` beside a `server.jar` or `versions/<v>/server-<v>.jar` and `libraries/` | `bedrock_server` binary with `server.properties` and a `worlds/` directory |
| Version | `version.json` in the jar; `versions/<v>/` folder name | Not found in the docs read. Possibly the log header |
| World | The folder named by `level-name`, containing `level.dat` | `worlds/<level-name>/` |
| Distribution | Paper and others add `paper.yml`/`config/`, `plugins/`, `mods/` or their own jar names. A Vanilla import must **refuse or mark** anything that looks like another distribution | n/a |
| Running instance | A listener on the game port, a PID file, a `screen`/`tmux` session. The importer never signals a process it cannot verify | same |

Import never enables inactivity shutdown (spec rule), never starts the server and never edits the files.

## 10. Bedrock at the level needed to keep the design open

Nothing in the Phase 3 and ADR designs may assume the following for Bedrock:

1. Different download source and no manifest.
2. Native binary, no Java runtime, no JVM options.
3. No RCON, no query, and no verified player-count source (RakNet is deprecated).
4. A different backup sequence (`save hold`, `save query`, `save resume`) and a different world layout.
5. UDP only, two ports (v4 and v6), and LAN visibility binding fixed ports.
6. `allowlist.json` and `permissions.json` rather than `whitelist.json`, `ops.json` and bans files.

The capability model (ADR 0005) must let Bedrock omit RCON, query, a reliable player count and Java-style version detection without faking them.

## 11. Findings that affect the plan

1. **Java 25 is installed on the host (OpenJDK 25.0.5.1)**, which meets 26.x, but older Minecraft versions need Java 21, 17, 16 or 8 (see section 2). The first release should support **only versions whose required Java is installed**, and read `javaVersion` from each version's per-version JSON (the manifest entry only gives its URL and hash) rather than guess. Multiple JDKs are deferred with the wider version range (ADR 0004 S2).
2. **The management server is the best player-count source, but it needs 1.21.9 or later, an enabled setting and a secret in a file.** The manager owns the instance's `server.properties` and can set these at install time, but it must keep the secret out of the audit log, the API and the console stream. The status ping can show a count, but a cached snapshot has no known maximum age, so it cannot drive inactivity shutdown unless #42 proves a bound.
3. **No timeout is zero.** Every source can fail silently; the count result type must carry `unavailable` and `stale` (ADR 0005).
4. **Backups need the server's cooperation, and a live copy is not fully consistent.** `save-all flush` blocks; completion is observable only through the management server's `saved` notification, and ADR 0004 S8 requires it before a live copy is called world-consistent (without it only a stopped copy is offered). The notice carries no identifier, so ADR 0004 therefore labels a live copy `unverified` until #44 shows how the notice can be attributed to the flush.
5. **Stop is a console command.** Signal handling is undocumented, so the supervisor keeps the stdin `stop` command as the graceful path and uses a signal only through a path ADR 0002 already defines. No silent kill.
6. **26.x moved world files.** Backup, import and the world list must not assume `world_nether` and `world_the_end`.
7. **EULA:** decided in ADR 0004 S4: accepted per install by a person with `administer`, with the manager recording who accepted and when.
8. **Version naming changed** (26.x), so "latest" must be read from the manifest and never parsed as `1.x`.
9. **Third-party sourcing.** Several Java facts rest on the community wiki and an automated page extraction. They are acceptable for planning but must be confirmed on a real server before an adapter declares the capability.

## 12. Open items and what would unblock them

| Open item | What would unblock it | Needed by |
|---|---|---|
| Real-server tests of the management server (auth, `players`, `status`, `saved` notifications, behaviour while starting and stopping) | Run Vanilla 26.4 on the host or a test machine | #42, ADR 0005 |
| Status ping behaviour with `allowed-connection-ids`, `enable-status=false`, `hide-online-players` and while paused | Same | #42 |
| Signal handling (SIGTERM saves the world?) | Same: send SIGTERM and read the world and log | #41, ADR 0002 hand-off |
| Startup-detection signal | Same: compare the log line, the `started` notification and the first successful ping | #41 |
| 26.x world layout and upgrade rules | Read the 26.1 release notes in full, then inspect a real world | #40, #44 |
| `list` and `/list` output formats | Same | #42 |
| Minecraft EULA text and the download terms | The owner reads `minecraft.net/eula` and the download pages (both returned 503 here) | #39 |
| Bedrock: version source, console commands, player-count source | Download the server and test it | #47 |
| Paper, Fabric, Forge, NeoForge | Research when #47 or #46 is picked up | #46, #47 |
| Whether the manager may set `eula=true` | Decided: ADR 0004 S4 (per install, by a person with `administer`) | #39 |

## 13. Effect on the Phase 3 issues (#4)

Provisional until the ADRs land; recheck each against them and add a dated note.

| Issue | Effect |
|---|---|
| #38 adapter skeleton and launch definition | Launch definition is `java` with a validated JVM argument allowlist, `-jar server.jar --nogui` and a per-instance directory, port and memory limit. A Java runtime is chosen from `javaVersion` |
| #39 installation and version management | Manifest-based download with SHA-1 and size check; EULA step accepted by a person with `administer`; `server.properties` created with the management server on |
| #40 import and detection | Markers in section 9; refuse other distributions; handle both world layouts |
| #41 console, startup detection and graceful shutdown | `stop` on the console; startup detection source to be decided by test; no silent kill |
| #42 reliable player count and list | Management server first; the status ping is informational unless #42 proves an age bound; query unused; never zero on failure; list may be partial |
| #43 configuration and player administration | `server.properties` edited only while stopped; whitelist, ops and bans through commands or the management server |
| #44 world management and backup preparation | `save-off` / `save-all flush` / `save-on` with a guaranteed `save-on`; world folders by layout |
| #45 multi-instance tests | Per-instance ports for game and management (query only if enabled later; RCON off); each needs its own directory and heap |
| #46, #47 | Deferred. Vanilla has no mods or plugins; Bedrock and other distributions are researched then |
