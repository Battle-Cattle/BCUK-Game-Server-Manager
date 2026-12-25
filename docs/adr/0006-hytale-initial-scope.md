# ADR 0006: Hytale initial scope

- **Status:** **Accepted** by the repo owner on 2026-12-25 (PR #186), who accepted the recommendations. (Proposed earlier the same day.)
- **Date:** 2026-12-25
- **Issue:** [#88](https://github.com/Battle-Cattle/BCUK-Game-Server-Manager/issues/88) (part 0 of 7 of #5)
- **Checked against:** `main` @ `c445094`
- **Inputs:** [`docs/spec.md`](../spec.md); [`hytale-assessment.md`](../phase-0/hytale-assessment.md) (especially section 13); [ADR 0002](0002-process-supervisor.md) sections 8 to 10; [ADR 0004](0004-minecraft-initial-scope.md); [ADR 0005](0005-adapter-contract-and-capabilities.md).

## 1. Context

This ADR chooses Hytale's values for the contract in ADR 0005, so that #48 to #54 do not each decide them again. No Hytale server has been run. The *Server Manual* facts come from a saved copy (assessment header). The *Server Provider Authentication Guide* and the downloader's `QUICKSTART.md` have **not been read**, so nothing here relies on them.

## 2. Decisions

| # | Decision | Chosen | State |
|---|---|---|---|
| H1 | Authentication | A person does the device login. No unattended or provider route | Accepted |
| H2 | Download | Hytale Downloader CLI, official host only, digest computed and pinned (trust on first use) | Accepted |
| H3 | Updates | The manager applies them, only when a person asks. The server's own updater is off | Accepted |
| H4 | Launch | Direct `java`, a closed argument set, never `start.sh` | Accepted (ADR 0002 already rules out `start.sh`) |
| H5 | Telemetry | `--disable-sentry` is passed | Accepted |
| H6 | Stop | Strategy `none` until a stop is verified | Follows ADR 0002 |
| H7 | Player count | Start without one. **Adding it is wanted** | **Owner, 2026-12-25** |
| H8 | Backups and credentials | Every copy `unverified`; credential files never copied out | Accepted |
| H9 | Import | A separate, owner-approved adopt step | Accepted |
| H10 | Ports and memory | UDP 5520 default. **No firewall is in place** (owner, 2026-12-25). Refuse a start over the memory ceiling | Firewall: owner fact. Rest accepted |

## 3. H1 to H3: authentication, download, updates

- **Device login** is an ADR 0005 `await-actor` step: interactive only, by a person with `administer`, audited, never by an API token, schedule or the bot. Only the person who started it sees the code and URL, and both are redacted from the persisted log and the live stream. It expires after 900 seconds. `--auth-mode offline` is never used.
- **Delivery to the server:** after the person starts the step, the manager writes the registered command `/auth login device` to the running server's stdin (ADR 0005 `console.sendRegistered`). This depends on the server reading piped stdin, which is untested (section 9). Without another verified path, a failed test means the server cannot be authenticated, and this ADR is revisited.
- **Unattended authentication** stays unsupported until the owner has read the provider guide and allows it by a dated note here.
- **Licence limit:** unverified (sources say 100 or 500). The manager enforces neither.
- **Download:** the downloader is a registered tool and runs as a registered job (ADR 0005 section 7). Its host list is exact and set by #49 from what the tool actually contacts. No published hash is recorded, so the `unverified` flag and the pinned digest apply. This does not prove the first download is genuine. Bootstrap from `HytaleServer.jar` is not used.
- **Updates:** `Update.AutoApplyMode=Disabled` is written at install and is manager-owned. `HYTALE_DISABLE_UPDATES` is also set in the launch environment. An update is downloaded by a job into a staging directory and applied by the `copy-staged-files` pre-start action on an explicit intent (ADR 0002 section 9).
- **Console:** `/update` and `/auth` typed on the console by a person are refused (the manager's own registered login command is not) (ADR 0005 section 5). A command typed in game by an operator cannot be blocked this way; #51 tests whether the two settings above stop it.
- **Exit code `8`** is still declared as an expected restart.

## 4. H4 and H5: launch

- `executable`: a Java 25 runtime the manager chose.
- `workingDirectory`: the install's `Server/` directory.
- JVM arguments, closed set: `-Xms`, `-Xmx`, `-XX:AOTCache=HytaleServer.aot`.
- Then, always: `-jar HytaleServer.jar`.
- Server arguments, closed set: `--assets ../Assets.zip`, `--bind`, `--disable-sentry`.
- Never passed: `--accept-early-plugins`, `--allow-op`, `--auth-mode offline`, and the `--backup` flags.
- `jvm.options` is not read at launch. On import, each line must be in the closed set or it is shown and dropped.
- #48 checks the set against the full `--help` output before adding any flag.
- View distance is an editable, range-checked setting (default no higher than the manual's 12 chunks). #52 finds the key.

## 5. H6: console and stop

Stop strategy `none` (ADR 0002 section 8): `stop` is refused with the reason, and confirmed forced termination is the only deliberate stop. `/stop` and `SIGTERM` are candidates for #51. A signal qualifies only if a test shows a save and a clean exit. RCON and plugin channels are never a stop strategy.

## 6. H7: player count

- **First release:** no count, so inactivity shutdown is off with an explanation. No plugin is installed.
- **Planned addition (#52):** test `Nitrado:Query` (with `Nitrado:WebServer`) first, since the `http-json` probe already exists. `HyQuery` needs a new `udp-query` probe kind and so a supervisor release. A first-party plugin is the last choice.
- **Rules for a count:** ADR 0004 section 6 and ADR 0005 section 6. A missing plugin, error or timeout is `unavailable`, never zero. Without a verified age bound and a way to get a new sample, it is informational only.
- **Plugin install:** an explicit action by a person with `administer`, from an exact source with a pinned digest. Never inferred on import.
- **No firewall:** the plugin's HTTP endpoint must listen on loopback only. #52 must show that it does. If it cannot, the plugin is not used until the host blocks the port.
- **Secret:** if the endpoint needs a token, it is delivered as a `secretId` (ADR 0005 section 8).
- **Count alone does not enable inactivity shutdown.** It also needs a verified graceful stop (ADR 0005, gate C5).

## 7. H8 and H9: backups, credentials, import

- A stopped copy is `unverified` until a graceful stop is verified (ADR 0004 section 7). No live copy is offered in the first release. The server's `--backup` is not used.
- `Server/auth.enc`, `Server/auth.key` and any credential file the downloader writes are secrets: never logged or returned, and excluded from backups, diffs, history, import and export. A restored server needs a new device login.
- **Accepted risk:** all games run as `gsm-game`, so a Hytale mod or plugin can read every server's credentials.
- **Import** detects without changing anything. Where ownership prevents managing the tree, a separate **adopt** step changes it, with owner approval each time (shared with #40).

## 8. H10: ports and memory

- One UDP port per instance, default 5520, `exposure: public`, always passed with `--bind`.
- The owner reports no firewall, so every port the server or a plugin opens is reachable from the internet. Anything not meant to be public must bind loopback.
- **Memory:** a start is refused if the outstanding reservations plus this one's declared limit exceed the group ceiling. A server holds a reservation from the moment its start is admitted, before any unit is launched, until its start is abandoned without launching or its processes have all exited. That covers pending, starting, running and stopping servers, and any other with a live process. The check and the new reservation are one serialised step, so two starts cannot both pass. This rule is game-neutral and belongs to the shared foundation, not the Hytale adapter.

## 9. Capabilities, provisional until verified

A test flips a row by a dated note, not by rewriting this ADR.

| Capability | State at first | What flips it | Issue |
|---|---|---|---|
| Install, manual update | Unavailable (not verified) | A real install and a real update succeed. Downloads keep the `unverified` flag until there is a hash source | #49 |
| Console read | Unavailable (not verified) | A real server's output reaches the console stream | #51 |
| Device login (server) | Unavailable (not verified) | `/auth login device` written to stdin completes a login | #49, #51 |
| Console send | Unavailable (not verified) | Piped stdin works without a terminal | #51 |
| Graceful stop | Unavailable (not verified), strategy `none` | A tested command or signal saves and exits cleanly | #51 |
| Stopped backup | Unavailable (not verified), later level `unverified` | A copy of a real stopped server restores and starts. A verified graceful stop allows `consistent` | #53 |
| Live backup | Unsupported | A tested consistent method | #53 |
| Player count | Unavailable | A source with a verified age bound, bound to loopback | #52 |
| Player list, player management | Unavailable (not verified) | Tests on a real server | #52 |
| Inactivity shutdown | Unavailable | Player count and graceful stop both verified | #52, #61 |
| Plugins, mods | Unsupported | A later contract version | |

## 10. Validation

Real-server tests need a game licence.

| Open item | Test | Issue |
|---|---|---|
| Readiness | Find a reliable log line, or use the UDP `port-listening` signal | #51 |
| Install and update | Install, then update to a newer version, on a real server | #49 |
| Console output | A real server's lines reach the stream | #51 |
| Stopped copy | Restore it and start the server | #53 |
| Login delivery | The registered command on stdin completes a login | #49, #51 |
| Device login secrecy | The code and URL appear in no log, stream or other person's view | #49 |
| Updater off | No download, staging or exit `8` with both settings on, including `/update` typed in game | #51 |
| Staged update | A downloaded update is applied only on intent; a failed copy leaves the server stopped | #49 |
| stdin | Commands work; record behaviour on end-of-file and holder death | #51 |
| Argument set | Compare with `--help`; refuse anything outside it | #48 |
| Credentials | A planted value appears in no API response, backup, diff or export | #50, #53 |
| Plugin endpoint | Listens on loopback only; record caching, age and failure responses | #52 |
| Two instances | Separate UDP ports, directories and logins | #54 |

## 11. Consequences

Phase 4 can start without reading the provider guide or settling the unknowns. Each capability is reported as unavailable until its test passes. The first release of Hytale support cannot stop a server gracefully or shut it down when idle, and every backup is `unverified`. Each server install needs a person for the device login.
