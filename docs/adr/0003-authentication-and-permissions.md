# ADR 0003: Authentication, permissions and administrator recovery

- **Status:** **Accepted** by the repo owner on 2026-12-14, who asked for it to be accepted after a review, including the four choices in section 15. (Proposed earlier the same day.)
- **Date:** 2026-12-14
- **Issue:** [#13](https://github.com/Battle-Cattle/BCUK-Game-Server-Manager/issues/13) (part 5 of 8 of #1)
- **Inputs:** [`docs/spec.md`](../spec.md) sections 2, 13 to 16 and 18; [`bot-assessment.md`](../phase-0/bot-assessment.md) section 4 (BCUK-Bot-4 `1b5555b`); [ADR 0001](0001-stack-and-repository-layout.md) (Fastify, SQLite, SSE, systemd credentials); [ADR 0002](0002-process-supervisor.md) (the supervisor's local interface).
- **Decides:** how a person signs in, how the manager decides what they may do, the permission model, sessions, CSRF and streams, the bot's service credential, administrator recovery, and what "usable with the bot offline" means.
- **Does not decide:** the bot-side endpoints themselves (Phase 6, #65 and #66, and only with the owner's say-so), the API route list (#27), the audit event catalogue (#21), or the UI.

## 1. Context

Spec 15 asks for BCUK to stay the primary identity provider, a documented trust integration, a direct-visit login, **permissions validated by the manager on every request**, per-server permissions, a **recovery method that works when the bot is down**, no trust in browser-supplied identity, and no long-lived credential in frontend code. Spec 13 says the manager must stay usable with the bot offline, "subject to its configured authentication provider being available".

The bot assessment fixes the starting point:

- Sign-in at the bot is Discord OAuth2 (`identify`) or a passkey, for a **whitelisted** user only. Roles are an `AccessLevel` (0 User, 1 Mod, 2 Manager, 3 Admin) **per guild**, plus a global `is_owner`.
- The bot's session is a signed id into the **bot's** MySQL, so the manager cannot validate it (the manager must not touch the bot's database).
- The bot re-reads membership on every request, so revocation there is immediate.
- Nothing about the bot may be changed without the owner's say-so, so every bot-side piece here is a requirement for Phase 6, not a change.

## 2. Decisions at a glance

| # | Decision | Chosen | Main alternative not chosen |
|---|---|---|---|
| A1 | Sign-in | The bot is the identity provider: an **authorization-code flow with PKCE** (a short-lived, single-use hand-off code); the manager exchanges it server to server | The manager runs its own Discord OAuth app and user table |
| A2 | Roles | The manager keeps a **role snapshot** per session, refreshed from the bot, and combines it with its own **per-server grants** | Ask the bot on every request |
| A3 | Which guild | **One configured guild**; the bot's `is_owner` counts as Admin | The highest level in any guild |
| A4 | Permissions | Five permissions (`view`, `console`, `operate`, `configure`, `administer`) per server, plus a global scope; a deny-by-default check on every route | Roles checked in route handlers ad hoc |
| A5 | Sessions and CSRF | Server-side sessions, an opaque `__Host-` cookie, `SameSite=Lax`, a per-session CSRF token header **and** an `Origin` check | Stateless signed tokens |
| A6 | Streams | SSE authorised on connect and again whenever the session or its permissions change; no token in a URL | A WebSocket first |
| A7 | The bot's credential | A **service credential** on a **separate loopback listener**, with a permission ceiling of `view`, `console`, `operate`; two secrets valid at once for rotation | One shared secret on the public route |
| A8 | Recovery | A **local command** run on the host that issues a single-use, 10-minute admin login link; no standing password | A local admin account with a password |
| A9 | Bot offline | Existing sessions keep working; after a **15-minute grace**, changes are refused and reads continue; new bot sign-ins wait; recovery always works | Sessions work unchanged until they expire |

## 3. A1: Signing in through the bot

**Decision.** The bot is the identity provider using an OAuth-style **authorization-code flow with PKCE**. Nothing about a person's role ever passes through the browser.

1. A browser without a session asks for any manager page. The manager first checks that the bot is reachable (a probe with a 2-second timeout, cached for 10 seconds); if it is not, the manager shows **its own** "sign-in is unavailable because BCUK is not responding" page, with a pointer to administrator recovery, and does not redirect. Otherwise it starts a login: it stores a random `state` and a PKCE `code_verifier` in a short-lived (10-minute) pre-login cookie (`__Host-gsm_login`, `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, cleared on callback) and redirects to the bot's authorize endpoint with `client_id`, `state` and `code_challenge`.
2. The bot signs the person in by its own methods (Discord OAuth or passkey), enforces its whitelist, and redirects back to the manager's callback with a single-use `code` and the same `state`. The bot accepts **only one registered `redirect_uri`**, never one the caller supplies.
3. The callback checks `state` against the pre-login cookie, then the manager's **server** calls the bot's exchange endpoint with the `code`, the `code_verifier` and the **manager's client secret**. That is a second, opposite-direction credential: the manager holds it as a systemd credential (ADR 0001) and the bot holds only its hash, so it is separate from the bot-to-manager service credential of A7. The bot-side requirement is part of the Phase 6 hand-off (#65). The bot answers `{ discordId, displayName, accessLevel, isOwner }` for the **configured guild** (A3). The code lives 60 seconds and works once.
4. The manager creates its own session (A5) and redirects to a `returnTo` path. A sign-in that resolves to level 0, not owner and no grants is **refused** under the same rule as a refresh (A2), so no empty session is created. `returnTo` must be a same-origin path from an allow-list pattern; anything else becomes `/`.

**Why a code and not a signed token in the redirect.** A token that carries the role would put the role in a URL, in browser history and in logs, and the manager would have to trust a value that passed through the browser. With a code, the browser carries only an opaque, single-use, 60-second value that is useless without the verifier and the service credential. This is what the spec means by not trusting browser-supplied identity.

**Direct visits and the bot's own links.** Both start at step 1. A person already signed in to the bot passes through step 2 with no prompt.

**Bot-side requirement (Phase 6, #65).** The bot needs an authorize endpoint, an exchange endpoint and a membership lookup (A2). These are new bot routes, built only with the owner's say-so; until they exist the manager can be built and tested against a fake provider behind the same interface (the contract is in `packages/contract`). If the owner declines bot changes, A1 falls back to the manager's own Discord OAuth app and role table, which loses the shared role model; that is a new ADR, not a quiet fallback.

## 4. A2 and A3: Roles and the guild rule

- The manager config names **one guild id**. The `accessLevel` the bot returns is that guild's level for the person, and **`isOwner` is treated as Admin** (as it is at the bot).
- The session stores a **snapshot**: `discordId`, `displayName`, `accessLevel`, `isOwner`, `fetchedAt`. The manager stores no password and no Discord token, and has no user table beyond the Discord id that grants (A4) and audit records refer to.
- **Refresh.** The snapshot is refreshed from the bot's membership lookup **lazily**: when a request arrives and `fetchedAt` is older than **5 minutes** (concurrent requests share one refresh). The owner override is applied first (`isOwner` means Admin whatever the level). A refresh that shows the person is gone, or **not an owner, level 0 and with no grants**, **ends the session** at once. A changed level replaces the snapshot.
- **Why not ask the bot on every request.** It would tie every manager request to the bot being up, which spec 13 rules out, and it would double the bot's load. A 5-minute bound on a stale role is the price; the bot can shorten it by revoking sessions (A7).

## 5. A4: The permission model

Five permissions, each held **per server** (a **global** scope covers things that belong to no server):

| Permission | Lets a person |
|---|---|
| `view` | See the server, its status, players, logs and history |
| `console` | Read the live console **and send commands** (kept apart from `view` because a game command can do real harm in the game) |
| `operate` | Start, stop and restart (graceful) |
| `configure` | Change settings, mods, plugins, schedules and inactivity settings |
| `administer` | Everything above, plus restore a backup, delete the server, request and confirm **forced termination**, and manage that server's grants |

No permission implies another with two exceptions: `administer` includes all of them, and **any** permission on a server includes `view` of it (see the per-server grants paragraph below). **Global actions** (add or import a server, supervisor and manager health detail, the audit log, role-mapping and grant management across servers) need the global `administer`, which only Admin and owner hold by default.

**Baseline from the bot's level** (the default table, stored in the manager's database and editable by a global administrator, so a change is a setting and not a release):

| Bot level | Default on every server |
|---|---|
| 0 User | none |
| 1 Mod | `view` |
| 2 Manager | `view`, `console`, `operate`, `configure` |
| 3 Admin, or `isOwner` | all five, and the global scope |

**Per-server grants** add permissions for one Discord id on one server, held in the manager's database. They can only **add**; nothing removes a permission a level provides. **Holding any permission on a server includes `view` of it**, so a grant of `operate` alone still lets the person see that server (otherwise the `404` below would make the grant useless). A level-0 user with a grant can sign in (the bot's whitelist still applies) and sees only the servers they hold a grant on.

**Enforcement.**
- **Every route declares the permission it needs, `public` or `service-only`** in its schema metadata (ADR 0001 D4). `service-only` is a closed listed set like `public` (today only the revocation hook, `DELETE /api/v1/auth/sessions`): the route needs an authenticated service principal on the service listener, is refused on the public listener, and is audited. A route with none of the three **fails startup**, and a test lists every registered route and fails if one is undeclared. That makes the default deny.
- **`public` is a closed, listed set** that needs no session because it creates one or reveals nothing: `GET /healthz`, the login start, the login callback, the recovery page and its redemption, the manager's own "sign-in is unavailable" page, the **static files those pages need** (the built script and stylesheet under one fixed `/assets/` prefix, read-only `GET`, no data and no API), and `GET /api/v1/auth/session` (which answers that there is no session). Each `public` route names the check it uses instead (login callback: `state` and PKCE; recovery redemption: the token and the `Origin` check; all of them: the rate limits of section 6). The static-file exception covers only that prefix; every `/api/` route stays default deny. A test holds the lists of `public` and `service-only` routes, so adding one is a visible change to that test and to this ADR.
- The check is a single function `can(principal, permission, serverId)` that reads the session snapshot and the **current** grants, so a grant change applies on the next request with no logout. Request bodies, query strings and headers from a browser never carry an identity, a role or a permission.
- A request for a server the person cannot `view` answers as though it did not exist (`404`), so the manager does not reveal which servers exist.
- The `actor` the manager sends to the supervisor (ADR 0002) is taken from the session, never from the request.

## 6. A5: Sessions and CSRF

- **Server-side sessions** in the manager's SQLite. The cookie holds only a random 256-bit id; the database stores its **SHA-256 hash**, so a database leak does not yield usable cookies.
- **Cookie:** `__Host-gsm_session`, `Secure`, `HttpOnly`, `Path=/`, no `Domain`, `SameSite=Lax`. HTTPS only, behind Caddy, which also sets HSTS. `Lax` is used because the return from the bot is a cross-site top-level navigation.
- **Lifetime:** 24 hours of idle time (renewed only by top-level navigations and non-stream API requests, so an open stream does not keep a session alive), **at most 7 days** (the bot's values), and the id is renewed at sign-in (against fixation). A global administrator can end one person's sessions or all sessions; so can the recovery command (A8).
- **CSRF.** Every unsafe method (`POST`, `PUT`, `PATCH`, `DELETE`) must carry (a) an `X-CSRF-Token` header equal to the token bound to the session, which the SPA reads from `GET /api/v1/auth/session` into memory, never into storage, **and** (b) an `Origin` header equal to the manager's configured origin. A missing or different `Origin`, or a bad token, is refused. `GET` handlers never change state, with **one narrow exception: the login callback** (A1), a `GET` that creates a session. It is protected instead by the single-use `state` value bound to the browser that started the login and by PKCE, so a forged callback is refused. **The other exception is recovery redemption** (A8), which runs before any session exists and so has no session-bound token: it is exempt from the token, **keeps the `Origin` check**, and is protected by the single-use 256-bit recovery token in its body, which a cross-site attacker cannot know, plus the rate limits below. **Service-listener requests** carry no cookie and so no session token: they are not subject to the browser rules above and are protected by the bearer credential and the loopback-only listener (A7); the browser rules are unchanged on the public listener.
- **Rate limits** on the callback and recovery endpoints (the bot rate-limits its own exchange endpoint), per client IP, with a stricter cap on failures.
- **Clickjacking and scripts:** `frame-ancestors 'none'` and the strict `script-src 'self'` policy of ADR 0001 D7.

## 7. A6: Authenticated streams

The event and console streams are SSE (ADR 0001 D6): a `GET` carrying the session cookie. A same-origin `EventSource` request may carry no `Origin` header, so the check for streams differs from the one for unsafe methods: a request whose `Origin` is **present and not the manager's origin is refused**, and one with **no `Origin`** needs `Sec-Fetch-Site: same-origin`; a request with neither is refused. There is **no token in any URL**.

- The stream is authorised **at connect** and filtered to the servers the person can `view`; the console stream needs `console` for that server.
- The server **closes a stream** when the session ends, expires, or the person loses the permission, which the grant and refresh code report to a registry of open streams. An SSE client then reconnects and is refused.
- **A stream that sends no requests is still revalidated.** Every **60 seconds** the registry runs the lazy refresh (A2) for each session with an open stream and re-evaluates the permission, so access ends within about **6 minutes** of a bot-side revocation even if the bot never calls the revocation hook, and at once if it does. Recovery sessions are exempt from this refresh and are bound only by their 1-hour expiry. That bound holds while the bot is reachable; during a bot outage the refresh cannot learn of the revocation, reads continue (A9) and an open stream may stay open until the outage ends or the session's own limits are reached.
- **Spec 15 says "authenticated WebSockets".** SSE meets its purpose (an authenticated real-time stream) and the spec allows "another suitable streaming mechanism". If a WebSocket is ever added (ADR 0001 revisit), it must use the session cookie, check `Origin` during the upgrade and run the same close-on-revocation registry.

## 8. A7: The bot's service credential

The bot's backend calls the manager's API (BCUK-Bot-4 section, spec 14). It is a **separate principal** from any person.

- **A separate listener.** The manager serves the same API on two loopback listeners. The **public listener** (what Caddy proxies for the manager's subdomain) accepts only sessions and **rejects any service credential**. The **service listener** (`127.0.0.1` on its own port, never in Caddy) accepts only the service credential and rejects cookies. A leaked secret is useless from outside the host.
- **Credential.** `Authorization: Bearer <keyId>.<secret>`, the secret 256 random bits. The manager stores only a **SHA-256 hash** per key, in a table of its own database (`service_key`: key id, hash, created, revoked, last used), and compares in constant time. Keys are added, listed and revoked with `gsm-admin service-keys` (A8), which needs the host's administrator access and prints a new secret once. Because the hashes are in the database and checked on **every service request**, adding or revoking a key takes effect at once with **no restart**. The bot keeps the secret in its own secret configuration. The secret is **never sent to a browser**, and the bot's pages never contain it.
- **Rotation.** Two keys can be valid at once. Rotating: `gsm-admin service-keys add`, deploy the new secret to the bot, confirm from the last-used time per key that the old key is unused, then `gsm-admin service-keys revoke <keyId>`. Rotation is at least yearly and on any suspicion of exposure, and needs no restart of the manager. `gsm-admin service-keys revoke --all` invalidates every key on the next request.
- **Acting for a person.** The bot sends `X-Acting-User` (the Discord id) and `X-Acting-Level` (the **effective** level it holds for that person in the **configured guild** (A3), the only guild the manager accepts the header for; with the bot's **global** `is_owner` (the same flag as A3) sent as Admin, or `X-Acting-Owner: true`, so an owner at guild level 0 gets what a browser sign-in would give). The manager **accepts these only on the service listener from the authenticated service principal**, then computes permissions as in A4, so grants and the baseline apply as for a browser. This is the one place the manager takes a role from another system, and only from the system it already trusts as identity provider.
- **Permission ceiling.** Through the service path the most a person can do is `view`, `console` and `operate`, the things spec 14 gives the bot. **`configure`, `administer` and forced termination are refused there**; they need the manager's own interface. A stolen service credential therefore cannot delete a server, restore a backup or change grants.
- **Revocation hook.** The service listener also takes `DELETE /api/v1/auth/sessions?discordId=…`, so the bot can end a person's manager sessions the moment it revokes them (the bot's "sign out other sessions" or a removed member), without waiting for the 5-minute refresh. Optional for the bot to use.
- **Blast radius, stated.** A compromised bot can act as any person up to `operate`, read `console` and send console commands. The audit log records `actor`, `via=bot` and the key id, so it is visible and bounded, not prevented. **This bound holds against a leaked credential only.** A compromise of the bot's host account can run `gsm-admin` and is not bounded (section 13); restricting that account's sudo or making `gsm-admin` root-only is host open item 2.
- The **supervisor's** bearer secret (ADR 0002) is a different credential, held only by the manager. No person and no bot request reaches the supervisor except through the manager's authorised API.

## 9. A8: Administrator recovery

**Decision.** A **local command**, `gsm-admin recover`, shipped with the manager and run **on the host** by someone who can run it as the manager's service user (so it needs the host's own administrator access, over SSH):

1. It writes a recovery record to the manager's database: a random 256-bit token (stored **hashed**), an expiry of **10 minutes**, single use.
2. It prints a one-time URL, `https://<manager origin>/auth/recover#<token>`. The token is in the **fragment**, so it never reaches Caddy's logs or the server's access log; the page's script posts it to the manager.
3. Redeeming it creates a **recovery administrator session**: all permissions in every scope, **1 hour** long, no bot refresh and no dependency on the bot, a permanent banner in the UI, and a fixed audit identity (`recovery`). It cannot outlast an hour; the command is run again.

The same tool has `gsm-admin sessions revoke --all` and `gsm-admin service-keys add|list|revoke`, for a suspected compromise and for rotation (A7).

**Always available, always loud.** Recovery works whether the bot is up or not (so there is one path to test, not two). Issuing and redeeming are both audited, and the UI shows the banner. It does not work when the manager's database is down: that is a host operation, not an application one.

**Why not a local password account.** A standing password and its second factor are something to leak, store, reset and test, and the sign-in form for it would be reachable from the internet. Host access (SSH as an administrator) is the stronger factor the owner already protects, and it is what the manager's own files rely on. The cost: recovery needs a shell on the host. The host has passwordless sudo for its admin user (host assessment 3 and open item 2), so this costs the owner nothing new.

## 10. A9: What "usable with the bot offline" means

| Situation | Behaviour |
|---|---|
| Bot down, person already signed in, snapshot fresher than **15 minutes** | Everything their last-known permissions allow, unchanged |
| Bot down, snapshot older than 15 minutes (a refresh failed for that long) | **Reads continue** (`view`, and console reading); **every change is refused** with the problem code `auth_provider_unavailable`, including start, stop, restart, console input and configuration |
| Bot down, a new sign-in | The manager's own "sign-in is unavailable" page, shown before any redirect (section 3); if the bot fails during the code exchange, the manager shows the same page; if it fails after the redirect but before the browser returns to the callback, the browser's own error page appears and the manager cannot replace it |
| Recovery administrator | Unaffected (A8) |
| Bot comes back | The next request refreshes the snapshot and normal behaviour resumes with no re-sign-in |
| Supervisor, game servers, inactivity shutdowns, scheduled backups | Unaffected; they never needed the bot or a person (ADR 0002) |

The 15 minutes and the 5-minute refresh are settings. A **bot-side revocation** ends sessions through the hook in A7 or at the next successful refresh, whichever comes first.

## 11. Audit

Every authentication and authorisation event is written to the manager's audit log (#21): sign-in and failure, sign-out, session ended by the refresh or by a revocation, a request **denied for lack of permission** (rate-limited so an attacker cannot fill the log), grant and mapping changes, service key use and rotation, recovery issue and redemption. Each record has the actor type (`user`, `service`, `recovery`, `system`), the Discord id or key id, `via` (`browser` or `bot`), the server, the action, the outcome and a request id. **No secret, token, cookie or code is ever logged**, and the problem+json error bodies carry no more than a code and a message.

## 12. Validation

| Area | Test | Pass |
|---|---|---|
| Login flow | Fake provider: a callback with a wrong `state`, a wrong verifier, an expired code, a reused code and an unregistered `redirect_uri` | Each refused; the session is never created |
| Open redirect | `returnTo` of another origin, a protocol-relative URL and a `javascript:` URL | Replaced by `/` |
| Role never from the browser | A browser request carrying `X-Acting-User` or a role in the body, query or headers | Ignored on the public listener; the service headers are rejected there |
| Deny by default | Enumerate every registered route | A route with none of a permission, `public` or `service-only` fails startup and the test; the `public` and `service-only` sets equal the listed ones |
| Grant implies view | Grant only `operate` to a level-0 person | They can see that server and nothing else |
| Owner at level 0 | Fake provider returns `isOwner` with level 0 and no grants, on sign-in and on refresh | Session kept as Admin |
| Permission matrix | Each level, each grant and each permission against each route and server | Matches section 5, including `404` for an unviewable server |
| Grant change | Add and remove a grant with a live session and a live stream | Applies on the next request; the stream closes on removal |
| CSRF | An unsafe request with a missing or wrong token, with a foreign `Origin`, with no `Origin` | Refused; the same request by the SPA succeeds |
| Cookie flags | Inspect the `Set-Cookie` of the session and the pre-login cookie | `__Host-`, `Secure`, `HttpOnly`, `SameSite=Lax`, no `Domain` |
| Session lifetime | Idle for 24 hours, run past 7 days, sign in twice, hold an open stream | Expiry at both limits; a new id at each sign-in; the stream does not renew idle time |
| Level 0, no grants | First sign-in by a level-0, non-owner person with no grants | Refused, no session |
| Session storage | Read the database | Only a hash of each session id |
| Stream auth | Connect without a session, with a foreign `Origin`, with no `Origin` and no `Sec-Fetch-Site`, without `console` for the console stream; end the session while connected | Refused, or closed at once; a same-origin browser stream with no `Origin` connects |
| Idle stream | Revoke at the fake provider and send no requests on an open stream, without calling the hook | The stream closes within about 6 minutes |
| Service listener | A cookie on the service listener; a service credential on the public listener; `X-Acting-*` with no or a bad credential; a service `POST` without a CSRF token or `Origin` | The first three refused; the `POST` accepted on the service listener and refused on the public one |
| Acting owner | Service request with `X-Acting-Owner: true` for a level-0 person | Admin permissions, still capped at `view`, `console` and `operate` |
| Recovery session | Open stream on a recovery session over 60 seconds, bot down | No bot refresh; the session lasts until its 1-hour expiry |
| Ceiling | The service principal asks for `configure`, `administer` and forced termination | Refused with a permission error and audited |
| Rotation | Two keys valid at once, revoke the first, use it; `revoke --all` | Old key refused on the next request with no restart; last-used time recorded |
| Offline grace | Refresh the snapshot, then stop the fake provider; request at 14 and at 16 minutes after that refresh | Allowed at 14; changes refused at 16, reads still allowed |
| Revocation | Fake provider reports the person gone, on refresh; and a service call to `DELETE /api/v1/auth/sessions` (also refused on the public listener) | Session ended at once |
| Recovery | Issue, redeem, redeem again, redeem after 10 minutes, redeem with the bot down, redeem with a foreign `Origin` | First works; the rest refused; works offline; audit has both events; the token is not in any log |
| Offline sign-in | Stop the fake provider and start a login | The manager's own page, no redirect |
| Secrets in logs | Run the suite with debug logging | No secret, token, code or cookie in any output |

## 13. Consequences, risks and alternatives

**Good.** The manager holds no Discord credentials and no passwords. A role never travels through a browser. Revocation at the bot reaches the manager within minutes or at once. The manager keeps working during a bot outage within a bounded, stated degradation. Recovery has one path.

**Costs and risks.**
- **Bot changes are required** (an authorize endpoint, an exchange endpoint, a membership lookup, a revocation call to use). They are Phase 6 work and wait for the owner's say-so, so the manager's Phase 2 work runs against a fake provider.
- A role can be **up to 5 minutes stale** (15 when the bot is down) before changes are refused.
- The bot, if compromised, can act as any person up to `operate`. Bounded and audited, not prevented.
- Recovery needs host access, and the manager and the bot's admin share that account on this host.
- Two listeners and the route-metadata check are additional machinery for the API foundation (#27).

**Alternatives considered and not chosen.** The manager's own Discord OAuth app and role table (loses the shared role model; kept as the stated fallback if the owner declines bot changes); a role-check API called on every request (ties every request to the bot); signed tokens carrying roles in the redirect (the role passes through the browser); stateless JWT sessions (no immediate revocation); a local admin password with a second factor (a standing secret and a public form); a WebSocket first (ADR 0001 D6).

**Revisit when:** the bot's identity model changes (for example a move away from Discord OAuth); the bot is split from the manager's host (the loopback service listener needs a network credential then); a second guild needs game-server access; or the manager gets users who are not in the bot.

## 14. Hand-offs to other issues

| To | What it must settle or build from this ADR |
|---|---|
| #27 API foundation | Route metadata for the required permission and the startup check; two listeners; the problem codes `auth_provider_unavailable`, `forbidden` and `csrf_failed` |
| #28 authentication, sessions, CSRF and recovery login | The flow in A1, sessions and cookies (A5), the service credential and its rotation (A7), `gsm-admin recover` and its siblings (A8), the fake provider |
| #29 per-server permissions | The model, the default table, grants, `can()` and the deny-by-default test (A4) |
| #31 status stream and #33 console | Authorisation at connect, close-on-revocation, no token in a URL (A6) |
| #32 lifecycle | `administer` for forced termination, and the service ceiling |
| #21 audit | The auth events and fields in section 11 |
| #18 persistence | Tables for sessions (hashed id), grants, the permission mapping, `service_key` (hashes), recovery tokens |
| #17 scaffold and #69 deployment | The configured guild id, the manager origin, the second listener's port, the manager's client secret as a systemd credential, the Caddy site for the public listener only |
| #65, #66 (bot, Phase 6) | The bot's authorize, exchange and membership endpoints, the session-revocation call, the bot's client, the key held in its own secrets, and the manager client secret's hash for the exchange |
| #73 hardening | The permission and offline tests from section 12 on a real host |

## 15. Owner choices

The repo owner made these choices on 2026-12-14. They were the ones most open to preference:

1. **A1:** the bot as identity provider through a hand-off code, instead of the manager's own Discord OAuth app or a bot role-check API.
2. **A3:** one configured guild governs game servers, instead of the highest level in any guild.
3. **A8:** recovery by a local command issuing a single-use admin login link, instead of a local password account.
4. **A9:** existing sessions keep working with a 15-minute grace and new bot sign-ins wait, instead of sessions working unchanged until they expire.

The rest (the default permission table in section 5, the 5-minute refresh, the service ceiling, the two listeners) were proposed with the ADR and are accepted with it. #13 closes when the PR that adds this ADR merges (it carries `Closes #13`), and #17, #18, #21, #27, #28, #29, #31, #32, #33, #65, #66, #69 and #73 get a dated recheck note against this ADR.
