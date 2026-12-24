# Conventions

Build, lint, test and code conventions, from [ADR 0001](adr/0001-stack-and-repository-layout.md) (sections 4, 5, 11 and 12). Issue, PR and review rules are in [`CLAUDE.md`](../CLAUDE.md).

## Toolchain

- **Node 24** (`engines.node >=24.22.3`), ESM, **TypeScript 6.0.x** as the only compiler. `.npmrc` sets `engine-strict`.
- Source imports use **`.ts` specifiers**. Development and tests run TypeScript directly (Node's type stripping); production runs compiled JavaScript from `dist/`, emitted by `tsc -b`. No enums, runtime namespaces, parameter properties or `tsconfig` `paths` (`erasableSyntaxOnly`).
- Workspace packages expose a `gsm-source` export condition that points at `src/*.ts`. `npm run dev` in an app, the Vitest config and the root type-check turn it on; a compiled build and a release artifact use the default `dist/` export. Run `npm run build` once before packaging.

## Layout

```text
apps/supervisor   own process and unit; imports only packages/contract
apps/api          manager API (the HTTP server arrives in #27)
packages/contract schemas and types shared by every app
  src/index.ts     browser-safe exports (protocol version; the schemas of ADR 0005 land here)
  src/protocol     the supervisor protocol: 17 operation schemas, error model, version helpers (#120), request validation helpers (#121)
  src/runtime      Node-only helpers: typed config, credentials, logger
  src/testing      the mock adapter and conformance suite (#20)
```

`apps/web` (Phase 2) and `packages/adapters` (#20, Phase 3) are added by their own parts. `npm run boundaries` enforces ADR 0001 section 5 by reading imports from the syntax tree and checking each package's declared dependencies: the supervisor may import only Node built-ins (not `node:sqlite`) and the contract, and declares no other dependency; the contract, which the supervisor loads, may not import `node:sqlite` either and declares only `typebox` and `pino`; no app imports another. Adding a dependency there means editing the lists in `scripts/boundaries/rules.mjs`, with the reason in the pull request.

## Configuration and secrets

- Settings are typed `ConfigSpec` objects loaded with `loadConfig` from the environment (the unit's `EnvironmentFile=`). Missing, malformed or out-of-range values fail at startup, all at once, naming the variable and **never its value**. A service that cannot configure itself exits with code **78** (`EX_CONFIG`).
- Secrets are **never** environment variables or files in a checkout: they are systemd credentials (`LoadCredential=`) read with `readCredential` into a `Secret`, which prints as `[redacted]` and is shown only by an explicit `reveal()`.
- Permitted directories (installs, backups, logs) are configuration. Defaults follow the host assessment's suggested layout (`/srv/gsm/...`, `/var/lib/gsm-*`); the deployment parts (#26, #69) may change them.

## Supervisor local interface (#121)

The supervisor serves `POST /v1/<operation>` (JSON) from `apps/supervisor/src/ipc` on the Unix socket `GSM_SOCKET_PATH` (default `/run/gsm/supervisor.sock`), and **opens no TCP listener**.

- **Socket.** The path length is checked at configuration. At start a socket nobody listens on (connection refused) is removed, a live socket or a non-socket file stops the start (exit 69). The socket is bound under a `0177` umask, then set to mode `0660` and the group from `GSM_SOCKET_GROUP` (a name from `/etc/group` or a numeric ID; default `gsm-ipc`).
- **Authentication.** Every request carries `Authorization: Bearer <secret>`, the `supervisor-secret` systemd credential, compared in constant time. Both services refuse at startup a secret the header cannot carry: anything but visible ASCII, or longer than 4096 characters (half the 8 KiB header limit). Node cannot read the peer's user, so this is **defence in depth with the socket's mode and group**, not per-user authentication. The check runs first (also for `CONNECT` and `Expect` requests, which are answered only after it), so an unauthenticated peer learns nothing else.
- **Protocol.** `x-gsm-protocol: major.minor` is required; an unknown major is refused with `unsupported-version` and the supported version. `health` reports the supervisor's own version, uptime, server count and the state directory and audit spool status (`degraded` when either cannot be written).
- **Limits** (`ipc/limits.ts`): body 64 KiB, headers 8 KiB, header timeout 5 s, request timeout 15 s, 64 connections, 16 concurrent streams, console input 20 lines per server per 10 s (plus the schema's length limit). Requests Node cannot parse, or that time out, are answered and audited too, once each: a request cut short by the parser is audited with the operation it named, while a malformed request pipelined behind a complete one takes nothing from it and the earlier request keeps its own line. A refusal of such a later request (a parser error or a `CONNECT`) is written only after the earlier request's response, so answers keep the order of the requests. A connection the peer reset is only closed, not audited.
- **Operations.** `health`, `registerDefinition`, `removeDefinition` and `inactivity.hold` are implemented; every other valid request gets `not-implemented` until later parts register handlers.
- **Audit.** Each refusal writes one `supervisor.request_refused` line to `<state dir>/audit/` with the error code, the HTTP status and, when the path named one, the operation. Never a header, body text or a secret. For an authenticated request whose body validated it also keeps the server ID and request ID, which the schema limits to a short set of characters and which exist for attribution (ADR 0002). A failed audit write is logged and the client still gets its answer.

## Launch policy (#137)

`@gsm/contract/launch` validates a registration (`validateRegistration`) for the supervisor now and the holder later (#24). What it allows comes from one root-owned JSON file, `GSM_POLICY_PATH` (default `/etc/gsm/policy.json`), never from the data being checked. The supervisor refuses to start (exit 78) unless the file exists, is a regular file (not a symbolic link) owned by root, is not group or other writable, is at most 64 KiB and matches the schema. Only the file itself is checked, so it must sit in directories that only root can write to, as `/etc/gsm` does.

```json
{
  "runtimes": { "java": "/usr/lib/jvm/java-25-openjdk-amd64/bin/java" },
  "environment": [],
  "caps": { "memoryMb": 8192, "tasks": 1024, "cpuWeight": 1000, "stopTimeoutMs": 600000, "startupTimeoutMs": 900000, "logFileBytes": 10485760, "logFiles": 5, "probeRequestTimeoutMs": 30000, "probeMaxAgeMs": 600000, "probeCacheAllowanceMs": 600000, "holdMs": 600000 },
  "tools": { "directory": "/var/lib/gsm-tools", "ownerUid": 990 }
}
```

Every part is optional. With no `runtimes` nothing can be registered, `environment` (the names a definition may set) is empty by default, and each cap defaults to the value shown. The `Ms` caps go up to 2147483647 (the longest Node timer), and `probeCacheAllowanceMs` may be 0 to forbid any allowance. A probe must name a loopback TCP management or query port, as the adapter contract requires.

`definitionHash` is the SHA-256 of the whole registration as canonical JSON: object key order does not matter, array order does. `spawnSpec` validates a registration and returns the absolute runtime path, the argument array, the game's whole environment (nothing is inherited, but Node itself copies `NODE_V8_COVERAGE` into a child when the spawning process has it, so the holder must remove it first) and the working directory relative to the install root, for `spawn` with `shell: false`.

## Definition store (#139)

`apps/supervisor/src/store/` keeps each registered definition in two files under the state directory (ADR 0002 section 6): `servers/<id>.json` (the supervisor's record: definition, console filter, directory roots, hash, schema version, lifecycle state and the identity of each directory; mode `0600`) and `launch/<id>.json` (the same without the lifecycle state and identity, for the holder; mode `0640`). Each write is a synced temporary file renamed over the target, then a directory sync. A save writes the launch file first and the state file last, which commits it; a removal deletes the state file first. A corrupt state file, or either file with a newer schema version, is refused and never overwritten. Temporary files left by an interrupted write are cleared at the next write or removal. `loadForStart` returns a registration only when both files carry the same definition and hash and the current policy still allows it. Calls for one server must not overlap; the caller holds the lock.

The store creates missing `servers/` and `launch/` directories, but it cannot give `launch/` the game group: the installation does that (`launch/` owned `gsm-supervisor:gsm-game`, mode `2750`, inside a state directory that group can pass through).

## Process identity and state (#23)

A registration request carries `registrationId`, the manager's identity for this registration of the server ID (#97). It is kept in `servers/<id>.json` with the desired state, the lifecycle state and, while a process may be alive, the run record: unit, run ID, boot ID, the holder's and the game's PID, start ticks and executable, working directory, definition hash, start time and the supervisor's user. A registration under another `registrationId` takes nothing over (not the hold, the secrets or the run). The old secrets are kept until the new one is saved, so a failed save leaves the old registration whole; the exception is a name the new one uses without sending a value, which is removed first, so a process stopped in between loses it (send it again) instead of handing it on. A replacement, like any change, is accepted only for a `stopped` or `failed` server; `removeDefinition` with another one is `conflict`. `setProcessState` writes nothing for a registration that is no longer the stored one.

`verifyRun` (`apps/supervisor/src/identity/verify.ts`) is the check before any signal (ADR 0002 section 5). It takes the unit's status and the holder's attestation through `IdentitySources` and reads `/proc` itself (`proc.ts`). Anything missing or different is a mismatch, and the server is then `stale`. Nothing calls it yet: #24 supplies the unit and holder sources and calls it under the server's lock.

## Holder contract (#171)

`@gsm/contract/launch` holds what the supervisor and `gsm-holder` share. The unit passes the holder only the server ID, so before each start the supervisor writes `start/<id>.json` (a new `startId`, the definition hash, the path, device and inode of the three directories it verified, `applyUpdate`), readable by the game user's group like `launch/`. The holder reads it with `parseStartRequest` and keeps one record per `startId` (`parseHolderRecord`): boot ID, run ID, its own process identity, the game's process identity and command line, the pre-start outcome, `readyAt`, `stopAccepted` and the exit. It watches for the readiness signal and records `readyAt`; the supervisor enforces the startup timeout (`readiness.timeoutMs`, capped by `startupTimeoutMs`, default 15 minutes) and never kills for it. The socket protocol is `HOLDER_OPERATIONS` (`attest`, `stop`, `shutdown`) and a stream of `HolderLineSchema` lines. A holder can be older than the supervisor, so every request carries `protocol` and the holder refuses another major before acting; `attest` reports the holder's. Log size and file count are the policy caps `logFileBytes` (10 MiB) and `logFiles` (5). Nothing reads or writes these yet (#172 to #181).

## Registration (#140)

`apps/supervisor/src/registration/` serves `registerDefinition` and `removeDefinition`, one at a time per server. An invalid definition is `refused`; changing or removing a server outside `stopped` and `failed` is `conflict`, as is a stored record that is corrupt or newer (logged for the operator); removing an unregistered server is `unknown-server`. An identical re-register succeeds in any state and rewrites both files. Each successful call writes one `server.register` or `server.remove` audit line with the definition hash and no definition content; if that write fails the call still succeeds and `health` shows the spool as `unavailable`. The line also carries the actor's role when it is a plain name that does not look like a credential. A registration or removal that fails after it has already taken effect writes its line with outcome `failure`. A failed call may already have changed the files. A repeat is a new call on whatever the ID holds by then, not a resumption of the failed one: the caller repeats it only if nothing else has changed that server since, and otherwise decides again from the current definition. A repeated removal that finds nothing answers `unknown-server`, meaning the server is gone.

## Secrets (#151)

A registration may carry `secrets`, keyed by the name its probe's `secretId` uses; one the probe does not name is `refused`. The supervisor keeps them in `<state dir>/secrets/<id>` (mode `0600`, directory `0700`, written like the other files), outside the definition hash, the state and launch files, every response, log and audit line. Registering without `secrets` keeps the stored one, registering a probe that no longer names it removes it, and so does removing the server, or repeating a removal that was interrupted. Another value is a change of the registration, so only a `stopped` or `failed` server takes it. The secrets are written once nothing about the stored files refuses the save, and before the definition is committed, so a saved definition does not lack them. Until it is committed the file keeps the old secrets beside the new, so a process stopped in between leaves the old definition its own. That holds for another name only: a new value under the same name replaces the old one, so after such a stop the new value is kept, and the caller, having had no answer, sends the value it wants again. An audit line for a change of secrets is written once the file is in place, which can be before the directory sync that makes it durable. If the definition is then not committed, the previous secrets are put back; if that fails too, it is logged and the caller sends the secret again. Only a secret the saved definition names is kept: any other, left by a change that could not finish or by an earlier registration of the ID, is removed before a new definition is committed, so it is never taken up later. Each change writes `server.secret_set` or `server.secret_removed` with the size in bytes only. A file that cannot be used counts as holding none, so sending the secrets again to a `stopped` or `failed` server repairs it.

## Inactivity hold (#152)

`inactivity.hold` keeps a `holdUntil` time in `servers/<id>.json`, so it survives a restart. One call holds for `ttlMs`, cut to the policy's `holdMs` (default 10 minutes, the most the contract allows); a longer operation renews it. A call only ever moves the end later, so a short hold for a save never cuts off a longer one for a backup. A call names the `registrationId` it is for, and another one is `conflict`, so a late renewal fails instead of holding a replacement. Changing the definition under the same `registrationId` keeps the hold; removing the server, or registering it under another `registrationId`, drops it, so the manager must finish its held work before doing either. Nothing else clears it: it ends by expiry. Read it with `activeHold` (`apps/supervisor/src/inactivity/hold.ts`), which never answers further ahead than the contract's 10 minutes (`MAX_HOLD_MS`); a lower `holdMs` limits new calls only, so it does not shorten a hold already granted. It reads wall-clock time: after a clock moved back, a server stays held until the clock catches up or the next call stores a nearer time (it errs towards keeping the server running), and a clock moved forward ends a hold early. The countdown of #61 must bound both with its own monotonic clock. A call that stores its hold, or fails after the record is replaced, writes `server.hold_set` with the reason, the `ttlMs` it asked for after the cap (not how long the server stays held) and the outcome. A refused call, such as one for an unknown server, writes no such line, and as with other audit lines a failed append is logged and shown by `health` but not repeated. Nothing reads the hold yet: `getInactivityState` arrives with #61.

## Job contract (#153)

A server's jobs are part of its registration (`jobs`, ADR 0005 section 7), so a job exists only for a registered server and changing one is a change of the definition. `runJob` names a job and may pick from its `options`; the tool, arguments, working directory, environment, limits, timeout and console commands all come from the registered definition. A job's console is its own: `sendJobInput` and `streamJob` name the `jobId` and serve only the user who started it, and its output never reaches `streamConsole`. `getJob` answers how it ended. A registration with jobs is `refused` unless each job passes the policy (environment names, caps, at most 256 arguments with every option picked) and its tool passes the registry check. `runJob` checks the server, job, options and tool again, writes `server.job_requested` (job and tool, outcome `failure`) and answers `not-implemented`; running jobs is #155.

The tool registry is the directory `tools.directory` of the policy file, owned by the user `tools.ownerUid` (the manager) and written only by it: `<toolId>` is the tool and `<toolId>.json` holds `{"sha256": "<hex>"}`. The directory and both files must be owned by that user and not group or other writable, and neither file may be a link. Without `tools` in the policy no tool is registered, and a definition with jobs is neither accepted nor loaded. The directories above it must not be writable by the game user; the installation (#26) sets that up.

## Directory identity (#123)

A registration carries the canonical `install` and `data` roots (`directories`); the working directory is the definition's `workingDirectory` under the install root. The supervisor keeps its own record, because it never reads the API database. At registration each of the three must be a canonical directory (no symbolic link anywhere on the way), and the install and data roots must lie below `GSM_INSTALL_DIR` (anything else is `refused`). Its path, device and inode go into `servers/<id>.json`. An install or data directory that is, contains or lies inside one of another registration, by its recorded path, by where that path leads now or because it is (or is inside) the directory registered there under a new name, is `conflict`, as is any registration while another server's record cannot be read, or while another server's install or data directory is no longer at its recorded path (it could have been moved inside the one asked for). Restore that directory, or register or remove that server, first. A registration asking for exactly the directories it already holds claims nothing new, so none of this refuses it (it can still repair a lost launch file). With several moved at once, re-registering one at a time is refused by the others, so restore them or remove those registrations and register them again. An unreadable record cannot be repaired or removed over IPC (registering or removing that server is `conflict` too), and there is no recovery procedure yet. The supervisor needs search permission on the install roots and server directories to do this; the installation grants it (#26) without putting the supervisor in the game group. Claims are serialised across servers. The same paths naming other directories count as a changed definition, so only a `stopped` or `failed` server takes them.

`verifyDirectoryIdentity` (`apps/supervisor/src/directories/verify.ts`) is the use-time check. Nothing calls it yet: the launch (#24) must run it immediately before use. It repeats the registration check and returns the three recorded paths and nothing else. A directory that changed, became a link or is now claimed by another registration, or any use while another server's record cannot be read or its install or data directory is no longer at its recorded path, throws `DirectoryError` and attempts to write a `server.directory_refused` audit line with the cause and no path. It narrows but cannot close the window up to the use: #24 also has the holder open the directories with `O_DIRECTORY | O_NOFOLLOW` and work through those handles, which is not implemented yet.

## Supervisor client (#125)

`apps/api/src/supervisor/client.ts` is the only way the API talks to the supervisor. Beside it, `request.ts` sends one request and reads its answer, `session.ts` keeps what is known about the supervisor, and `transport.ts` speaks HTTP over the socket. It never rejects: a call answers with the response or a typed problem, and `unavailable` (an operation the supervisor's version lacks, or one it answers `not-implemented`) is not a fault. It reads `health` before the first operation and again after any sign the supervisor may have changed, sends only what that version declares, ignores response fields it does not know (a newer minor may add them), sends again only the reads that change nothing, and logs connection changes and nothing from a request. Of two `health` answers the one asked for later counts. Another request sent before the latest successful `health` answered changes only which operations the same supervisor is known to lack. A request that cannot be written is answered `invalid-request` and not sent. Whether an operation is lacking, and whether the majors match, goes by the answer to the request sent last. A late failure to an earlier request still drops the cached version, at the cost of one more probe, after which an operation shown as lacking may be offered until it answers again. A call whose own `health` probe was overtaken by one showing another major sends nothing; a failed probe does not lift that, only a compatible answer does. After `unreachable`, `timeout` or `invalid-response`, a change may or may not have been applied, so the caller decides again from the current records. Tests that run the client against the supervisor's own interface are in the root `tests/` folder, as neither app imports the other.

## Logging and errors

- `createLogger(service, level)`: pino JSON lines on stdout for journald, with secret keys redacted. No `console` (lint rule).
- Throw typed errors with a stable machine-readable code where a caller reacts to them; never put a secret in a message.

## Code style (enforced by `npm run lint`)

Strict type-checked `typescript-eslint`, `no-floating-promises`, `no-misused-promises`, no `any`, exhaustive `switch`, complexity 12, cognitive complexity 15, at most 5 parameters, nesting depth 3, 80 lines per function, and **JSDoc on every function** (parameters and return value described), as in BCUK-Bot-4.

## Checks and CI

`npm run check` runs everything CI does: `typecheck`, `lint`, `boundaries`, `circular` (madge), `knip` (unused code) and `test`. CI (`.github/workflows/ci.yml`) is Ubuntu only, runs build first, adds coverage, and starts each compiled release artifact to prove it runs standalone. Qlty and CodeRabbit review pull requests (see `CLAUDE.md`).

**Coverage floor:** at least 80% for a PR's new and changed lines and for the project overall (decided 2026-12-19). It is a minimum, not a goal of 100%; test behaviour that matters rather than lines for their own sake. Exemptions are named in the PR description. Qlty reports the figures.

**Security review in a cloud session (decided 2026-12-21):** the `/security-review` skill diffs against `origin/HEAD`, which a fresh cloud clone may not have, and it then fails with `fatal: ambiguous argument 'origin/HEAD...'`. Run `git remote set-head origin main` first (local only, nothing is pushed). The skill is not built to catch audit-correctness or other stateful-bookkeeping bugs, so it does not replace walking the request and file states the code handles.

## Release artifacts

`npm run release:supervisor` and `npm run release:api` (after `npm ci` and `npm run build`) stage `release/<app>/`: the app's `dist/`, the compiled contract package and that app's production dependencies, copied from the locked install (`npm ls` over `node_modules`), so the artifact carries exactly the versions `package-lock.json` pins, resolves nothing afresh and runs no install script. Nothing is built on the host (ADR 0001 D3). CI starts a copy of each artifact outside the checkout. How an artifact reaches the host is #26 and #69.

## Dependencies

A committed lockfile and `npm ci`. Dependabot checks npm **daily** and GitHub Actions weekly (`.github/dependabot.yml`); development and production updates are grouped separately. TypeScript stays on 6.0.x until `typescript-eslint` supports 7. A new runtime dependency in `apps/supervisor` needs a reason in its pull request.
