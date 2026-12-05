# ADR 0001: Stack and repository layout

- **Status:** **Accepted** by the repo owner on 2026-12-05, who confirmed all six choices in section 15 as written, with no changes. (Proposed earlier the same day.)
- **Date:** 2026-12-05
- **Issue:** [#11](https://github.com/Battle-Cattle/BCUK-Game-Server-Manager/issues/11) (part 3 of 8 of #1)
- **Inputs:** [`docs/spec.md`](../spec.md) sections 2, 5, 13 to 19; [`bot-assessment.md`](../phase-0/bot-assessment.md) (BCUK-Bot-4 `1b5555b`); [`host-assessment.md`](../phase-0/host-assessment.md) (live host, 2026-11-28); [`hytale-assessment.md`](../phase-0/hytale-assessment.md).
- **Decides:** language runtime and tooling, repository layout, process and release shape, API and real-time style, web UI, the manager's database, test, lint and CI conventions.
- **Does not decide:** the supervisor's design and local interface (#12), authentication and SSO (#13), the adapter contract (#16), or the deployment scripts (Phase 6). Hand-offs are in section 14.

## 1. Context

The owner decided on 2026-11-26 that the manager is **Node/TypeScript throughout**, supervisor included, on **the same machine as BCUK-Bot-4**, as separate services. This ADR confirms and details that choice. It does not weigh other languages. It does record the evidence that Node is enough for the supervisor (section 2), because #11 says to revisit only if it is not.

Constraints that shape every decision below:

- The supervisor must be independent of the bot and of the manager web/API, and independently deployable and restartable (spec 5 and 19). Game servers survive restarts of both, and **inactivity checks keep running when the web interface is unavailable** (spec 5 and 12).
- The manager owns its own database and configuration, and never depends on the bot's. World files, large logs and backup archives stay on the filesystem (spec 17).
- Both the manager UI and BCUK-Bot-4 use the **same documented, versioned API** (spec 2.3, 16).
- The host is one KVM guest with 6 vCPU, 11 GiB RAM and **no swap**, shared with the bot, its MySQL, Caddy and the game servers (host-assessment 1 and 5). It runs Node v24.22.3.
- The repo's reviewers (CodeRabbit, Qlty) and the owner's conventions come from BCUK-Bot-4 (see `CLAUDE.md`).

## 2. Facts this ADR rests on

Checked on **2026-12-05** unless noted. "Host" means Node 24.22.3, the version on the live host; the checks were run on that exact release.

| Fact | How it was checked |
|---|---|
| `node:sqlite` works on the host's Node with no flag and no warning: WAL, `foreign_keys`, `STRICT` tables, `PRAGMA user_version`, `VACUUM INTO` for an online backup. `STRICT` tables reject non-numeric text in an `INTEGER` column; ordinary tables accept it silently | Run on Node 24.22.3 and 24.23.0 |
| Node's own docs rate `node:sqlite` **Stability 1.2, release candidate**, and say it is "still experimental" | Node v24 docs, `sqlite.html` |
| Node runs TypeScript natively (type stripping), **Stability 2, stable since v24.12.0**. Enums, runtime namespaces, parameter properties and import aliases are rejected; `tsconfig` `paths` are ignored; files under `node_modules` are not stripped | Node v24 docs, `typescript.html`; run on 24.22.3 |
| TypeScript 6.0.3 with `rewriteRelativeImportExtensions` emits `./b.ts` imports as `./b.js`; the same source also runs directly under Node; `erasableSyntaxOnly` rejects an enum (TS1294) | Compiled and run here |
| TypeScript **7.0.2** is `latest` on npm, but `typescript-eslint` 8.74 declares `typescript >=4.8.4 <6.1.0`, so it cannot run on 7. The newest 6.x is 6.0.3 | `npm view` |
| Supervisor primitives work from plain Node: a detached child survives its parent exiting (reparented to PID 1); start time (`/proc/<pid>/stat` field 22), executable (`/proc/<pid>/exe`), command line, owner (`stat /proc/<pid>`) and a liveness signal can all be read; a vanished PID throws, which reads as "gone" | Run on Node 24.22.3 (not under systemd) |
| Fastify 5.12 has first-party plugins for every concern the bot's Express stack covers (`@fastify/helmet`, `rate-limit`, `cookie`, `static`, `swagger`) and an official TypeBox type provider (`@fastify/type-provider-typebox` 6.3, needs `typebox ^1.1.14`) | `npm view` |
| Library majors current at the check date: Vitest 5.1, Vite 8.4, React 19.3, TypeBox 1.4, pino 10.4, Express 5.3, `better-sqlite3` 13.2 (`engines.node >=22`, native addon) | `npm view` |
| The bot runs Node `>=24.22.3`, strict TypeScript, ESLint flat config, Vitest, `knip`, `madge`, Qlty and CodeRabbit; its CI is one Ubuntu and one Windows job | Bot checkout, 2026-12-05 |

Not verified here, and handed to #12: how systemd's `KillMode` and transient units behave on the host, and the small window between checking a process's identity and signalling it (Node has no `pidfd`).

## 3. Decisions at a glance

| # | Decision | Chosen | Main alternative not chosen |
|---|---|---|---|
| D1 | Runtime and language | Node 24 (`>=24.22.3`), ESM, TypeScript 6.0.x, native type stripping for dev, compiled JS in production | Mirror the bot's TypeScript 6 + 7 pair |
| D2 | Repository layout | npm workspaces: `apps/{supervisor,api,web}`, `packages/{contract,adapters}` | One package; Turborepo or Nx |
| D3 | Process and release shape | Two units (supervisor; manager API with the web assets), separate release artifacts built in CI | Build on the host like the bot |
| D4 | API framework | Fastify 5 with TypeBox schemas | Express 5 (the bot's) |
| D5 | API conventions | Versioned REST, `application/problem+json` errors, OpenAPI generated from the route schemas | Hand-written docs |
| D6 | Real-time | Server-Sent Events out, REST commands in | WebSocket |
| D7 | Web UI | React + Vite single-page app that uses only the public API | Server-rendered pages like the bot |
| D8 | Database | SQLite through `node:sqlite`, behind one small module | MySQL on the host's existing server |
| D9 | Logs, config, secrets | pino JSON to stdout (journald); typed config from systemd | Rotating log files; `.env` in the checkout |
| D10 | Tests | Vitest everywhere; real SQLite and real child processes in tests | Mocked database and processes |
| D11 | Lint, CI, docs | The bot's rule set and CI shape, adapted (section 12) | Start from default rules |
| D12 | Dependencies | Lockfile, `engine-strict`, prefer dependencies without install scripts | Unreviewed ranges |

## 4. D1: Runtime and language

**Decision.**
- **Node 24**, `engines.node` `>=24.22.3` (the host's version, and the bot's floor). CI uses `24.x` with `check-latest`, as the bot does, so tests run on a current patch while the floor stays the host's.
- **ESM** (`"type": "module"`, `module`/`moduleResolution` `NodeNext`, target `ES2024`).
- **TypeScript 6.0.x as the only compiler.** Options: `strict`, `noUncheckedIndexedAccess` (the bot's), plus `erasableSyntaxOnly`, `verbatimModuleSyntax` and `rewriteRelativeImportExtensions`. Source imports use `.ts` specifiers.
- **Development and test runs use Node's native type stripping** (stable on this Node). **Production always runs compiled JavaScript** from `dist/`, emitted by `tsc`; no TypeScript loader runs in production.
- No enums, runtime namespaces, parameter properties or `tsconfig` `paths`. `erasableSyntaxOnly` enforces the first three. Use union types and `const` objects.

**Why.** Type stripping removes `ts-node` and its smoke test from the bot's toolchain. The `.ts`-specifier scheme was compiled and run (section 2). A single TypeScript 6.0.x avoids the bot's pairing of 6.x for tooling and 7 for building, which exists only because `typescript-eslint` cannot run on 7. That pairing needs its own test to keep it working, which is not worth carrying while the project is small.

**Revisit** when `typescript-eslint` accepts TypeScript 7 (check its `typescript` peer range): move to 7 as the sole compiler then, or sooner for build speed if that ever matters.

**Why Node is enough for the supervisor** (the condition #11 sets for revisiting): the primitives in section 2 all work from plain Node. The open questions are about systemd behaviour and the check-then-signal window, and they are #12's to settle. If #12 finds a requirement Node cannot meet, this ADR is reopened for the supervisor only.

## 5. D2: Repository layout

**Decision.** npm workspaces, no extra build orchestrator.

```text
apps/
  supervisor/   own process and unit. Imports only packages/contract, Node built-ins and a logger.
                Runs launch, stop and player-count probe definitions supplied as data, and owns the
                inactivity countdown.
  api/          manager API, SSE, the manager's SQLite database; serves the built web assets.
  web/          React + Vite single-page app. Talks to /api/v1 only.
packages/
  contract/     TypeBox schemas and types: API, supervisor local protocol, launch definition,
                capabilities, lifecycle states. The only package every app shares.
  adapters/     one package, one folder per game (minecraft/, hytale/) behind the contract.
                Loaded by the API only.
docs/           adr/, phase-0/, api/ (generated OpenAPI)
tests/e2e/      process-level tests (real child processes) and a UI smoke suite
```

Rules, enforced by a lint rule and a CI check (the mechanism is #17's):
1. `apps/supervisor` depends on `packages/contract` and nothing else of ours. **It has no adapter code and no database.** What to run, how to stop it gracefully, and how to count its players arrive as validated data produced by an adapter in the API: a launch definition, a stop strategy and a probe definition (see "Inactivity checks while the API is down" below).
2. `apps/web` imports `packages/contract` and never server code.
3. `packages/adapters` is split into more packages only when a game needs dependencies of its own.
4. No cycles. Runtime data (worlds, installs, backups, the database) never lives in the repo, so there is no `data/` folder.

**Inactivity checks while the API is down.** Spec 5 makes the supervisor continue scheduled inactivity checks when the web interface is unavailable, and spec 12 sets the rules for them. Because adapters load only in the API, the supervisor cannot ask one for a count. So:
- The adapter, in the API, supplies the supervisor with a **player-count probe definition**: a kind chosen from a **closed set defined in `packages/contract`** (for example an HTTP JSON endpoint or a query protocol), with its parameters and a freshness limit. The supervisor ships generic implementations of those kinds and runs them itself.
- **The countdown, the probe and the final recheck run in the supervisor.** Its state is persisted by the supervisor (form decided in #12), so a restart does not lose it. The API reads counts and countdown state from the supervisor; it does not recompute them.
- The spec 12 rules are kept as written: an **unavailable or stale count suspends the countdown and is never treated as zero**; the count is **rechecked immediately before shutdown**; shutdown is **graceful only**, a failure is reported, and nothing is force-killed; a game with no supported probe kind has the feature **disabled with an explanation** (for example Hytale's server has no built-in count, per the Hytale assessment).
- **Cost:** a new probe kind means a supervisor release, which is meant to be rare. Generic kinds (HTTP JSON with a declared path, a text query) keep that rare; which kinds exist is #16's and #12's to settle.
- Not chosen: letting inactivity checks stop while the API is down. That contradicts spec 5, and relaxing a spec requirement is the owner's decision, not this ADR's.

**Why not one package.** The supervisor must be built, released and restarted without the API, and with the smallest possible dependency set. One package would install the web and API dependencies into the supervisor's release, and a broken web build would block a supervisor fix. The spec itself calls the `apps/` and `packages/` layout a suggestion; this is the smallest form of it that keeps the supervisor separate.

**Why no Turborepo or Nx.** Three apps and two packages do not need task orchestration. TypeScript project references and `npm -w` are enough.

## 6. D3: Processes, units and releases

- **Two systemd units**, each with its own service user and directories (names for #12 and #17; the host assessment's suggested layout under `/opt`, `/var/lib` and `/srv` applies): the **supervisor**, and the **manager** (API plus the web assets). The bot's unit and `deploy.sh` are never involved.
- **Separate release artifacts per app**, built in **CI**, each holding compiled JavaScript and that app's production dependencies only. A release is a directory switched by a symlink, so an API deploy restarts only the manager unit. The supervisor is released rarely and deliberately; its restart relies on rediscovery (spec 5).
- **No builds on the host.** The host has 11 GiB and no swap shared with game servers; `tsc` and Vite builds are bursts of memory and CPU that could trigger the OOM killer against a running game server or MySQL (host-assessment 5). The bot builds on the host, and this is the one place the manager deliberately differs. How a release reaches the host (credentials, transport) is #69's and #17's.
- **Version skew is normal.** The supervisor will often be older than the API. `packages/contract` carries a protocol version, the API checks it on connecting, and changes to the local protocol are additive within a major version. Details in #12.

## 7. D4: API framework

**Decision.** **Fastify 5** with **TypeBox** schemas and its official type provider, `@fastify/swagger` for OpenAPI, and the first-party plugins for security headers, rate limiting, cookies and static files.

**Why.** One schema per route gives request validation, handler types and API documentation from the same definition, which is what a documented, versioned API shared with the bot needs (spec 16). Fastify serialises responses through the declared response schema, so a field not in the schema is not sent. That is a cheap guard for the spec's rule that secrets never appear in API responses. TypeBox schemas are plain JSON Schema, which also fits adapter configuration schemas that are stored with a version and used to render forms. Tests can call routes without a network through `inject()`.

**Not chosen: Express 5**, the bot's framework. It would reuse the bot's habits, and it works. Validation, types and OpenAPI would be assembled from separate add-ons (for example Zod plus an OpenAPI generator) with no single definition. **This is a deliberate difference from the bot and a choice the owner accepted on 2026-12-05** (section 15). Hono and NestJS were not evaluated in depth.

## 8. D5: API conventions

- **Versioned REST** under `/api/v1`. Within a version, changes are additive; a breaking change means `/api/v2` with an overlap period.
- **Errors** use `application/problem+json` (RFC 9457) with a stable machine-readable `code`, so the bot and the UI can react to a code, not to text.
- **Validation:** every request and response has a declared schema; unknown request properties are rejected. Identifiers are opaque UUIDs and are never used as file names without validation (spec 18).
- **Lifecycle actions** (`start`, `stop`, `restart`, the spec's illustrative routes) set the desired state and are safe to repeat. Long-running work (install, backup, update) returns `202` with an operation resource that reports progress over the event stream.
- **Lists** use cursor pagination with a maximum page size. Request body size and rate limits apply to every route except `/healthz` (below) (spec 18).
- **Unsupported capabilities are reported explicitly** by the capabilities endpoint, and the API answers a request for one with a clear error, never silently ignores it (spec 16).
- **Documentation:** the OpenAPI document is generated from the route schemas, committed under `docs/api/`, and CI fails if the committed copy is stale. The bot's API client (#66) is built from it.
- `GET /healthz` is the one route that is unauthenticated, **exempt from rate limiting** and ahead of session handling, as in the bot. It does no work beyond reporting that the process is up, and returns nothing more.

Authentication, sessions and CSRF are #13's and #28's. The API validates permissions itself on every request (spec 15).

## 9. D6: Real-time updates

**Decision.** **Server-Sent Events** for streams, plain REST for commands: `GET /api/v1/events` (a permission-filtered stream of status changes), a per-server console and log stream, and `POST …/console/input` to send a command.

**Why.** The bot already serves its dashboard and overlay SSE streams through the host's Caddy. Streams reconnect by themselves and can resume from `Last-Event-ID` with a bounded replay buffer, so a console tail survives a dropped connection. Commands as separate authorised requests are easy to permission-check and audit (spec 15 and 18), which matters more than the convenience of one bidirectional socket. The spec allows "WebSockets or another suitable streaming mechanism". The bot's SSE safeguards carry over: a keepalive, a global connection cap, and dropping a client whose unflushed buffer grows past a limit.

**Revisit** if the console needs a true interactive terminal (a pty with resize) or latency that SSE plus POST cannot give. Then add an authenticated WebSocket for that one stream.

## 10. D7: Web UI

**Decision.** A **TypeScript single-page app**, **React** with **Vite**, built to static files and served by the API process (hashed immutable assets, a strict `script-src 'self'` policy, no third-party scripts). It uses **only the public `/api/v1`**. Routing, data-fetching and component libraries are chosen with the Phase 2 UI issues.

**Why.** Spec 2.3 requires the manager UI and the bot to use the same API and server records. A UI that is a pure client of that API makes it impossible for the UI to depend on anything the bot cannot also use, and it forces the API to be complete. A capability-driven interface (spec 3.5) is natural when the UI renders from the capabilities endpoint.

**Not chosen:** server-rendered pages like the bot's. They avoid a build step and a framework, but the pages would read the database directly instead of calling the public API, so the two interfaces could drift. Next.js or Remix would add another Node process to deploy and supervise. **The owner accepted this choice on 2026-12-05** (section 15).

## 11. D8: Persistence (the manager's database)

**Decision.** **SQLite through Node's built-in `node:sqlite`**, opened only by `apps/api`, behind **one small module** (`prepare`, `transaction`, `migrate`) so the driver can be swapped in one place.

- **Settings:** WAL journal, `foreign_keys = ON`, a `busy_timeout`, and `synchronous = FULL` (the data is small, so durability is worth more than speed). All tables are `STRICT`.
- **Migrations:** numbered `.sql` files, each run in one transaction (SQLite DDL is transactional), a SHA-256 checksum recorded per file in a `schema_migrations` table, and startup **fails** if an applied file has changed. This is the bot's pattern, kept because it works. The API is the only process that migrates.
- **Versioned configuration:** each server instance stores its adapter configuration as JSON together with a `config_schema_version`; the adapter validates it against its JSON Schema on read and supplies an upgrade step between versions (spec 17).
- **The supervisor does not use this database.** It must run while the API or database is down, so it keeps its own persistent state, whose form is #12's decision.
- **On the filesystem, not in the database:** worlds, server installs, game logs and backup archives (spec 17). Activity and audit history are in the database, with retention limits so it stays small.
- **Backup of the database itself:** `VACUUM INTO` gives a consistent online copy (verified). Where the copy goes is part of the host's open backup question.

**Why SQLite and not the bot's MySQL.**
1. **Shared fate.** The bot's MySQL is the host's only MySQL server. A separate database on it would still go down with every restart, upgrade or outage of that server, while the spec wants the manager usable with the bot offline.
2. **Nothing to run or secure.** No second set of credentials and no network service; a backup is one file.
3. **The data fits.** Registry, configuration, desired state and audit history, written by one API process.
4. **Simpler tests.** Tests use a real database file with no container, where the bot's database tests need a MySQL service.
5. **No native addon.** `node:sqlite` ships with Node, so there is no install script and no prebuilt binary to fetch on the host.

**Risk and fallback.** `node:sqlite` is a release candidate (section 2), so its API could still change. Mitigation: the single module, a test that exercises the exact features used, and `better-sqlite3` as the ready fallback (its `engines.node` is `>=22`; it is a native addon). Switch if a Node 24.x update changes behaviour we use, or the module regresses in stability.

**Not chosen:** MySQL on the existing server (reasons above; it would be the choice if consistency with the bot mattered more than independence); PostgreSQL (another service to run); an ORM or query builder (an extra dependency and code generation for a small schema).

## 12. D9 to D12: Logs, config, tests, quality, dependencies

**D9. Logs, configuration, secrets.**
- Logs are **pino JSON lines on stdout**, captured by systemd's journal, which is persistent on the host. There is no log file rotation to build, and the units need no writable log directory. The bot's own log files and `winston` are not copied. Audit and activity history go to the database (D8).
- Configuration is **typed and validated at startup** with the same TypeBox schemas. Non-secret settings come from the unit (`EnvironmentFile=`); secrets from systemd credentials (`LoadCredential=`; the host's systemd 259 supports them). No `dotenv`, and no `.env` in a checkout. The bot's habit of failing fast on bad configuration is kept.

**D10. Tests.**
- **Vitest** for everything. API tests use Fastify's `inject()` and a real temporary SQLite file. Supervisor tests run real child processes on Linux (identity checks, rediscovery, detached survival), in `tests/e2e/`. UI tests use Vitest with a DOM test library; a small browser smoke suite is added in Phase 2. Coverage goes to Qlty as the bot's does.
- **Linux only.** The supervisor depends on `/proc` and systemd, so CI does not run a Windows job.

**D11. Lint, CI and docs: what is taken from the bot.**

| From BCUK-Bot-4 | Taken as is | Adapted | Left behind |
|---|---|---|---|
| TypeScript | `strict`, `noUncheckedIndexedAccess` | One compiler, `erasableSyntaxOnly` (D1) | The 6 + 7 pairing and `ts-node` |
| ESLint | Flat config with `typescript-eslint`; `no-floating-promises`, `no-misused-promises`, `no-explicit-any`, `no-console` (use the logger), `switch-exhaustiveness-check`, `complexity` 12, `sonarjs` cognitive complexity 15, `max-params` 5, `max-depth` 3, `max-nested-callbacks` 3, `max-lines-per-function` 80 | Applied to every app and package | Browser-script rules for `public/` |
| Docs | JSDoc on every function (`eslint-plugin-jsdoc`), saying what each parameter and return value is | Also covers `.tsx` | |
| Other checks | `knip` (unused code), a circular-dependency check, Qlty with CodeRabbit | A boundary check for D2's rules | |
| CI | `npm ci` with retries, Node `24.x` with `check-latest`, `persist-credentials: false`, a restored `node_modules`, `permissions: contents: read`, parallel build, type-check, lint and tests | Ubuntu only; plus an OpenAPI-is-current check | The Windows job |
| Packaging | `.npmrc` `engine-strict=true`, a committed lockfile, `npm ci` | Per-app release artifacts (D3) | Building on the host |
| Runtime habits | Unauthenticated `/healthz`, a global SSE cap, fail-fast configuration | | `process.exit` on any uncaught error for the **supervisor** (#12 decides its crash policy); single-instance assumptions for the supervisor and its state |

**D12. Dependencies.** A committed lockfile, `engine-strict`, grouped Dependabot updates, and a preference for dependencies without install scripts (`node:sqlite` removes the main one). A new runtime dependency in `apps/supervisor` needs a reason in its pull request.

## 13. Consequences, risks and alternatives

**Good.** One language and one toolchain. The supervisor's release does not depend on the web or API build. The API and the bot's client share one generated contract. No database server to run, secure or restart. No builds on the production host.

**Costs and risks.**
- `node:sqlite` is a release candidate; mitigated by the single module and a named fallback.
- Fastify and a React SPA differ from the bot's Express and server-rendered pages, so knowledge does not transfer one for one.
- A build step and a framework for the UI, where the bot has none.
- Native type stripping forbids enums, `paths` and similar syntax. TypeScript 6 is not the newest compiler until `typescript-eslint` catches up.
- Everything here is checked against Node 24.22.3. A host upgrade to a new Node major needs the checks in section 2 repeated.

**Alternatives considered and not chosen.** Express 5 (D4); MySQL on the host (D8); `better-sqlite3` as the first choice (kept as the fallback); WebSocket first (D6); server-rendered UI, Next.js or Remix (D7); one package, Turborepo or Nx (D2); the bot's TypeScript 6 + 7 pairing (D1); an ORM (D8); building on the host (D3).

**Revisit when:** `typescript-eslint` supports TypeScript 7; `node:sqlite` leaves release-candidate status or breaks; the console needs an interactive terminal; #12 finds a supervisor requirement Node cannot meet.

## 14. Hand-offs to other issues

| To | What it must settle or build from this ADR |
|---|---|
| #12 supervisor ADR | Local transport and its protocol version; how the supervisor stores its own state, **including the persisted inactivity countdown**; the probe runner, staleness detection and the final recheck; `KillMode` and a **persistent console endpoint** so servers and consoles survive its restarts (host-assessment 8 and 9); the check-then-signal window (no `pidfd` in Node); crash policy; service users and names |
| #13 authentication ADR | Session mechanism and storage, CSRF with a cookie-session SPA, SSO hand-off, administrator recovery (all assume this API and SQLite) |
| #16 adapter contract | Adapter configuration as versioned TypeBox/JSON Schema; the launch definition, graceful-stop data and **player-count probe definition** (a kind from the closed set, its freshness limit) the supervisor receives |
| #61 and #62 inactivity engine and settings | Built in the supervisor, with the API only configuring and displaying it; the spec 12 rules above |
| #17 scaffold | Workspaces, the TypeScript and ESLint configuration above, the boundary check, CI, and a gate proving the dev runner works across workspace imports (native type stripping, with `tsx` as the fallback); the release-artifact mechanism |
| #18 persistence | The database module, the migration runner, `STRICT` table conventions, versioned configuration |
| #27 and #31 | The OpenAPI generator version and error-code catalogue; the SSE event model and replay buffer |
| #66 and #69 | The bot's client built from the OpenAPI document; the Caddy site for the manager and delivery of release artifacts to the host |

## 15. Owner acceptance

On 2026-12-05 the repo owner accepted all six of these choices as written, with no changes. They were the choices most open to preference (6 is an architectural point rather than a preference):

1. **D4:** Fastify with TypeBox, instead of the bot's Express.
2. **D7:** a React and Vite single-page app that uses only the public API, instead of server-rendered pages.
3. **D8:** SQLite via `node:sqlite` with `better-sqlite3` as the fallback, instead of MySQL on the existing server.
4. **D1:** TypeScript 6.0.x only, instead of mirroring the bot's 6 + 7 pairing.
5. **D11:** JSDoc on every function, as in the bot, for new code.
6. **Inactivity checks in the supervisor** (section 5): the supervisor runs the countdown and a closed set of generic probe kinds, so inactivity checks continue while the API is down as spec 5 requires. The alternative is to relax that spec requirement.

Following acceptance: #11 closes when the PR that adds this ADR merges (it carries `Closes #11`), and issues #17, #18, #27, #31, #66 and #69 get a dated recheck note against this ADR.
