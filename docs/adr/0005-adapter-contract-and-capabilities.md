# ADR 0005: Adapter contract, capability model and player-count reliability

- **Status:** **Proposed** (2026-12-15). The repo owner made the four choices in section 12 on 2026-12-15, each as recommended. The ADR itself is not yet accepted.
- **Date:** 2026-12-15
- **Issue:** [#16](https://github.com/Battle-Cattle/BCUK-Game-Server-Manager/issues/16) (part 8 of 8 of #1)
- **Checked against:** `main` @ `99592fe`.
- **Inputs:** [`docs/spec.md`](../spec.md) sections 3, 6, 8, 10 to 12 and 18; [ADR 0001](0001-stack-and-repository-layout.md) (package layout, the closed sets, inactivity while the API is down); [ADR 0002](0002-process-supervisor.md) (launch definition, stop strategy, state, console); [ADR 0003](0003-authentication-and-permissions.md) (the five permissions); [ADR 0004](0004-minecraft-initial-scope.md) (what Minecraft Java needs); [`hytale-assessment.md`](../phase-0/hytale-assessment.md) section 13 (what Hytale needs); [`minecraft-assessment.md`](../phase-0/minecraft-assessment.md).
- **Decides:** the shape of an adapter and what runs where, how capabilities are declared and reported, the data an adapter hands the supervisor, the player-count result and its validity rules, the install workflow, configuration schemas and secrets, backup preparation results, the mock adapter and the conformance tests, and contract versioning.
- **Does not decide:** which Hytale values go in the contract (the Hytale scope ADR, #88), the supervisor's protocol details (#22), the API's route shapes (#27 to #37), or the backup engine (#56). Hand-offs are in section 11.
- **Reads with:** the spec's interface in section 8 is illustrative only. This ADR replaces it with what the two games need.

## 1. Context

Two games are known, and each needed something the spec's sketch does not have:

- The supervisor cannot load adapters (ADR 0001): it has no adapter code and no database. Everything it needs to run a game, stop it and count its players must therefore arrive as **validated data from closed sets**, not as calls into an adapter.
- Minecraft Java needs a player count whose age is measured from the time the request was sent, a live-backup sequence whose consistency is graded, secrets in a game's own config file, and a download with an integrity check (ADR 0004).
- Hytale needs a stop strategy `none`, an expected-restart exit code, a pre-start action for staged updates, a protocol per port, an interactive device login, and may need to run a downloader tool (assessment section 13).
- Bedrock and other games must not inherit anything Java-shaped (ADR 0004 section 8; `CLAUDE.md`).

The contract therefore has two halves: **data** the supervisor consumes, and **methods** the API calls. Section 3 shows the split.

## 2. Decisions at a glance

| # | Decision | Chosen | Not chosen |
|---|---|---|---|
| C1 | Shape | One `GameAdapter` per game and edition (`minecraft-java`, later `minecraft-bedrock`, `hytale`), loaded **only by the API**. A static **descriptor** plus methods that receive a narrow **context**. No inheritance between games | One class hierarchy with Minecraft as the base; adapters in the supervisor |
| C2 | Capabilities | A **closed core list**. Each is `supported`, `unavailable` (with a reason, per server) or `unsupported`, always reported explicitly. Game-specific extras are **extension descriptors** rendered generically | A free-text feature list; per-game UI code in the core |
| C3 | What the supervisor gets | **Data from closed sets** in `packages/contract`: launch definition, ports with protocol, readiness signal, stop strategy, expected-restart exit codes, pre-start action, probe definition. A new kind needs a supervisor release | Calling adapter code; free-form commands |
| C4 | Player count | A **discriminated result**: `ok` with a count, a source, a request time and a maximum age, or `unavailable` with a reason. There is no number on the unavailable branch. Only a **supervisor probe** produces inactivity-grade counts | A nullable number; a default of zero |
| C5 | Inactivity gate | Inactivity shutdown is available only when the count is inactivity-grade and the stop strategy is not `none`. Otherwise it is off, with an explanation | Enabling it by inference |
| C6 | Install and update | **Workflows** of declared steps, some interactive (an audited actor with a named permission). Downloads go through a host-allowlisted client. A step that needs a process is a **registered job** run by the supervisor | Adapters spawning processes or running shell commands |
| C7 | Configuration | **Versioned TypeBox schemas** with annotations (`secret`, `managed`, `editableWhen`), migrations as pure functions, game metadata in one namespaced block | One config model for all games |
| C8 | Backup preparation | The adapter returns **what to copy, what to exclude and a consistency level** (`consistent`, `world-consistent`, `unverified`), plus a **recorded release step** that always runs | The adapter copying files |
| C9 | Testing | A **mock adapter** with a scripted fake game, and a **conformance suite** that every adapter must pass | Testing the core only with real games |

## 3. C1 and C3: the shape, and what runs where

```text
apps/api         loads packages/adapters/<game>; calls adapter methods; owns the database;
                 registers each server's data with the supervisor; reads counts back from it
apps/supervisor  no adapter code. Runs the data it was given: start, stop, readiness,
                 expected restarts, pre-start action, probe, inactivity countdown
packages/contract  schemas and types for everything that crosses the line
```

**Descriptor** (static, no I/O): `adapterId`, `name`, `contractVersion`, the allowed `edition` and `distribution` values, the configuration schema versions (section 8), the capability list (section 4), the **hosts** the adapter may download from (exact names, section 7), the registered commands (section 6) and the extension descriptors.

**Context.** Every method gets a context object instead of ambient access. It offers: a file API scoped to the server's install root (the safe-path rules of #34: canonical paths, no symlink escape, `O_NOFOLLOW`), a download client that refuses any host not in the descriptor, the audit log, a clock, and read access to the supervisor's state for that server. It offers **no way to spawn a process, open an arbitrary socket or file, or run a shell.** This is the contract's enforcement of "no arbitrary shell execution": an adapter cannot do what its context does not provide, and the conformance suite (section 10) checks that an adapter imports nothing outside the contract and an allowlist of modules.

**Methods** (API only). The permission is from ADR 0003; the adapter does not check it, the route does, but the contract records it so routes and the capability list agree.

| Method | Purpose | Permission |
|---|---|---|
| `describe()` | The descriptor | none |
| `validateConfig(config)` | Validate and migrate a game config block | `configure` |
| `detect(path)` | Recognise an existing installation without changing it | global `administer` |
| `install(server, options)`, `update(server)` | Return a **workflow** (section 7) | `administer` for install, `operate` for update (the workflow may require more) |
| `buildLaunch(server)` | Pure: from the server record and its config, produce the launch data of section 5 | internal |
| `getStatusDetail(server)` | Game-specific detail for display (version, readiness hints). Lifecycle state is the supervisor's, never the adapter's | `view` |
| `getPlayerList(server)` | Names where the game exposes them. **May be partial** (`complete: false`) and never feeds inactivity | `view` |
| `getInformationalCount(server)` | A count from a source that cannot be inactivity-grade (the Minecraft status ping) | `view` |
| `commands` (registry) | Registered, validated console commands (section 6) | per command |
| `prepareBackup(server, mode)` | Section 9 | `operate` |
| `capabilities(server)` | Per-server capability states (section 4) | `view` |

Lifecycle (`start`, `stop`, `restart`, forced termination) is **not an adapter method**. It belongs to the supervisor (spec 8, ADR 0002). The adapter only supplies the data the supervisor runs.

## 4. C2: the capability model

A **core list** of capability ids lives in `packages/contract`. A new id is a contract change. The first release has:

`console.read`, `console.send`, `lifecycle.gracefulStop`, `install`, `import`, `version.detect`, `update.manual`, `config.read`, `config.edit`, `players.count`, `players.list`, `players.manage`, `worlds`, `plugins`, `mods`, `backup.stopped`, `backup.live`, and the derived `inactivityShutdown` (section 6).

Each capability is reported **per server** with a state:

- `supported`: works now.
- `unavailable`, with a reason code from a closed list (`management_connection_down`, `version_too_old`, `runtime_missing`, `supervisor_too_old`, `not_verified`, `stopped_only`, and so on): the adapter can do it for this kind of server but not at the moment. The UI **shows it disabled with the reason**.
- `unsupported`: the adapter never offers it. The UI **hides it**.

The API returns all of them, so a client such as the bot can tell "off for this server" from "never". It never returns a capability as `supported` that the adapter cannot back with a method, and the conformance suite checks that every `supported` capability has a working method and every other state refuses calls with a defined error, `capability_unavailable` or `capability_unsupported`. The state `not_verified` is for a capability the adapter has built but that no test has shown to work on a real server; it is **not shown as supported** (this is how the Hytale stop strategy `none` and the unproven live-backup level are expressed).

**Extensions.** A game-specific feature that is not in the core list (for example a Minecraft game-rule form) is an **extension descriptor**: an id, a label, a permission and either a typed form (a schema from the configuration schemas) or a registered action. The UI renders extensions generically from the descriptor. Per-game pages with custom code are **not** part of the core contract, so a new game never needs a change to the web app. If a future game needs one, that is a new decision.

Missing player-count support is never read as zero (spec 8): the count capability being `unsupported` or `unavailable` means the result is `unavailable` (section 6).

## 5. C3: what the supervisor receives

Everything below is data validated against a schema in `packages/contract`. The supervisor re-validates it and the holder validates it again before running anything (ADR 0002 D5). **No field is a command line to be parsed by a shell.** A value that is a path is relative to the install root and is canonicalised.

**Launch definition.** `executable` (resolved from the **managed runtimes registry** that the manager keeps, never a user path), `arguments` (each from the adapter's closed argument set), `workingDirectory`, `environment` (a closed allowlist), `limits` (memory, tasks, CPU weight, within the supervisor's caps) and the following.

- **Ports:** a list of `{name, protocol: 'tcp' | 'udp', purpose: 'game' | 'management' | 'query' | 'other', exposure: 'public' | 'loopback', default}`. **The protocol is part of the contract** because Bedrock uses UDP, Hytale uses UDP and Minecraft Java uses TCP, and a conflict check that ignores the protocol is wrong (this settles the proposal in the Hytale recheck for every game, not only Hytale). The manager allocates ports per instance from a configured range and checks conflicts **per protocol and bind address**. The manager passes an explicit bind address where the game accepts one.
- **Readiness signal** (closed set, v1): `log-line` (a literal or anchored pattern matched by the holder) and `port-listening` (TCP or UDP). A game that matches neither within the start timeout is `failed`, not `running` (ADR 0002 section 8). Further kinds are supervisor releases.
- **Stop strategy** (closed set): `stdin-command {command, timeoutMs}`, `signal {signal, timeoutMs}` (from the short allowed list, and only once a test shows it saves and exits cleanly), and `none` (ADR 0002 section 8). A strategy not yet tested is declared `none`, with the capability `lifecycle.gracefulStop` as `unavailable (not_verified)`.
- **Expected-restart exit codes:** a closed list per adapter (Hytale `8`), bounded and never through the crash policy (ADR 0002 section 9).
- **Pre-start action** (closed set, v1): `none` and `copy-staged-files {from, to}`, with both paths relative to the install root, canonical, never following symlinks. It runs only on an explicit intent (ADR 0002 section 9, principles (a) to (e)). The mechanics belong to #49 and #24.
- **Probe definition** (section 6): kind, parameters, request timeout, `maxAgeMs`, `cacheAllowanceMs`.

**Probe kinds, v1** (closed set, run by the supervisor):

- `jsonrpc-websocket`: connect, send a named request, read a numeric field of the result. Used for the Minecraft management server. A global WebSocket client exists in current Node (present in Node 22 where this was checked; confirm on the host's Node 24 in #42).
- `http-json`: a `GET` of a declared path on loopback, reading a numeric field. Used for a plugin that serves players over HTTP (a Hytale candidate, #52).
- `none`.

A probe that needs a credential names it as a **secret reference** (section 8); the probe definition never contains the value. **The status ping is not a probe kind**: its age has no known bound (ADR 0004 section 6), so it can only feed `getInformationalCount`.

## 6. C4 and C5: player count and inactivity

This is the rule the whole inactivity feature depends on, so the type forbids the mistake.

```ts
type PlayerCountResult =
  | { status: 'ok';
      count: number;              // integer >= 0
      source: string;             // probe kind or method that produced it
      grade: 'inactivity' | 'informational';
      requestedAt: number;        // when the request was SENT (supervisor's monotonic clock, ms)
      cacheAllowanceMs: number;   // verified maximum cache age of the source, 0 for a live read
      maxAgeMs: number;           // the freshness limit for this source
      completeList?: boolean }
  | { status: 'unavailable';
      reason: 'timeout' | 'refused' | 'malformed' | 'auth' | 'starting' | 'stopping'
            | 'saving' | 'paused' | 'not_ready' | 'unsupported' | 'unverified_age';
      since: number };
```

- **There is no number on the unavailable branch.** Code cannot read a count from an unavailable result, and there is no default. `stale` is not a stored value: it is **computed by the consumer** and means `now - (requestedAt - cacheAllowanceMs) > maxAgeMs`. The earliest possible sample time is the request time minus the verified cache allowance, so a cached reply is never judged younger than it is (a zero sampled before the request is measured from the sample, not the request). An adapter whose source has no known cache bound declares **no** inactivity-grade count (`unverified_age`).
- **Time is measured by the supervisor only**, with its own monotonic clock, so a wall-clock change cannot make a count look fresh. A count is never carried across a supervisor restart (ADR 0002 section 9: nobody observed the count while it was down). An adapter or the API never decides freshness for inactivity.
- **Validity for inactivity** means all of: `status: 'ok'`, `grade: 'inactivity'`, not stale at the moment of use, produced by a supervisor probe. The **immediate pre-shutdown recheck** is a **new request**, never a cached value (spec 12). A count built from join and leave events is never used without a fresh request at connect, at reconnect and in the recheck, and not after any gap in the event stream (ADR 0004 section 6).
- **Failure states** are `unavailable` with a reason: a timeout, a refusal, a malformed reply, a bad credential, a game that is starting, stopping, saving or paused, and a state the adapter cannot tell. They **suspend the countdown and never count as zero** (spec 12).
- **The gate (C5).** `inactivityShutdown` is `supported` only if the adapter declares a probe producing inactivity-grade counts **and** its stop strategy is not `none` (ADR 0002 section 8). Otherwise it is `unavailable` or `unsupported` with an explanation shown next to the setting, and the setting cannot be turned on. Import never turns it on (spec 12). A change to the declared probe or stop strategy on an upgrade that removes the gate switches it off and records why.
- **Informational counts** (the status ping) may be shown in the UI, labelled as such, and never start or continue a countdown.

## 7. C6: install, import and update workflows

`install` and `update` return a **workflow**: an ordered list of steps with ids, progress and a result, run by the API's workflow framework (#35).

- **Steps** are one of: `download` (through the allowlisted client: exact hosts from the descriptor, HTTPS, no redirect to another host, an abort over the declared size, a digest check when the source publishes one), `write-files` (through the context's file API), `await-actor` (an **interactive step**: it names the permission the person must hold and what is shown to them), `run-job` (below), and `verify`.
- **Interactive steps** are audited with the actor, the time and what was accepted. Accepting a licence (the Minecraft EULA) and a device login (Hytale) are these steps. They are **never completed by a token, a schedule or the bot** (ADR 0003 permission ceiling, ADR 0004 S4). Any code or URL shown by a step is visible **only to the person who started it**.
- **Jobs.** Some installs need a process that is not the game: Hytale's downloader tool, or running the server once to extract itself (`--bootstrap`, assessment section 2). The adapter does not start it. It declares a **registered job**: a launch definition of the section 5 shape, flagged as a one-shot, from the manager's registry of tools (path fixed by the manager, a pinned digest where the tool is downloaded), run by the supervisor as the game user under the same validation, with its console available to the interactive step. This **extends ADR 0002** (which has only `gsm-server@` units) and is owner choice 2 in section 12. Minecraft needs no jobs.
- **Import** (`detect`) never moves, rewrites or chowns files, never runs the game and never enables inactivity shutdown. Where the file-access amendment (install roots owned `gsm-game:gsm-game`) means an imported tree cannot be managed in place, a separate, owner-approved **adopt** step does the change (assessment section 13.2, #40, #50).

## 8. C7: configuration, metadata and secrets

- The server record (spec 6) holds the generic fields and **one game block**: `{adapterId, schemaVersion, data}`. `data` is validated against the adapter's **versioned schema** (TypeBox, plain JSON Schema). The core never inspects `data` beyond the annotations below, so no game's settings force a shape on another.
- **Migrations** are pure functions `(fromVersion, data) => data` with a fixture test per step. The API runs them when it loads a block with an older version, and **refuses a newer version** than it knows (the same rule as ADR 0002 section 6 for files). A failed migration leaves the stored block untouched and the server shown as `config_invalid`.
- **Annotations** on schema properties, enforced by the core, not by each adapter:
  - `secret`: write-only. **Redacted when read through the API, and excluded from backups, diffs, history, import and export**; never logged, audited, sent to a console stream or put in a launch definition. This generalises ADR 0004 S9 (the management secret) to every game (the Hytale credential files).
  - `managed`: set by the manager and not user-editable (ports, bind addresses, the management server keys).
  - `editableWhen: 'stopped' | 'always'`: where a game needs a restart, the API refuses the edit while it runs.
  - `range` and enum limits for typed allowlists (ADR 0004 S9).
- **Secret references.** A probe or step names a secret as `{file, key}` (a path relative to the install root and the key in it). The value is read at the point of use and never stored in a definition, a record or a response. The supervisor is **not** in the `gsm-game` group (ADR 0002 section 4), so it cannot read the game's own file. **Owner choice 1** is how the supervisor gets a probe's secret.

## 9. C8: backup preparation

`prepareBackup(server, mode)` returns:

```ts
type BackupPlan = {
  level: 'consistent' | 'world-consistent' | 'unverified';
  mode: 'stopped' | 'live';
  include: string[];      // paths relative to the install root
  exclude: string[];      // always includes every `secret` file
  release: { actionId: string }; // always run, retried; recorded so a restart can recover it
};
```

- The adapter decides **what** to copy and how consistent it is; the **backup engine** (#56) copies, stores, validates and reports.
- Levels are those of ADR 0004 section 7: `consistent` only for a stopped copy after a graceful exit the supervisor confirmed, `world-consistent` only once the game's completion signal is verified to be attributable to the flush, and `unverified` otherwise. **An adapter never claims a higher level than its tests show.** A game with stop strategy `none` cannot offer `consistent` (Hytale until a stop is verified).
- **`release`** is the step that undoes the preparation (for Minecraft, `save-on`). It is recorded in the API's database as an in-flight operation before the preparation begins, so after a crash or restart the manager runs it when it reconnects. A preparation that cannot be released reports the backup as failed.
- `include` and `exclude` never contain a path outside the install root, and **`exclude` contains every `secret` file**, which the conformance suite checks.

## 10. C9: the mock adapter and the conformance suite

**Mock adapter** (`packages/adapters/mock`, listed only by test builds; the production composition does not import it, and the registry refuses it outside tests). It declares a scripted set of capabilities and drives a **fake game**: a small Node script run by the real supervisor in the end-to-end tests. The fake game can be told, through its console, to: print a readiness line, crash, exit with the expected-restart code, ignore a stop, take a long time to stop, change its reported player count, delay or stall a reply, report a cached count, and exit when its stdin closes. A mock probe serves counts over `http-json`. This makes the failure modes of ADR 0002 section 11 and the count states of section 6 testable **without any real game**.

**Conformance suite** (`runAdapterConformance(adapter)` in `packages/contract/testing`), run against the mock and **every real adapter**, offline:

- The descriptor and every launch definition validate against the schemas, with no field outside the closed sets.
- Every `supported` capability has a working method and every other capability returns the defined error.
- `unavailable` count results carry no number, and an `ok` result with a source that has no declared cache bound is rejected as inactivity-grade.
- Secrets in the schemas never appear in a serialised API response, a backup plan, a diff or a history record (a planted value is searched for).
- The adapter reaches only its context (no `child_process`, `net`, `dns` or unrestricted `fs`, by an import check) and only its declared download hosts.
- Migrations round-trip from every earlier version fixture.
- Stop strategy `none` implies `inactivityShutdown` is not `supported`.

## 11. Versioning, consequences and hand-offs

**Versioning.** The contract carries `major.minor`. The API refuses an adapter whose major version it does not know. Changes within a major version are additive. The data sent to the supervisor follows ADR 0002 section 7: the API sends only the kinds and fields the supervisor's reported minor version declares, and a capability that needs an unsupported kind is `unavailable (supervisor_too_old)`.

**Good.** The supervisor stays small and adapter-free. The count type cannot be misread as zero. Capabilities are explicit for every client. A new game is an adapter package and a conformance run, with no core change unless it needs a new kind. Bedrock and Hytale inherit nothing from Java.

**Costs and risks.**
- A new probe, readiness, stop or pre-start kind needs a supervisor release. The v1 sets are deliberately small, and this is the price of ADR 0001's independence rule.
- The generic extension rendering is less rich than hand-built pages. It is a choice for the first two games, not a ceiling.
- The conformance import check is a heuristic. It stops mistakes, not a hostile adapter, which is in-repo code reviewed like the rest.
- Jobs (section 7) and the secret delivery (owner choice 1) extend ADR 0002 and need Phase 1 design.
- The two Minecraft management connections (a supervisor probe for the count, an API-side client for save notices) may not both be accepted by one server: a test in #42 and #44.

**Alternatives not chosen.** A base class shared by games (it would have taught Bedrock and Hytale Java's shape); adapters inside the supervisor (breaks ADR 0001 rule 1); a nullable count (the failure it permits is the one the spec forbids); adapters that spawn their own processes; per-game web pages in the core.

| To | What it must settle or build from this ADR |
|---|---|
| #17 scaffold | The `packages/contract` layout for the schemas in sections 3 to 9 and the `contract/testing` entry point |
| #19, #20 | The server record with the game block; the adapter registry, descriptor loading and the mock adapter |
| #22 | The registration operation carrying the section 5 data, the secret-delivery mechanism (choice 1) and the job kind (choice 2) |
| #24, #25 | Readiness, stop strategies, expected restarts and the pre-start action (with #49 for the copy) |
| #27, #30 | The capabilities endpoint (`supported`, `unavailable` with reason, `unsupported`) and the error codes `capability_unavailable` and `capability_unsupported` |
| #33 | Registered commands and the console permission split |
| #34, #35 | The context's file API and download client; the workflow framework with interactive steps and jobs |
| #36, #37 | The generic rendering of capabilities and extensions |
| #38 to #45 | Minecraft Java: the descriptor, closed sets and counts of ADR 0004 expressed in this contract |
| #88 and #48 to #54 | Hytale: the values for ports, readiness, stop `none`, exit code `8`, the pre-start copy, a probe if a plugin count is verified, the install jobs; **the contract already carries protocol per port**, so #88 chooses Hytale's values only |
| #56, #61, #62 | The backup engine consumes `BackupPlan`; the inactivity engine consumes `PlayerCountResult` and the gate |
| #76 | The adapter development guide is written from this ADR and the conformance suite |

## 12. Owner choices

The owner answered all four on 2026-12-15 and chose the recommendation each time (marked **Chosen**).

1. **How does the supervisor get a probe's secret?** **Chosen: the recommendation.** The Minecraft management secret lives in the game's own `server.properties`, readable only by `gsm-game` and the manager (ADR 0004). The supervisor is not in that group (ADR 0002). *Recommended:* the manager sends the secret to the supervisor at registration over the authenticated local socket, and the supervisor keeps it in a separate file (`secrets/<id>`, owner `gsm-supervisor`, mode `0600`), never in a launch file, state file, log or response. This amends ADR 0002 section 6 and keeps the supervisor out of the game's group. *Alternative:* add the supervisor to `gsm-game`, which lets it read every server's secrets and files.
2. **Who runs an install tool?** **Chosen: the recommendation.** Hytale may need its downloader or a one-off server run (jobs, section 7). *Recommended:* registered jobs run by the supervisor as the game user, validated like a launch definition, from a closed registry of tools. This extends ADR 0002 and is designed in #22 and #49. *Alternatives:* the API spawns tools itself (breaks "no arbitrary shell" and the unit sandbox), or Hytale installs by in-process download only (may be impossible: the downloader needs a device login and the bootstrap runs the server).
3. **Extensions.** **Chosen: the recommendation.** *Recommended:* a closed core capability list plus generic, schema-driven extension descriptors, no per-game pages in the core. *Alternative:* allow per-game web modules. They are richer but couple every new game to the web app.
4. **Ports carry a protocol in the core contract** **Chosen: the recommendation.**, with conflicts checked per protocol and bind address (section 5). *Recommended* because Bedrock and Hytale are UDP and Java is TCP. It changes #19 and #34 slightly. *Alternative:* leave the protocol to each adapter's own check, which repeats the logic and misses conflicts between games.

When the owner accepts the ADR, it is marked **Accepted** with the date and the choices, a dated amendment note is added to ADR 0002 (secret delivery and jobs, if chosen), and a recheck note is added to the issues in the hand-off table.
