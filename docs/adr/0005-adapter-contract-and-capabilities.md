# ADR 0005: Adapter contract, capability model and player-count reliability

- **Status:** **Accepted** by the repo owner on 2026-12-15, who made the four choices in section 12 as recommended and asked for the ADR to be reviewed and accepted. An independent review of the proposed text found 8 major and 6 minor points; they were fixed before acceptance (the probe's request allowlist, the context's channels, the tool registry, the supervisor-measured age, the `inactivity.hold` operation, the secret copy, the capability-to-method map, permissions, download digests). (Proposed earlier the same day.)
- **Amends:** ADR 0002 section 6 and section 7 (secret store, `inactivity.hold`, the job operation, the console filter) and ADR 0004 section 6 (the copy of the management secret). Dated notes are in those ADRs.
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
| C4 | Player count | A **discriminated result**: `ok` with a count, a source and an age measured by the supervisor, or `unavailable` with a reason. There is no number on the unavailable branch. Only a **supervisor probe** produces inactivity-grade counts | A nullable number; a default of zero |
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

**Context.** Every method gets a context object instead of ambient access. It offers: a file API scoped to the server's install root (the safe-path rules of #34: canonical paths, no symlink escape, `O_NOFOLLOW`, refusal of hard links), a download client (section 7), the audit log, a clock, read access to the supervisor's state for that server, and three narrow channels:
- **`console.sendRegistered(commandId, args)`**: sends one of the descriptor's registered commands (ADR 0004 section 5) through the supervisor's `sendConsoleInput`. It takes no free text.
- **`serverChannel(portName)`**: a client for one of the server's **own declared loopback ports** (`purpose: management` or `query`), for kinds in a closed set (`jsonrpc-websocket`, `http-json`, `status-ping`). The host is fixed to `127.0.0.1`, and only requests and notifications the **descriptor lists** can be sent, each of which must also be on the per-kind **read-only allowlist** in `packages/contract` (for Minecraft: reading `minecraft:players` and receiving the `saving` and `saved` notifications; no management call that changes the game).
- **`inactivity.hold(reason, ttlMs)`**: asks the supervisor to hold the inactivity countdown (section 6).
- **`backup.armRelease(releaseActionId)`**: marks the API's recorded release step as armed, after the adapter's read-only preconditions and before its first state-changing command (section 9).

It offers **no way to spawn a process, open any other socket or file, or run a shell.** This is the contract's enforcement of "no arbitrary shell execution": an adapter cannot do what its context does not provide, and the conformance suite (section 10) checks that an adapter imports nothing outside the contract and an allowlist of modules.

**Methods** (API only). The permission is from ADR 0003; the adapter does not check it, the route does, but the contract records it so routes and the capability list agree.

| Method | Purpose | Permission |
|---|---|---|
| `describe()` | The descriptor | none |
| `validateConfig(config)` | Validate and migrate a game config block | `configure` |
| `detect(path)` | Recognise an existing installation without changing it. The path has already passed the permitted-directories check (spec 7, #34) before the adapter sees it | global `administer` |
| `install(server, options)` | Return a **workflow** (section 7). Adding a server is a global action | global `administer` |
| `checkUpdate(server)`, `update(server)` | Detect a newer version; return an update **workflow**. Replacing game files changes the server | `view` to check, `configure` to apply (a step may require more) |
| `buildLaunch(server)` | Pure: from the server record and its config, produce the launch data of section 5 | internal |
| `getStatusDetail(server)` | Game-specific detail for display (version, readiness hints). Lifecycle state is the supervisor's, never the adapter's | `view` |
| `getPlayerList(server)` | Names where the game exposes them. **May be partial** (`complete: false`) and never feeds inactivity | `view` |
| `getInformationalCount(server)` | A count from a source that cannot be inactivity-grade (the Minecraft status ping) | `view` |
| `commands` (registry) | Registered, validated console commands (ADR 0004 section 5). Free text needs `console`; commands that change players or the world need `configure` | per command |
| `getVersion(server)`, `listWorlds(server)` | Read-only detail for display | `view` |
| `prepareBackup(server, mode, releaseActionId)` | Section 9. Restoring is `administer` (ADR 0003); the permission for taking a backup is set with the backup engine (#56) | set by #56 |
| `capabilities(server)` | Per-server capability states (section 4) | `view` |

**Which capability has what.** `console.read` and `console.send` are the supervisor's console stream and `console.sendRegistered` (the API route enforces the permission); `lifecycle.gracefulStop` is the declared stop strategy; `install` and `import` are `install` and `detect`; `version.detect` is `getVersion`; `update.check` is `checkUpdate` and `update.manual` is `update`; `config.read` and `config.edit` are API routes over the configuration schema; `players.count` is the probe (or `getInformationalCount`); `players.list` is `getPlayerList`; `players.manage` is the registered commands; `worlds` is `listWorlds`; `backup.stopped` and `backup.live` are `prepareBackup`. `plugins` and `mods` are reserved ids with no method in the first release: no adapter declares them until a later contract version adds one. The conformance suite checks this map.

Lifecycle (`start`, `stop`, `restart`, forced termination) is **not an adapter method**. It belongs to the supervisor (spec 8, ADR 0002). The adapter only supplies the data the supervisor runs.

## 4. C2: the capability model

A **core list** of capability ids lives in `packages/contract`. A new id is a contract change. The first release has:

`console.read`, `console.send`, `lifecycle.gracefulStop`, `install`, `import`, `version.detect`, `update.check`, `update.manual`, `config.read`, `config.edit`, `players.count`, `players.list`, `players.manage`, `worlds`, `plugins`, `mods`, `backup.stopped`, `backup.live`, and the derived `inactivityShutdown` (section 6).

Each capability is reported **per server** with a state:

- `supported`: works now.
- `unavailable`, with a reason code from a closed list (`management_connection_down`, `version_too_old`, `runtime_missing`, `supervisor_too_old`, `not_verified`, `stopped_only`, `server_pauses_when_empty`, and so on): the adapter can do it for this kind of server but not at the moment. The UI **shows it disabled with the reason**.
- `unsupported`: the adapter never offers it. The UI **hides it**.

The API returns all of them, so a client such as the bot can tell "off for this server" from "never". It never returns a capability as `supported` that the adapter cannot back with a method, and the conformance suite checks that every `supported` capability has a working method and every other state refuses calls with a defined error, `capability_unavailable` or `capability_unsupported`. The reason `not_verified` is for a capability the adapter has built but that no test has shown to work on a real server; it is **not shown as supported** (the Hytale graceful stop is `unavailable (not_verified)` while its declared stop strategy is `none`, and a live backup is offered only at the level its tests support).

**Extensions.** A game-specific feature that is not in the core list (for example a Minecraft game-rule form) is an **extension descriptor**: an id, a label, a permission and either a typed form (a schema from the configuration schemas) or a registered action. The UI renders extensions generically from the descriptor. Per-game pages with custom code are **not** part of the core contract, so a new game never needs a change to the web app. If a future game needs one, that is a new decision.

Missing player-count support is never read as zero (spec 8): the count capability being `unsupported` or `unavailable` means the result is `unavailable` (section 6).

## 5. C3: what the supervisor receives

Everything below is data validated against a schema in `packages/contract`. The supervisor re-validates it and the holder validates it again before running anything (ADR 0002 D5). **No field is a command line to be parsed by a shell.** A value that is a path is relative to the install root and is canonicalised.

**Launch definition.** `executable` (resolved from the **managed runtimes registry** that the manager keeps, never a user path), `arguments` (each from the adapter's closed argument set, which includes a port's bind argument), `workingDirectory`, `environment` (names from the adapter's closed list, within the supervisor's own cap list, for example Hytale's `HYTALE_DISABLE_UPDATES` if chosen), `limits` (memory and tasks, within the supervisor's caps; CPU weight was removed, see the 2026-12-30 amendment of [ADR 0002](0002-process-supervisor.md)) and the following.

- **Ports:** a list of `{name, protocol: 'tcp' | 'udp', purpose: 'game' | 'management' | 'query' | 'other', exposure: 'public' | 'loopback', default, bindArgument?}` (`bindArgument` names the closed-set argument that sets the bind address, for example Hytale's `--bind`). **The protocol is part of the contract** because Bedrock uses UDP, Hytale uses UDP and Minecraft Java uses TCP, and a conflict check that ignores the protocol is wrong (this settles the proposal in the Hytale recheck for every game, not only Hytale). The manager allocates ports per instance from a configured range and checks conflicts **per protocol and bind address**. The manager passes an explicit bind address where the game accepts one.
- **Readiness signal** (closed set, v1): `log-line` (a literal or anchored pattern matched by the holder) and `port-listening` (TCP or UDP). A game that matches neither within the start timeout is `failed`, not `running` (ADR 0002 section 8). ADR 0004 prefers the management server's `started` notification where it works; that needs a probe-based readiness kind, which is a later supervisor release if #41 shows the log line is not good enough.
- **Stop strategy** (closed set): `stdin-command {command, timeoutMs}`, `signal {signal, timeoutMs}` (from the short allowed list, and only once a test shows it saves and exits cleanly), and `none` (ADR 0002 section 8). A strategy not yet tested is declared `none`, with the capability `lifecycle.gracefulStop` as `unavailable (not_verified)`.
- **Expected-restart exit codes:** a closed list per adapter (Hytale `8`), bounded and never through the crash policy (ADR 0002 section 9).
- **Pre-start action** (closed set, v1): `none` and `copy-staged-files {from, to}`, with both paths relative to the install root, canonical, never following symlinks. It runs only on an explicit intent (ADR 0002 section 9, principles (a) to (e)). The mechanics belong to #49 and #24.
- **Probe definition** (section 6): kind, a **declared port name** (never a free host or port), the request from the kind's read-only allowlist, an extractor, a request timeout, `maxAgeMs`, `cacheAllowanceMs` with the test that verified it, and a `secretId` if the endpoint needs a credential.
- **Console input filter and redaction:** the holder needs data that refuses chosen input (for example Hytale's `/update apply --confirm` typed on the console) and redacts chosen output (a pending device-login code) from the persisted log and the live stream. The need comes from the Hytale recheck (assessment section 13.2); the closed form of the data is designed in #22 and #33.

**Probe kinds, v1** (closed set, run by the supervisor):

- `jsonrpc-websocket`: connect to the declared loopback port, send **one request from the read-only allowlist** (for Minecraft `minecraft:players`, which returns a list, so the extractor is `array-length`), and read the result with an extractor, `number-field` or `array-length`. A missing, non-integer or negative value, or a reply of the wrong shape, is `malformed`, never zero. Used for the Minecraft management server. A global WebSocket client exists in current Node (present in Node 22 where this was checked; confirm on the host's Node 24 in #42).
- `http-json`: a `GET` of a path from the allowlist on the declared loopback port, with an optional bearer from `secretId`, reading a field with the same extractors and the same `malformed` rule. Used for a plugin that serves players over HTTP (a Hytale candidate, #52). A UDP binary query such as HyQuery has **no kind in v1**: using it would be a supervisor release (a `udp-query` kind) if #52 chooses it.
- `none`.

A probe that needs a credential names it as a **secret reference** (section 8); the probe definition never contains the value. **The status ping is not a probe kind**: its age has no known bound (ADR 0004 section 6), so it can only feed `getInformationalCount`.

## 6. C4 and C5: player count and inactivity

This is the rule the whole inactivity feature depends on, so the type forbids the mistake.

```ts
// Produced only by the supervisor's probe runner. Adapters cannot build one.
type PlayerCountResult =
  | { status: 'ok';
      count: number;              // integer >= 0
      source: string;             // the probe kind and port
      ageMs: number;              // upper bound on the sample's age when read; always <= maxAgeMs
      maxAgeMs: number;
      validForMs: number;         // maxAgeMs - ageMs: how long this result stays fresh
      sampledAt: string }         // ISO wall-clock time the request was sent (ADR 0004 section 6): display and audit only
  | { status: 'unavailable';
      reason: 'timeout' | 'refused' | 'malformed' | 'auth' | 'starting' | 'stopping'
            | 'not_ready' | 'held' | 'unsupported' | 'unverified_age' | 'stale';
      sinceMs: number };

// Produced by an adapter (for example the Minecraft status ping). Display only.
type InformationalCount =
  | { status: 'ok'; count: number; source: string }
  | { status: 'unavailable'; reason: string };
```

- **There is no number on the unavailable branch.** Code cannot read a count from an unavailable result, and there is no default. **The supervisor measures the age**, with its own monotonic clock, when it reads the result: `ageMs` is the time since the request was **sent** plus the source's verified cache allowance (the earliest possible sample time is the request time minus the allowance, so a cached reply is never judged younger than it is), and a sample older than `maxAgeMs` is **never returned as `ok`**: it is `unavailable (stale)`, so a stale zero cannot be shown or used as zero. The API and the adapter never compare timestamps across processes and never decide freshness: they show what the supervisor sent. **Freshness is re-evaluated at every use, by the supervisor**: it keeps the sample's monotonic deadline (`validForMs` is that deadline as a remaining time at read), so a result that was fresh when read is **never reused after the deadline**. A copy held by the API or the UI is for display and can only be stale, never a basis for a countdown or a shutdown. **Displayed results expire too, and transit time is bounded by the receiver, not assumed.** A display never takes a count from a push: a push says only that something changed. The receiver (the API from the supervisor, the UI from the API) then **asks**, stamps the request with its own monotonic clock, and starts the result's validity clock **at the moment it sent the request**, which is never later than the supervisor's read, so the displayed deadline is never later than the supervisor's own. No timestamp from another process is compared. **Every hop forwards the remaining lifetime, never the original**: the API answers the UI with `validForMs` minus the time since its own request started the clock, so a UI that asks late gets a shorter lifetime, and its deadline (its request time plus that remainder) is never later than the supervisor's. Each receiver sets a timer for the deadline and replaces the count with `unavailable (stale)` when it fires, and **fails closed**: a failed request, or a lost connection, shows `unavailable`. No process compares timestamps across processes. The countdown consumes only the supervisor's own samples, a zero must be observed by fresh samples across the whole inactivity period (a gap with no fresh sample suspends it), and the pre-shutdown recheck is a new request, so a fresh recheck is never taken as proof that the count stayed zero before it. A count is never carried across a supervisor restart (ADR 0002 section 9: nobody observed the count while it was down).
- **Limits on the adapter's numbers.** `maxAgeMs` and the request timeout are capped by the supervisor's own configuration. `cacheAllowanceMs` must name the test that verified it (a descriptor field, checked by the conformance suite). A source with no verified bound declares **no** inactivity-grade count (`unverified_age`). **The recheck needs a genuinely new sample**: a probe is inactivity-grade only if it declares either `cacheAllowanceMs: 0` or a **cache-bypass request** (a named variant of the allowed request) with the test that verified it. The recheck uses that; a probe that cannot guarantee a new sample returns `unavailable (unverified_age)` for the recheck, so the shutdown does not proceed.
- **Only the supervisor produces `PlayerCountResult`.** An adapter in the API can return only an `InformationalCount`, which has no age and no freshness, so it cannot be mistaken for an inactivity-grade count. `getPlayerList` returns names and never a number. An adapter or the API never decides freshness for inactivity.
- **Validity for inactivity** means `status: 'ok'` and the supervisor's deadline (`validForMs`) not yet passed at the moment of use. `sampledAt` is for display and audit: the API and adapters never use it to decide freshness. The **immediate pre-shutdown recheck** is a **new request that must produce a new sample** (above), never a cached value (spec 12). A count built from join and leave events is **not a probe kind in v1**; adding one needs a supervisor release and the rules of ADR 0004 section 6 (a fresh request at connect, at reconnect and in the recheck, and none after a gap in the stream).
- **Failure states** are `unavailable` with a reason: a timeout, a refusal, a malformed reply, a bad credential, a game that is starting, stopping or not ready, and a **hold** (below). They **suspend the countdown and never count as zero** (spec 12).
- **Holds.** The supervisor has no adapter code, so it cannot tell that a game is saving. During a live backup the API calls **`inactivity.hold`**, a new supervisor operation that #22 adds to ADR 0002's closed set. It sets a hold with a reason and a short expiry, recorded in the supervisor's state, so a crashed API cannot leave the countdown held forever. **The holder of a live backup renews the hold at an interval shorter than its expiry until the release has run**, so a copy that outlasts one expiry stays held and no fresh zero can resume the countdown mid-copy. If a renewal fails, the backup is reported as failed and the release runs. The expiry stays as the crash safety net. Every count while a hold is set is `unavailable (held)`. **Ordinary saves are held too.** The API receives the game's `saving` and `saved` notices (the server channel of section 3); on each `saving` it calls `inactivity.hold` and renews it until `saved`, under the same expiry and renewal rules as a live backup, so a zero read during an autosave is `unavailable (held)`. If the API stops before `saved`, the hold lapses after its expiry, which the adapter declares as the longest save time its tests found plus a margin (#44). **Accepted residual:** a save the API never saw, or one that outlasts the hold, can leave a count unheld. That is not a wrong zero: the age of a sample is measured from when its request was **sent**, so a reply a busy server returns late is still a count of the players at that moment, and a zero means no player was connected. The supervisor keeps running its checks while the API is down (ADR 0001, ADR 0002), so suspending the countdown on API loss is not an option. The countdown still needs fresh zero samples across the whole inactivity period, the recheck is a new sample refused while any hold is set, and the stop it leads to is graceful and saves the world. The same operation covers other maintenance windows.
- **The gate (C5).** `inactivityShutdown` is `supported` for a server only if its adapter declares a probe producing inactivity-grade counts, `players.count` is `supported` for **this** server (an import too old for the management server is not), its stop strategy is not `none` (ADR 0002 section 8), and no game setting makes the count unreliable (for Minecraft a non-zero `pause-when-empty-seconds`, ADR 0004 section 6: the adapter reports the capability `unavailable (server_pauses_when_empty)`, so the supervisor never has to detect a pause itself). Otherwise it is `unavailable` or `unsupported` with an explanation shown next to the setting, and the setting cannot be turned on. When it is supported it defaults to **off** and needs an explicit user action. Import never turns it on (spec 12). A change to the declared probe, stop strategy or setting that removes the gate switches it off and records why.
- **Informational counts** (the status ping) may be shown in the UI, labelled as such. They are a different type and never start or continue a countdown.

## 7. C6: install, import and update workflows

`install` and `update` return a **workflow**: an ordered list of steps with ids, progress and a result, run by the API's workflow framework (#35).

- **Steps** are one of: `metadata-fetch` (a bounded read of version metadata, for example Minecraft's version manifest, which has to be read before any per-version digest exists: an allowlisted host, HTTPS, the same public-address and redirect rules, a small declared size cap, never written into the install tree or run, and used only to learn the URLs and digests that the following `download` steps then verify), `download` (through the allowlisted client: exact hosts from the descriptor, HTTPS, no redirect to another host, an abort over the declared size, a **public address checked at every hop**, and a **required digest**; a source that publishes none needs an owner-approved `unverified` flag that is audited and shown to the person, which is Hytale's case until #49 finds a hash source), `write-files` (through the context's file API), `await-actor` (an **interactive step**: it names the permission the person must hold and what is shown to them), `run-job` (below), `request-start {applyUpdate}` (the explicit intent of ADR 0002 section 9, made by an update workflow) and `verify`.
- **Interactive steps** are audited with the actor, the time and what was accepted. Accepting a licence (the Minecraft EULA) and a device login (Hytale) are these steps. They are **never completed by a token, a schedule or the bot** (ADR 0003 permission ceiling, ADR 0004 S4). Any code or URL shown by a step is visible **only to the person who started it**, which needs the console redaction of section 5.
- **Jobs.** Some installs need a process that is not the game: Hytale's downloader tool, or running the server once to extract itself (`--bootstrap`, assessment section 2). The adapter does not start it. It declares a **registered job**: a launch definition of the section 5 shape, flagged as a one-shot, whose executable is an entry in the manager's **tool registry**. The registry is a manager-owned, read-only directory (not the game-writable install tree, so a tool cannot be swapped between the check and the run), filled by the manager after a download, **by one of two admission rules**: the file matches the descriptor's pinned digest, or, where the source publishes none, the person approving the audited `unverified` flag (section 7) is shown the digest the manager **computed from the downloaded bytes**, and that digest is **pinned in the registry record** on approval (trust on first use). In both cases the registry is written only by the manager, never by the game user, and the supervisor re-checks the pinned digest of the file immediately before every run, so a swapped file is refused. A new download of the tool, or any change of the digest, needs a new approval. The supervisor runs the job as the game user under the same validation. Console input to a job is limited to the step's **registered commands** (for example `/auth login device`). This **extends ADR 0002**: it needs a new supervisor operation and a unit class that exists before a server is registered, designed in #22. It is owner choice 2 in section 12. Minecraft needs no jobs. The tool registry is separate from the **managed runtimes registry** of section 5 (the Java installs the manager chose).

  *Amended 2026-12-22 by the owner (#153):* a server is **registered before its install job runs**, so it claims its directories first. This replaces "a unit class that exists before a server is registered": a job for an unregistered server is refused, and a job definition has no staging directory of its own. Job definitions travel in the server's registration.
- **Import** (`detect`) never moves, rewrites or chowns files, never runs the game and never enables inactivity shutdown. Where the file-access amendment (install roots owned `gsm-game:gsm-game`) means an imported tree cannot be managed in place, a separate, owner-approved **adopt** step does the change (assessment section 13.2, #40, #50).

## 8. C7: configuration, metadata and secrets

- The server record (spec 6) holds the generic fields and **one game block**: `{adapterId, schemaVersion, data}`. `data` is validated against the adapter's **versioned schema** (TypeBox, plain JSON Schema). The core never inspects `data` beyond the annotations below, so no game's settings force a shape on another.
- **Migrations** are pure functions `(fromVersion, data) => data` with a fixture test per step. The API runs them when it loads a block with an older version, and **refuses a newer version** than it knows (the same rule as ADR 0002 section 6 for files). A failed migration leaves the stored block untouched and the server shown as `config_invalid`.
- **Annotations** on schema properties, enforced by the core, not by each adapter:
  - `secret`: write-only. **Redacted when read through the API, and excluded from backups, diffs, history, import and export**; never logged, audited, sent to a console stream or put in a launch definition. This generalises ADR 0004 S9 (the management secret) to every game (the Hytale credential files).
  - `managed`: set by the manager and not user-editable (ports, bind addresses, the management server keys).
  - `editableWhen: 'stopped' | 'always'`: where a game needs a restart, the API refuses the edit while it runs.
  - `range` and enum limits for typed allowlists (ADR 0004 S9).
- **Secret references.** An API-side step reads a secret as `{file, key}` (a path relative to the install root and the key in it) at the point of use. A **probe** carries only a `secretId`, never a path: the supervisor is **not** in the `gsm-game` group (ADR 0002 D9), so it cannot read the game's own file, and **owner choice 1** (section 12) is that the manager sends the value at registration. The manager re-registers the secret whenever it rewrites it (only while the server is stopped) and removes it when the server is removed. No value is stored in a definition, a record or a response.

## 9. C8: backup preparation

`prepareBackup(server, mode, releaseActionId)` returns the plan below. **The API generates `releaseActionId` and records it** (with the server, the mode and the release step) in its database, in state `pending`, **before it calls `prepareBackup`**. The adapter first runs its **read-only preconditions** (for Minecraft: that writes are on and not already off, ADR 0004 section 7). Only then, and **before its first state-changing command** (`save-off`), it calls the context's **`backup.armRelease(releaseActionId)`**, which sets the record to `armed`. Recovery runs the release **only for an `armed` record**: a `pending` record (a refused or crashed precondition check) is discarded, so a recovery never enables writes that this preparation did not turn off, and a crash after arming is covered because `save-on` is harmless when writes are on. The adapter echoes the id in the plan.

```ts
type BackupPlan = {
  level: 'consistent' | 'world-consistent' | 'unverified';
  mode: 'stopped' | 'live';
  include: string[];      // paths relative to the install root
  exclude: string[];      // always includes every `secret` file
  release: { actionId: string }; // the id the API supplied; always run, retried
};
```

- The adapter decides **what** to copy and how consistent it is; the **backup engine** (#56) copies, stores, validates and reports.
- Levels are those of ADR 0004 section 7: `consistent` only for a stopped copy after a graceful exit the supervisor confirmed, `world-consistent` only once the game's completion signal is verified to be attributable to the flush, and `unverified` otherwise. **An adapter never claims a higher level than its tests show.** A game with stop strategy `none` cannot offer `consistent` (Hytale until a stop is verified).
- **`release`** is the step that undoes the preparation (for Minecraft, `save-on`). It is the in-flight operation recorded by `releaseActionId` (above), so after a crash or restart the manager runs every `armed` release when it reconnects. A preparation that cannot be released reports the backup as failed.
- `include` and `exclude` never contain a path outside the install root, and **`exclude` contains every `secret` file**, which the conformance suite checks.

## 10. C9: the mock adapter and the conformance suite

**Mock adapter** (`packages/adapters/mock`, listed only by test builds; the production composition does not import it, and the registry refuses it outside tests). It declares a scripted set of capabilities and drives a **fake game**: a small Node script run by the real supervisor in the end-to-end tests. The fake game can be told, through its console, to: print a readiness line, crash, exit with the expected-restart code, ignore a stop, take a long time to stop, change its reported player count, delay or stall a reply, report a cached count, and exit when its stdin closes. A mock probe serves counts over `http-json`. This makes the failure modes of ADR 0002 section 11 and the count states of section 6 testable **without any real game**.

**Conformance suite** (`runAdapterConformance(adapter)` in `packages/contract/testing`), run against the mock and **every real adapter**, offline:

- The descriptor and every launch definition validate against the schemas, with no field outside the closed sets.
- Every `supported` capability has a working method and every other capability returns the defined error.
- An adapter cannot return a `PlayerCountResult` (only an `InformationalCount`), a probe's `cacheAllowanceMs` names a verifying test, and an unavailable result carries no number.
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
- Jobs (section 7), the secret delivery (owner choice 1), `inactivity.hold` and the console filter extend ADR 0002 and need Phase 1 design. The ADR 0002 amendment note lists them.
- The two Minecraft management connections (a supervisor probe for the count, an API-side client for save notices) may not both be accepted by one server: a test in #42 and #44.

**Alternatives not chosen.** A base class shared by games (it would have taught Bedrock and Hytale Java's shape); adapters inside the supervisor (breaks ADR 0001 rule 1); a nullable count (the failure it permits is the one the spec forbids); adapters that spawn their own processes; per-game web pages in the core.

| To | What it must settle or build from this ADR |
|---|---|
| #17 scaffold | The `packages/contract` layout for the schemas in sections 3 to 9 and the `contract/testing` entry point |
| #19, #20 | The server record with the game block; the adapter registry, descriptor loading and the mock adapter |
| #22 | The registration operation carrying the section 5 data; the secret delivery (choice 1); the job operation and the tool registry (choice 2); the `inactivity.hold` operation; the holder's console input filter and output redaction |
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

1. **How does the supervisor get a probe's secret?** **Chosen: the recommendation.** The Minecraft management secret lives in the game's own `server.properties`, readable only by `gsm-game` and the manager (ADR 0004). The supervisor is not in that group (ADR 0002). *Recommended:* the manager sends the secret to the supervisor at registration over the authenticated local socket, and the supervisor keeps it in a separate file (`secrets/<id>`, owner `gsm-supervisor`, mode `0600`), never in a launch file, state file, log or response. This amends ADR 0002 section 6 and ADR 0004 section 6, whose "keeps no second copy" then means no copy outside the game's own file and the supervisor's secret store. It keeps the supervisor out of the game's group. *Alternative:* add the supervisor to `gsm-game`, which lets it read every server's secrets and files.
2. **Who runs an install tool?** **Chosen: the recommendation.** Hytale may need its downloader or a one-off server run (jobs, section 7). *Recommended:* registered jobs run by the supervisor as the game user, validated like a launch definition, from a closed registry of tools. This extends ADR 0002 and is designed in #22 and #49. *Alternatives:* the API spawns tools itself (breaks "no arbitrary shell" and the unit sandbox), or Hytale installs by in-process download only (may be impossible: the downloader needs a device login and the bootstrap runs the server).
3. **Extensions.** **Chosen: the recommendation.** *Recommended:* a closed core capability list plus generic, schema-driven extension descriptors, no per-game pages in the core. *Alternative:* allow per-game web modules. They are richer but couple every new game to the web app.
4. **Ports carry a protocol in the core contract** **Chosen: the recommendation.**, with conflicts checked per protocol and bind address (section 5). *Recommended* because Bedrock and Hytale are UDP and Java is TCP. It changes #19 and #34 slightly. *Alternative:* leave the protocol to each adapter's own check, which repeats the logic and misses conflicts between games.

On acceptance the ADR was marked **Accepted**, dated amendment notes were added to ADR 0002 and ADR 0004, and recheck notes go on the issues in the hand-off table once this merges.
