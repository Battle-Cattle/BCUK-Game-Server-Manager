# ADR 0002: Process supervisor, process identity and local interface

- **Status:** **Accepted** by the repo owner on 2026-12-08, who confirmed all four choices in section 13 as written, with no changes. The host checks in section 12 are conditions of Phase 1 (#22, #26). (Proposed earlier the same day.)
- **Date:** 2026-12-08
- **Issue:** [#12](https://github.com/Battle-Cattle/BCUK-Game-Server-Manager/issues/12) (part 4 of 8 of #1)
- **Inputs:** [`docs/spec.md`](../spec.md) sections 5, 11, 12, 18, 21; [ADR 0001](0001-stack-and-repository-layout.md); [`host-assessment.md`](../phase-0/host-assessment.md) (live host, 2026-11-28); [`hytale-assessment.md`](../phase-0/hytale-assessment.md).
- **Decides:** the supervision mechanism, process identity and how it is verified, the supervisor's persistent state, the local interface and its security, lifecycle, console capture, crash and reboot handling, the inactivity engine's place, service users, and how the spec's failure modes are tested.
- **Does not decide:** the adapter contract and the probe kinds (#16), the manager's authentication (#13), the API's console endpoints (#33), deployment scripts (#26, #69).

## 1. Context

The supervisor is a mandatory, independent component (spec 5). Game servers must survive restarts of the bot, the manager API and the supervisor itself. The supervisor must never signal a process it cannot positively identify, must never silently force-kill, and must keep running inactivity checks while the API is down (ADR 0001 section 5). ADR 0001 left open: the local transport, the supervisor's own state, the persistent console endpoint, `KillMode`, the check-then-signal window, crash policy and service users.

## 2. Facts this ADR rests on

**Tested on 2026-12-08** in this repository's build container (Linux 6.18, Node 22.23.5, plain Linux, **no systemd, cgroup v1**). The host runs Node 24 on systemd 259 with cgroup v2, so anything about systemd or cgroups is documentation only, and section 12 turns it into host checks.

| Fact | How it was checked |
|---|---|
| A **holder** process that owns a child's stdin and stdout pipes lets a controlling client disconnect for seconds and reconnect: the game saw no EOF and no signal, history was intact, and the holder timestamped and rotated its own log | Prototype holder, fake game, three client sessions |
| If the holder itself is killed (`SIGKILL`), the game sees `STDIN-EOF` and `SIGPIPE` and exits. So the holder is a component whose crash stops the server, and it must stay small | Same prototype |
| `node:http` over a Unix socket works, including streaming (SSE) responses. Setting `umask(0o117)` before `listen` creates the socket as `0660` with no wider window. A clean `close()` removes the socket file | Prototype |
| Node exposes **no peer credentials** for a Unix-socket connection (`remoteAddress` is `null`; no `SO_PEERCRED` accessor). Who connected cannot be learned from the connection | Prototype |
| A Unix socket path longer than about **108 bytes** fails in `listen` with a misleading `EADDRINUSE`. Paths must be short and their length checked at startup | Tested at 100, 107, 108 and 120 bytes |
| `/proc/sys/kernel/random/boot_id` exists. Start time in `/proc/<pid>/stat` is in clock ticks since boot, so it repeats across reboots unless paired with the boot ID | Read on this machine |
| For another user's process, `/proc/<pid>/stat`, `cgroup`, `status` and `cmdline` can be read, but `exe` and `environ` (and `stat` on `exe`) fail with `EACCES`. So the supervisor cannot read the holder's or the game's executable without `CAP_SYS_PTRACE`, which is far too broad to grant | Prototype: a process as one user, read by another unprivileged user |
| In a **setgid** directory, a socket created by a process of another group takes the directory's group; in a directory without the bit it takes the creator's group (mode stayed `0660` either way) | Prototype run as an unprivileged user, both cases |
| A running process whose executable file was replaced shows `/path (deleted)` in `/proc/<pid>/exe`. Identity must compare the executable's **device and inode** (`stat` on the magic link), not its path | Tested |

**From the systemd documentation (version 262 man pages, 2026-12-08), not tested on the host:**

| Fact | Source |
|---|---|
| `KillMode=control-group` (the default) kills all remaining processes of the unit "on unit stop"; `process` and `none` let processes escape the unit and are marked "not recommended" and "strongly recommended against" | systemd.kill |
| `SendSIGKILL=no` stops the SIGKILL after the stop timeout. What state the unit ends in, and what happens to its processes at machine shutdown, is **not documented** | systemd.kill |
| `ExecStop=` is bounded by `TimeoutStopSec=`; remaining processes are signalled after it finishes | systemd.service |
| `systemctl kill` signals the unit's cgroup (`--kill-whom=cgroup`), so a PID is never named. `StartUnit`, `StopUnit`, `KillUnit` and `SetUnitProperties` need the polkit action `org.freedesktop.systemd1.manage-units` | systemctl, org.freedesktop.systemd1 |
| `%i` works in `ExecStart=`. That `BindPaths=`, `ReadWritePaths=`, `TemporaryFileSystem=`, `WorkingDirectory=`, `RuntimeDirectory=` and `MemoryMax=` accept specifiers is **not documented** | systemd.unit, systemd.exec |
| `TemporaryFileSystem=` plus `BindPaths=` can hide sibling directories and expose one. `Delegate=` hands a unit's cgroup subtree to its user | systemd.exec, CGROUP_DELEGATION |
| That polkit can be told the unit name or verb, so a rule can limit a user to specific units, is **not documented** on the pages read. That `InvocationID` is unique per start is **not documented** either | org.freedesktop.systemd1 |

## 3. Decisions

| # | Decision | Chosen | Rejected |
|---|---|---|---|
| D1 | Mechanism | **One systemd service per game server** (template `gsm-server@<id>.service`) whose main process is a small **holder** (`gsm-holder`, a second entry point of `apps/supervisor`) that runs the game as its child. The **supervisor** (`gsm-supervisor.service`) starts, stops and watches those units | One daemon that spawns the games itself; `tmux`; transient units made with `systemd-run` |
| D2 | Identity | The **unit and its cgroup** are the identity. Stored as a record: unit, `InvocationID`, boot ID, holder PID and start ticks, holder and game executable device and inode, working directory, launch-definition hash. The supervisor never signals by PID | Saved PID with a liveness check |
| D3 | Supervisor state | Per-server JSON files written atomically, plus an append-only JSONL audit log, under the supervisor's own directory. No database | SQLite, the API's database |
| D4 | Local interface | HTTP and JSON over a **Unix domain socket**, group-restricted, with a shared-secret bearer, TypeBox validation, a closed operation set and an actor field for audit | Loopback TCP API; D-Bus |
| D5 | Launch definitions | Registered, versioned, validated data. The holder revalidates before it runs anything. No shell | Free-form commands |
| D6 | Stop and kill | Graceful stop is a **stop strategy** from a closed set, run by the holder. Forced termination is a **separate two-step confirmed operation**, never automatic. systemd never sends `SIGKILL` on its own (`SendSIGKILL=no`) | Default systemd stop with `SIGKILL` after the timeout |
| D7 | Crashes and reboots | The supervisor reconciles against systemd and the holder's run record. Crash restart is **off by default**. A per-server start-on-boot policy is applied by the supervisor after it sees a new boot ID | Enabling each game unit at boot |
| D8 | Inactivity | The engine runs in the supervisor with its state in the same per-server file (ADR 0001 section 5) | The API runs it |
| D9 | Privilege | Three service users (supervisor, games, manager). The supervisor may only start, stop and signal `gsm-server@*` units; **no sudo, no root** | Supervisor as root; games as the supervisor's user |
| D10 | Supervisor crash policy | `Restart=always`: exit on any uncaught error and rely on reconciliation | Try to continue after an unknown error |

## 4. Mechanism (D1)

**Units.** `gsm-supervisor.service` runs as `gsm-supervisor`. `gsm-server@.service` is a template installed once by the deployment script (as root), run as `gsm-game`, with `Restart=no`, `SendSIGKILL=no`, `TimeoutStopSec` as an outer bound, `KillMode=control-group`, `NoNewPrivileges`, `ProtectSystem=strict`, `PrivateTmp`, `Delegate=yes`, `Slice=gsm-games.slice` (see Limits below) and `ExecStart=/opt/gsm/supervisor/current/bin/gsm-holder %i` and `ExecStop=/opt/gsm/supervisor/current/bin/gsm-holder-stop %i`. `ExecStop` is what runs when systemd stops the unit, including at **host shutdown**: it asks the holder over its socket to run the adapter's graceful stop strategy and waits for the game to exit, so the game saves before systemd sends any signal; `TimeoutStopSec` bounds the wait. Game units are **not enabled at boot**. The supervisor starts them.

**Writable paths.** `ProtectSystem=strict` makes the file system read-only except the API file systems (`/dev`, `/proc`, `/sys`), the unit's own private `/tmp` and `/var/tmp` (from `PrivateTmp`, not shared with other units) and what the unit lists in `ReadWritePaths=`. The template lists exactly these, each created at install time (units and `tmpfiles.d`, as root) and owned as shown:

| Path | Owner | Used for |
|---|---|---|
| The configured install roots (for example `/srv/gsm/servers`) | `gsm-game` | Game files and worlds: the game saves here |
| `/var/lib/gsm-game/` (`logs/<id>/`, `runs/<id>.json`) | `gsm-game`, group `gsm-supervisor` read-only | The holder's rotated console logs and run record; the supervisor reads them |
| `/run/gsm-console/` | `gsm-game`, group `gsm-supervisor` | The holder's console sockets (section 10) |

`/var/lib/gsm-supervisor/launch/` is read-only to the unit (group `gsm-game`). Apart from the private `/tmp` and `/var/tmp` and the API file systems named above, a path missing from this table is not writable by a game.

**Why this shape.**
- A game server then survives a restart of the supervisor, the API or the bot because it is not part of any of their units. Nothing depends on `KillMode=process`, which the systemd documentation recommends against.
- The game runs as `gsm-game`, not as the supervisor's user, so a compromised game cannot read or kill the supervisor's state. An own-daemon design could not do this without running as root (Node's `spawn` can only change user as root).
- systemd gives each server a cgroup (identity, memory accounting, the OOM killer scoped to it), the sandbox properties above, and a clean boot and shutdown story. The host has no swap and 11 GiB (host-assessment 5), so per-server limits matter.
- The holder fixes the console problem the host assessment raised (section 8): it owns the pipes, so the supervisor and API can come and go (section 2, first row).

**The holder** does four things only: validate and run the launch definition without a shell; own the game's stdin and output; keep a bounded, timestamped, rotated log and a console socket; run the stop strategy and record the exit code or signal in a run record. It has no dependency beyond `packages/contract`, Node built-ins and the logger, and changes rarely. If it dies, the game loses its console and stops (section 2, second row). That is the main cost of this design, and it is why the holder stays small and is tested hard (section 11).

**Limits** come in two layers, and only the first is outside the game's control.
1. **A group ceiling** on a slice (`gsm-games.slice`, set with `Slice=` in the template; `MemoryMax=` and `TasksMax=` are the hard ceilings, `CPUQuota=` a hard CPU ceiling if one is wanted, and `CPUWeight=` only a relative share against the bot and database; all are chosen by the owner and installed by root, #26). All game servers together can never exceed it, which keeps an out-of-memory kill away from MySQL and the bot (host-assessment 5). It is not per server.
2. **Per-server limits** (memory, tasks, CPU weight) come from the launch definition within caps in the supervisor's configuration. The holder applies them in a sub-cgroup of its delegated cgroup (check G4). The game runs as the same user as the holder, so it could raise its own sub-cgroup's limits up to the slice ceiling. Layer 2 is accounting and out-of-memory scoping against accidents, **not a security boundary**, and this ADR claims nothing more. A per-server limit the game cannot raise would need a unit per limit class or `systemctl set-property`. The latter is not used: it needs the same polkit action as starting units and would let a compromised supervisor change **any** property of those units. Revisit if per-server limits must hold against hostile games.

**Isolation between game servers** is not enforced by the operating system in this design: all game servers run as one user and share the permitted install roots. The systemd documentation describes hiding sibling directories with `TemporaryFileSystem=` plus `BindPaths=`, but it does not say these accept the instance specifier (check G6). The manager enforces per-server path scoping and permissions, and the table in section 4 lists the unit's `ReadWritePaths=` entries (the game also has its private `/tmp` and `/var/tmp`), and the only ones shared between servers are the install roots, the log and run-record directory and the console socket directory. Whether that is acceptable is section 13, choice 2.

## 5. Process identity (D2)

**Record** (one per server, written when the unit starts): server ID, unit name, `runId` and its components (`InvocationID`, or if G2 fails `ExecMainStartTimestampMonotonic` with the holder's PID and start ticks), boot ID, holder PID and `/proc` start ticks, holder executable device and inode, game process PID and start ticks (as reported by the holder), game executable device and inode, working directory, launch-definition hash, `startedAt`, supervisor identity. The two executable identities are **attested by the holder**, not read by the supervisor (rule 5).

**Rules.**
1. The unit name comes from the validated server ID, never from request text. The ID pattern is `^[a-z0-9][a-z0-9-]{0,39}$`.
2. "Is this the same run?" means: the unit is active, its **run identity** (`runId`) equals the record's, the boot ID equals the current boot ID, the holder's PID and start ticks match `/proc`, the process is in the unit's cgroup and runs as `gsm-game`, and the executable checks of rule 5 pass. `runId` is the unit's `InvocationID` (check G2) or, if G2 fails, the fallback identity: `ExecMainStartTimestampMonotonic` with the holder's PID and start ticks, taken together. Any mismatch marks the record **stale** and the server is not touched until reconciled.
3. **Graceful stop** goes to the holder over its socket. The holder is the game's parent, so a PID it signals cannot have been recycled: an unreaped child keeps its PID.
4. **Forced termination** is `systemctl kill --kill-whom=cgroup --signal=SIGKILL gsm-server@<id>.service`, issued only after rules 2 and 5 pass and the confirmation in section 8. This signals the unit's cgroup, so the supervisor never names a PID. The remaining window (the unit restarts between the check and the kill) is closed by the per-server operation lock: only the supervisor starts these units and `Restart=no` stops systemd doing so.
5. **Executable identity** compares device and inode, not paths (section 2). The supervisor runs as another user and cannot read `/proc/<pid>/exe` of the holder or the game (section 2), so the check has two parts. The supervisor reads for itself: start ticks, cgroup membership (must be the unit's) and owner (`gsm-game`), against the record. The command line is compared against the launch definition from the holder's attestation, so it does not depend on the supervisor being able to read `/proc/<pid>/cmdline`. The **holder attests** the rest: it reads its own and its child's executable device and inode and the child's command line (same user) at start and again on request, over its socket, and the supervisor refuses on any mismatch with the record. The attestation guards against accident and drift, not against a hostile game, which runs as the holder's own user (section 13, choice 2). If the holder cannot answer, the supervisor sends **no signal at all**, forced termination included: there is no unattested path. It reports the server as `stale` with the reason `holder-unreachable`, and clearing it is an operator action on the host (an administrator inspects the unit and, if needed, runs `systemctl kill` as root outside the manager). A graceful stop needs the holder anyway. The check, with the attestation, is a precondition of every signal.
6. A process outside a `gsm-server@` unit is never adopted and never signalled. An already-running server found while importing (spec 7) is reported, and the user stops it themselves before it can be managed.

## 6. Supervisor state (D3)

- Directory `/var/lib/gsm-supervisor/` (owner `gsm-supervisor`): `servers/<id>.json` (definition, hash, desired state, last-known lifecycle state, identity record, inactivity settings and countdown, restart counters), `audit/YYYY-MM.jsonl` (append-only; one line per sensitive action or state change with actor, request ID, outcome). Force-kill confirmations are **not** persisted: they live in memory for a short time.
- Every write is write-temp, `fsync`, `rename`, `fsync` of the directory, so a power cut leaves the old or the new file whole. Files carry a schema version and unknown newer versions are refused.
- **The supervisor's state is the authority for runtime facts** (desired state, last-known state, the run record, the countdown). The API's database holds users, permissions, configuration history and display data (ADR 0001 section 8). On connect the API reads the supervisor and reconciles its own records. If the files are lost, the supervisor rebuilds what it can from systemd (which units are active) and marks everything else **unknown**, never "running" and never "stopped" by guess.
- The launch definitions the holder needs are written by the supervisor into `/var/lib/gsm-supervisor/launch/<id>.json` (group `gsm-game` read-only; no secrets in them).

## 7. Local interface (D4)

- **Transport:** `node:http` on `/run/gsm/supervisor.sock` (short path; length checked at startup), mode `0660`, group `gsm-ipc`, which only the manager's service user joins. `/run/gsm` is created by `tmpfiles.d` as `d /run/gsm 2750 gsm-supervisor gsm-ipc`, so the setgid bit gives the socket that group. Stale sockets from a crash are detected by a refused connection and removed before `listen`.
- **Authentication.** Node cannot read the peer's identity (section 2), so the socket's mode and group restrict who can connect, and every request carries a bearer secret read from a systemd credential (`LoadCredential=`) by both units and compared in constant time. This is defence in depth, not per-user authentication. The API is the only client; the bot and browsers never reach the socket (they use the public API, ADR 0001).
- **Authorisation.** The supervisor authorises **operations**, not people: the client may call only the operations in the closed set below. Users, roles and permissions are decided by the API (#13). The API passes `actor` (user ID, role, request ID) with each sensitive request and the supervisor records it in the audit log. It is attribution, not proof.
- **Operations** (closed set): `registerDefinition`, `removeDefinition`, `start`, `gracefulStop`, `restart`, `requestForceKill`, `confirmForceKill`, `sendConsoleInput`, `getState`, `listStates`, `streamEvents`, `streamConsole`, `setInactivityPolicy`, `getInactivityState`, `health`. No operation takes a command string to execute.
- **Validation:** a TypeBox schema from `packages/contract` per operation, body size limit, request and header timeouts, a cap on concurrent streams, console input limited in length and rate. Server IDs match the ID pattern and must be registered. Unknown fields are rejected.
- **Versioning:** the contract carries a protocol version. The API sends it; the supervisor refuses a client whose major version it does not know and reports its own. Changes within a major version are additive (the supervisor is often older than the API, ADR 0001 section 5). The version is `major.minor` and the supervisor reports it in `health`. The API, through `packages/contract`, **sends only the fields and operations that the supervisor's reported minor version declares**, so strict rejection of unknown fields never breaks an additive change: a newer API talking to an older supervisor leaves out what it does not know, and an operation the supervisor lacks is shown as unavailable and not sent. A new field must have a safe default when omitted.
- **Audit:** register, start, stop, restart, force-kill request and confirmation, console input (the fact and the size, not the text), policy change, automatic shutdown, reconciliation changes and every refusal.
- **Secrets** never appear in logs, responses or audit lines (spec 18).

## 8. Lifecycle, stop and forced termination (D6)

**States:** `unknown`, `stopped`, `starting`, `running`, `stopping`, `failed`, `stale` (identity mismatch awaiting reconciliation).

- **Start.** Take the per-server lock; refuse if the unit is active (duplicate prevention; systemd also refuses a second instance of the same unit name). Validate and write the launch definition, start the unit, then wait for the **readiness signal** the adapter supplied (a log line or a port, a closed set of kinds in #16) up to the startup timeout. A started unit is `starting`, not `running`. Timeout means `failed`, with the cause, and the server is **not** killed; the operator decides.
- **Graceful stop.** The adapter supplies a stop strategy from a closed set: a console command (written to stdin) or a signal from a short allowed list, plus a timeout. The holder runs it. For a game whose strategy is `none` there is no graceful stop: the supervisor's `stop` operation is refused with that reason, the `ExecStop` helper does nothing, a host shutdown or plain `systemctl stop` sends only systemd's `SIGTERM` to the cgroup and never `SIGKILL`, and ending the server deliberately is the confirmed forced termination below. No owner setting changes this. At the timeout the state is `stopping` with a **stop-timed-out** flag, reported as an event and in the audit log. For an **inactivity-triggered** stop (spec 12) the server's **recovery policy** then applies. It is part of the inactivity settings (`setInactivityPolicy`, visible with the countdown, #62) and is either `report-only` (the default: nothing further happens) or `retry-graceful` (up to N more graceful attempts at a set interval, each preceded by a fresh player-count check that cancels it if a player is present). Forced termination is **not** a recovery-policy option: it stays the separate confirmed operation below. Hytale has no documented stop command or signal (hytale-assessment 3), so its adapter cannot declare a graceful stop until one is verified.
- **Restart** is a graceful stop followed by a start, each with its own checks.
- **Forced termination** is two calls: `requestForceKill` returns a short-lived, single-use confirmation bound to the server, the run (`runId`, section 5, which is the fallback identity if G2 fails) and the requesting actor, and checked against all of them when confirmed. `confirmForceKill` with that token and a reason performs it. It is allowed only for a server in `stopping` with the timeout flag, `failed`, `stale` after reconciliation, or `running` when the game's adapter declares **no verified graceful stop strategy** (for example a game whose stop method is not yet verified; the closed set in #16 needs a `none` value for it), so a server that cannot be stopped gracefully can still be ended deliberately, and only when the holder's attestation passes (rule 5); a server stale for `holder-unreachable` is never eligible. The audit log records both calls.
- **No silent kill.** `SendSIGKILL=no` and `TimeoutStopSec` as an outer bound only: systemd must never be the thing that kills a game. What state a unit ends in when that bound expires is **not documented**, so G3 tests it, including during a machine shutdown. At machine shutdown systemd's own shutdown kills what is left. That is a machine event, not a supervisor decision.

## 9. Crashes, reconciliation and reboots (D7, D10)

- **Detection.** The supervisor polls `systemctl show` for each active or desired-running server on a short interval and listens to the holder's event stream. The holder writes a **run record** (`runId`, exit code, signal, time) when the game exits, and creates a fresh record for each new run, so a record always names the run it describes. Together they say whether the stop was requested, an **expected restart** or a crash. An adapter may declare a closed list of exit codes that mean "restart me" (Hytale's update exit code `8`, #15). The holder **does not restart the game in place**: after recording the exit it exits itself, and the supervisor starts a new unit invocation with a new `runId`, so every identity check, record and pending confirmation applies to the new game unchanged. The supervisor starts the unit again for those, bounded at 3 in a row, and does not use the crash restart policy for them, so the default `never` cannot leave an updating server down. **Who applies the update:** never the supervisor and never the holder's own code. The holder and supervisor are the only things that restart the game, so every exit is seen, recorded and counted: the game process the holder starts must be the game itself, or a launcher that `exec`s it, and **never a script that loops and restarts the game on its own** (Hytale's `start.sh` does that on exit code `8`, which would hide each Java exit from the holder and from the 3-in-a-row limit). The adapter applies the update with a **registered pre-start step** that the holder runs before every start, including a start after an expected-restart exit or after reconciliation (for Hytale: replace the binaries and assets from `updater/staging/`, as `start.sh` would). A launch definition that declares an expected-restart code without a pre-start step, or whose executable is a restart loop, is rejected when it is validated. The pre-start step is a registered, validated action from the adapter, not a shell command. Its content for Hytale is decided in #48 and #49, on the Hytale assessment's finding 2, which this section settles on the supervisor side (direct launch).
- **Crash restart policy** per server: `never` (default), or `restart` with a limit (for example 3 in 10 minutes, with growing delays). Beyond the limit the server is `failed` and stays down. A crash loop never becomes an unbounded restart loop. The host has 11 GiB and no swap (host-assessment 5), so the default is off: an out-of-memory crash loop must not keep hitting the database and the bot.
- **Supervisor restart.** On start it loads every state file, asks systemd about each unit, and reconciles: active with matching identity means adopt and reconnect the console socket; active with a different `runId` (section 5) means a restart happened while it was away (update the record, flag it); `inactive` or `failed` but desired-running with the **same boot ID** and a run record whose exit code is one the adapter declares as an **expected restart** (for example Hytale's update exit code `8`, #15) means (only when the record's `runId` equals the failed unit's `runId`; otherwise it is a crash) the supervisor completes that restart by starting the unit (bounded: at most 3 in a row, then it is treated as a crash); the same state with any other exit means a crash (systemd reports `failed` when the holder died or a stop timed out, with a `Result` giving the cause; record it with the holder's run record and apply the crash policy); a **new boot ID** means a reboot (apply the start-on-boot policy). Anything it cannot explain becomes `unknown`.
- **Start-on-boot** per server: `always`, `never`, or `restore` (start only if the desired state was running at shutdown). The supervisor is enabled at boot; game units are not. A host reboot removes nothing the supervisor needs, because its state is on disk. A reboot or power loss may leave a world in a state the game recovers from itself, which is not guaranteed (host-assessment 7), so recovery points come from backups (Phase 5), not from this ADR.
- **The supervisor's own crash policy:** `process.exit` on any uncaught error, `Restart=always`, a short `RestartSec`. Because games are separate units, a supervisor crash changes nothing for them, and reconciliation repairs its view.

## 10. Console capture (part of D1)

- The holder owns the game's stdin and stdout and stderr (pipes, no pty: a pty needs a native addon, which ADR 0001 D12 avoids, and Minecraft and the other planned games take piped console input).
- It writes `{timestamp, line}` records to a rotated log under the server's log directory, with a size and file count within caps from the supervisor's configuration. Logs persist with no browser or API connected (spec 11).
- It serves a console socket at `/run/gsm-console/<id>.sock` (mode `0660`). The directory is created at install time by `tmpfiles.d` as `d /run/gsm-console 2750 gsm-game gsm-supervisor`: the **setgid bit** makes each new socket take group `gsm-supervisor`, so the supervisor can connect and other users cannot. Without the bit the socket would take the holder's own group (section 2, last row). A client first receives recent history from the log, then live lines. A slow client is dropped, not waited on.
- The supervisor connects to each holder and re-exposes the stream to the API (`streamConsole`), so the API never talks to a holder and there is one place for limits, audit and isolation. The API applies the console permission checks (spec 11).
- If the console later needs a real terminal, this is revisited (ADR 0001 revisit list).

## 11. Testing the spec's failure modes (spec 5 and 21)

CI runs on Linux without systemd, so the matrix has two layers: **real processes** in CI (holder, fake game, fake `systemctl` that the supervisor's `SystemctlClient` interface lets tests replace) and a **host demonstration** on the real host (#26). The holder is tested with real child processes and real signals.

| Spec event | CI test | Host demonstration |
|---|---|---|
| Bot restarts or crashes | Not applicable to the supervisor; the interface has no bot path. A test asserts the socket rejects non-group users | Restart `bcuk-bot`; servers stay up |
| Manager API restarts | Kill and restart a client mid-stream; the game saw no EOF; history intact (the prototype's check) | `systemctl restart` of the manager unit |
| Supervisor restarts | Kill the supervisor with live holders; restart; every server is rediscovered with matching identity; countdown state restored | `systemctl restart gsm-supervisor`; `runId` unchanged |
| Game crashes | Fake game exits non-zero and by signal; record shows crash vs requested stop; crash policy limits; a unit left `failed` while the supervisor was down is treated as a crash | Kill a real server's JVM from outside |
| Machine reboots | New boot ID in a fixture state; start-on-boot policy applied per server | Reboot; policies followed |
| Manager reconnects | Reconcile a changed state (stale record, unknown unit) | Stop the API, change a server, restart the API |
| PID reuse | State with a recycled PID, different executable, different start ticks, different boot ID, mismatched holder attestation: the supervisor refuses every time | |
| Duplicate launch | Two concurrent `start` requests; one wins | `systemctl start` twice |
| Forced termination safeguards | Without a token, expired token, wrong run, wrong actor, wrong state: refused and audited | |
| Host shutdown | Fake holder, two cases: (a) a stop strategy: the `ExecStop` helper runs it and waits before the unit's signals; (b) strategy `none`: the helper exits at once and the only signal is `SIGTERM` | `systemctl stop` and a reboot with a running test server: the game saves and exits before it is signalled (G8) |
| Expected restart exit | Fake game exits with a declared restart code, with the supervisor up and while it is down; restarted, bounded at 3, crash policy `never` untouched | |
| Holder death | `SIGKILL` the holder; the unit fails and is recorded as a crash with the cause | |
| Console socket group | As root with a test user: a socket created by the holder's user in a setgid directory is connectable by the supervisor's user | Same, on the real host after install |
| Interface abuse | Oversized body, bad ID, unknown operation, no or wrong secret, path-length check | |

## 12. Host checks before the design is relied on

The systemd and polkit behaviour is documentation only and parts of it are undocumented. Each check below is a small throwaway test on the real host (a probe script for the owner to run as with #10, creating and removing a test unit and user). A failed check has a fallback, so a failure changes the design only at the named point.

| Check | What must hold | Fallback if it fails |
|---|---|---|
| G1 | A polkit rule lets `gsm-supervisor` start, stop and kill units named `gsm-server@*.service` and nothing else | A root-owned wrapper (`gsm-ctl`) that validates the ID and runs fixed `systemctl` verbs, invoked through a `sudoers` rule for exactly that one command, not for `systemctl` |
| G2 | `InvocationID` differs for each start of the same unit and is readable with `systemctl show` as a non-root user | Use the fallback `runId` of section 5 (`ExecMainStartTimestampMonotonic` with the holder's PID and start ticks); records and force-kill confirmations use `runId` everywhere, so no code depends on `InvocationID` alone |
| G3 | With `SendSIGKILL=no`, an expired `TimeoutStopSec` leaves a known state with the processes alive, and a machine shutdown still completes | Set `TimeoutStopSec=infinity` (documented as disabling the timeout logic) so systemd never reaches a kill step, and rely on the supervisor's own stop timeout and flag (section 8). If a machine shutdown then hangs, or neither setting keeps the processes alive, **the design is revised, with the owner, before #24 (lifecycle) is built**: the no-silent-force-kill rule is not traded away |
| G4 | With `Delegate=yes` and a non-root `User=`, the holder can create a sub-cgroup, set `memory.max` and `pids.max`, and move the game into it; and the slice ceiling (`Slice=gsm-games.slice`, `MemoryMax=`) holds when the game raises its own sub-cgroup limit | If only the per-server part fails, drop it and keep the slice ceiling. If the **slice ceiling itself** does not hold, per-server limits cannot replace it: the design is revised with the owner before #24 (for example one unit per limit class, each with its own ceiling) |
| G5 | `systemctl restart gsm-supervisor` leaves the `gsm-server@` units and their holders running, and the new supervisor reconnects | None needed: this is the property the design rests on |
| G6 | Whether `RuntimeDirectory=`, `BindPaths=` and `TemporaryFileSystem=` accept `%i` (only if per-server sibling hiding is wanted) | Skip sibling hiding; section 4 already assumes it is absent |
| G8 | At host shutdown and on a plain `systemctl stop`, `ExecStop` runs the holder's stop strategy to completion before systemd signals the cgroup, and for a game whose strategy is `none` the helper does nothing, so the only stop signal at host shutdown or `systemctl stop` is systemd's own `SIGTERM` to the cgroup (never `SIGKILL`, `SendSIGKILL=no`) | If `ExecStop` is not run first, set `KillMode=mixed` so the first `SIGTERM` reaches only the holder, which runs the stop strategy itself and exits when the game has; if neither holds, shutdown cannot be graceful: redesign with the owner before #24 |
| G7 | **Stop point:** as `gsm-supervisor`, `/proc/<pid>/stat` (start ticks) and `/proc/<pid>/status` (owner) must be readable for a `gsm-game` process; no other source supplies them. Also, which of `/proc/<pid>/{stat,cgroup,status,cmdline}` can be read for a `gsm-game` process on the host (its `/proc` mount options, such as `hidepid`, were not recorded), and the holder's executable attestation matches the record | If `cmdline` or `cgroup` are hidden, take them from `systemctl show` (`MainPID`, `ControlGroup`) and rely on the holder's attestation for the rest, including the command line (the holder reports its child's arguments). **If `stat` or `status` is hidden there is no fallback:** no signal could ever pass rule 5, so this is a stop point, and Phase 1 (#22) does not proceed until the host's `/proc` access is changed or the design is revised with the owner |

## 13. Owner acceptance

On 2026-12-08 the repo owner accepted all four of these choices as written, with no changes. They were the choices most open to preference or risk:

1. **D1:** a systemd unit per game server with a holder, instead of one supervisor daemon that spawns the games. Chosen because the game runs as a different user from the supervisor and gets a cgroup, at the cost of a holder per server and a polkit rule (or wrapper) to install.
2. **Isolation between game servers** is by manager-enforced paths, not by the operating system (section 4). Per-server users or generated unit overrides would be stronger and cost more.
3. **Crash restart off by default** (section 9), set per server.
4. **Host checks:** accept the ADR now, with section 12 as conditions of Phase 1, instead of running a host probe first. If a check fails, its fallback applies and this ADR gets a dated note.

## 14. Consequences

**Good.** Servers outlive the supervisor, the API and the bot with no `KillMode` tricks. The supervisor runs without root or sudo. Identity rests on systemd's unit and cgroup, not on a saved PID. There is one place for console limits, audit and isolation. A failed host check has a defined fallback.

**Costs.** A holder per server whose crash stops that server. A one-time root step at install (units, `tmpfiles.d`, users, a polkit rule or wrapper). The supervisor depends on `systemctl` output, behind an interface tests can replace. All game servers share one Unix user.

**Alternatives considered and not chosen.** One daemon spawning games: they would run as the supervisor's user or it would need root, and survival would rely on `KillMode=process`. `tmux`: weakest identity and no limits (host-assessment 9). Transient units made with `systemd-run`: the polkit action cannot restrict what the unit runs, so the supervisor would be equivalent to root. Loopback TCP for the local interface: reachable by every local user and adds a port. A database for supervisor state: it must start with nothing else running.

**Revisit when:** any host check in section 12 fails; the console needs a real terminal; a game cannot be stopped gracefully by any closed-set strategy; per-server isolation is required.

## 15. Hand-offs to other issues

| To | What it must settle or build from this ADR |
|---|---|
| #16 adapter contract | The launch definition (executable, arguments, working directory, environment allowlist, limits), the **readiness signal** and **stop strategy** kinds (including `none`), the declared **expected-restart exit codes**, and the **probe kinds** with freshness limits, all from closed sets in `packages/contract` |
| #17 scaffold | The `SystemctlClient` interface, the holder entry point, the boundary check that `apps/supervisor` imports only `packages/contract` |
| #19, #22 | The ID pattern; the registry of definitions and the supervisor's registration operation |
| #22 | The socket, secret handling, validation and the operation set |
| #23, #24, #25 | Identity records, lifecycle, crash and reboot handling as in sections 5, 8 and 9 |
| #26 | The unit files, the install steps, the host checks in section 12 and the survival demonstration |
| #33 | Console endpoints on the API that read the supervisor's `streamConsole` |
| #61, #62 | The inactivity engine in the supervisor and its settings |
| #69 | Release delivery for the supervisor and the units' install step; Caddy never routes to the supervisor |
