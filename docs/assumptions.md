# Assumptions and decisions log

Every assumption, deviation and added dependency is recorded here with its reason. Newest milestone last.
"Decided" means the project owner ruled on it in the build conversation; "Assumed" means the build chose the
safer, more auditable option and it can be changed.

## Sources

| # | Item | Status |
|---|---|---|
| S1 | The addendum was supplied only as a PDF. It is committed as `docs/winfield-backend-security-addendum.pdf`; the master prompt refers to a `.md` of the same name, which was never supplied. | Assumed; supply the `.md` if one exists |
| S2 | `database/` is a byte-for-byte copy of `winfield-database/` from the supplied zip. Checksums are in `infra/database-baseline.sha256` (outside `database/` so the folder is never edited). `pnpm check:db-baseline` and CI fail on any change to a baseline file or any unexpected file. New files are allowed only as `database/NNN_*.sql` (NNN ≥ 007) or new files under `database/tests/`. | Decided |
| S3 | The baseline `run_all.sh` and `run_tests.py` stay untouched; `pnpm db:test` will call them (M1). The 007+ suites run as additional files after it. | Decided |
| S4 | Repository name is `winfarmapp` (the setup guide says `winfield`). | Decided |
| S5 | Addendum says 002 has 34 tables; it has 30, plus 3 in 006 (33). No behavioural impact. | Noted |
| S6 | Addendum §C.1 and the readiness review mention a four-way concurrent-write test; `run_tests.py` has no concurrency test. One will be added as a new test file in M1. | Planned (M1) |

## Configuration names

Secrets in `.env.example` match setup guide Part 6.3 exactly. These **non-secret** names were added by the build
(approved in principle; each listed with a dummy value in `.env.example`):

| Name | Why |
|---|---|
| `NODE_ENV`, `LOG_LEVEL` | Standard runtime mode and log verbosity |
| `API_PORT` (4000), `INGEST_PORT` (4100), `WORKER_HEALTH_PORT` (4200), `CONSOLE_PORT` (3000) | Listening ports; console defaults to 3000 as the guide (Part 5) expects |
| `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | Needed for any S3-compatible store that is not AWS (local and some hosts) |
| `CLAMAV_HOST`, `CLAMAV_PORT` | Malware scanner used by the worker from M5 |

`DATABASE_URL_READONLY` is **not** added: no service uses `app_readonly` yet. Will be proposed if analytics needs it.

## Infrastructure (local)

| # | Item | Status |
|---|---|---|
| I1 | `compose.yaml` lives at the repository root (not `infra/`) because the setup guide's command is a plain `docker compose up -d` from the root. | Assumed |
| I2 | Images pinned by tag **and** digest: `postgres:16.16-alpine`, `redis:7.4.12-alpine`. Ports bind to 127.0.0.1 only. | Assumed |
| I3 | Local Postgres superuser password is the fixed dummy `local-dev-only`; locally the superuser is the migration owner. Never used outside local/CI. | Assumed |
| I4 | **S3-compatible store not yet in compose.** MinIO no longer publishes images on Docker Hub (`minio/minio` returns "repository does not exist"), and `quay.io` is blocked from the build environment, so no MinIO image could be pulled or verified. **Ruling: S3 stays out of compose until M5; the unmaintained quay.io MinIO image must not be used. At M5, 2–3 maintained candidates (licence, image source, digest verification) go to the owner to choose.** `S3_*` names stay in `.env.example`. | Decided |
| I5 | ClamAV is added to compose in M5 (when the scan job exists), not M0. | Assumed |
| I6 | Redis 7.4 chosen over 8.x to stay on the long-used BullMQ-tested line; production uses the host's managed Redis. | Assumed |

## Tooling and code layout

| # | Item | Status |
|---|---|---|
| T1 | TypeScript **6.0.3**, not 7.0.2: `typescript-eslint` 8.73 supports only `typescript < 6.1`. | Assumed |
| T2 | React **19.3.0** across the monorepo: Expo SDK 58 pins it; Next 16 accepts it. One React version avoids duplicate-React bugs. | Assumed |
| T3 | `@types/node` 22.x to match the Node 22 runtime (`.nvmrc`, `engines`). | Assumed |
| T4 | NestJS 12 is ESM-only, so every package and service is ESM (`"type": "module"`). | Assumed |
| T5 | Workspace packages compile to `dist/`; root `typecheck`, `test` and `dev` build `packages/*` first. No turbo/nx. | Assumed |
| T6 | `packages/ui` (optional in addendum §B) is not created until a shared component exists. | Assumed |
| T7 | Purity of `packages/rules` is enforced by ESLint: no Node/DB/Redis imports, no `process`, `fetch`, timers, `crypto`, `Date.now()`, `new Date()` without arguments, `Math.random()`, `performance.now()`. Verified by a probe file (5 errors raised, then deleted). | Assumed |
| T8 | Root stubs (`db:migrate`, `db:test`, `e2e`, `bootstrap:admin`) exit **1** with "not implemented yet (arrives in Mx)" so a stub can never look like a pass. | Assumed |
| T9 | Mobile `bundleIdentifier`/`package` are not set: setup guide Part 1 #8 says this cannot be changed after publishing and is a Winfield decision. | Open (needed before M12 EAS config) |
| T10 | CodeQL is not used: code scanning on private repositories needs GitHub Code Security (paid). Semgrep OSS + gitleaks are used instead. | Decided (default) |
| T11 | gitleaks runs from its published container in CI, not `gitleaks-action` (which needs a paid licence for organisations). | Assumed |
| T12 | Semgrep excludes `docs/` and `database/` (supplied, unmodifiable files); everything we write is scanned. | Assumed |
| T13 | GitHub Actions are pinned to full commit SHAs (checkout v7.0.1, setup-node v7.1.0, pnpm/action-setup v6.1.1). | Assumed |
| T14 | CI fails on `pnpm audit --audit-level high`. Dependabot covers npm, GitHub Actions and docker-compose images weekly, with a 7-day `cooldown`. | Decided |
| T15 | Supply-chain settings (added after Semgrep's first CI run flagged their absence, 7 blocking findings): `pnpm-workspace.yaml` sets `minimumReleaseAge: 10080` (no version younger than 7 days), `trustPolicy: no-downgrade` (refuse a version with weaker publish-trust evidence than an earlier one) and `blockExoticSubdeps: true` (transitive deps only from the registry); `.npmrc` sets `min-release-age=7`. The lockfile was re-resolved from scratch under these rules: 708 packages, **0 younger than 7 days** (checked against registry publish times). | Assumed (Semgrep rule) |
| T16 | **Trust-policy exemption, version-exact: `undici-types@6.21.0`.** Required by every `@types/node` 22.x (`~6.21.0`). Evidence: published 2024-11-13 by `matteo.collina` (Undici lead maintainer) before the project adopted npm provenance; pnpm compares by publish date, and later-published versions on other release lines carry provenance, so this older release looks like a "downgrade". Not a takeover signal. Removing the exemption means leaving Node 22 type definitions. **Owner-approved 2026-12-01**, exact version only, commented in `pnpm-workspace.yaml`. Remove when `@types/node` moves to a line that doesn't need it. **Re-check at M7** with the minimatch advisory. | Decided |
| T18 | Dependabot ignores **major** updates of the `postgres` and `redis` compose images and `@types/node` (PostgreSQL 16 and Node 22 are decided; Redis stays on its pinned major line). Minor/patch updates still come through. Dependabot PRs #2, #3, #5 were closed for these reasons (owner decision 2026-12-01). | Decided |
| T17 | **Urgent updates vs the 7-day minimum.** `minimumReleaseAgeExclude` is used only with the owner's prior approval, each time. The request names the exact package and patched version, the advisory ID and severity, and the version's publish date and publisher. Each approved use is recorded here with a removal condition. `minimumReleaseAge` itself is never lowered. Current exclusions: **none**. | Decided |

## Dependencies added (M0)

Every version is pinned exactly (`save-exact=true`); `pnpm-lock.yaml` is committed. Direct pins are the newest version at least 7 days old (T15); eslint, typescript-eslint, vitest, expo and NestJS were each moved back one patch release for this. Each name was checked on the
npm registry for the official repository URL and package age before adding (typosquat check). pnpm 10 blocks
dependency install scripts by default; after install **no installed package declares a preinstall/install/postinstall
script**, so none was allowed to run.

| Package | Version | Where | Why | Approval |
|---|---|---|---|---|
| typescript | 6.0.3 | root dev | Language (addendum §B) | Stack + named |
| @types/node | 22.20.5 | root dev | Node type definitions | Named |
| eslint | 10.14.0 | root dev | Lint | Approved list |
| @eslint/js, typescript-eslint, eslint-config-prettier, globals | 10.0.1, 8.72.2, 10.1.8, 17.14.0 | root dev | ESLint for TypeScript, Prettier compatibility, environment globals | Named |
| prettier | 3.10.1 | root dev | Formatting | Approved list |
| vitest | 5.1.0 | root dev | Unit tests | Approved list |
| @nestjs/common, @nestjs/core, @nestjs/platform-fastify | 12.5.0 | api | API framework (NestJS on Fastify) | Stack |
| reflect-metadata, rxjs | 0.2.2, 7.8.2 | api | Required peers of NestJS | Named |
| fastify | 5.12.8 | ingest | Ingest service (addendum §B) | Stack |
| zod | 4.6.7 | shared, api | Validation (addendum §B) | Stack |
| next, react, react-dom | 16.4.6, 19.3.0, 19.3.0 | console | Web console (addendum §B) | Stack |
| @types/react, @types/react-dom | 19.3.0 | console, mobile | React type definitions | Stack (TypeScript) |
| expo, react-native | 58.0.25, 0.88.1 | mobile | Mobile app (addendum §B); versions from Expo's own `bundledNativeModules.json` | Stack |

Notable transitive dependency: `noxcturnal` (0.1.13 after re-resolution) comes from `@expo/metro-config` (repository `github.com/expo/noxcturnal`,
Expo maintainer). Checked because the name was unfamiliar; legitimate.

Known advisory at M0 (below the high/critical gate): **moderate**, `minimatch` < 11.0.1 (ReDoS via glob
amplification), via `expo > @expo/fingerprint`. Build-time tool only. **Accepted by the owner for now; re-check at M7.** (Since M1 the same advisory is also reached via `eslint > minimatch@10.2.6`.)

### V2: GHSA-37g9-w4hg-h9qr (high), `ws` 7.0.0–7.5.13, fixed 2026-12-03

`ws` before 7.5.14 can be driven to memory exhaustion by unbounded automatic pong responses. Reached only through the
mobile app's development tooling (`react-native > ws`, `react-devtools-core > ws`); not in any server. The advisory
appeared after M3 merged, so `main`'s audit gate failed too. Fix: `pnpm update -r --depth Infinity ws` within the
existing ranges; the lockfile's only change is 7.5.13 → **7.5.14** for those two packages (7.5.14 was already in the
tree for others). 7.5.14: published 2026-11-12 by `lpinca` (same publisher as 7.5.13; neither has provenance), 21 days
old, so no exemption was needed. No audit ignore added.

## Rulings for M1 (recorded at M0 review)

| # | Item | Status |
|---|---|---|
| R1 | `pnpm db:migrate` uses a custom runner: one transaction per file, records each applied file with its SHA-256, refuses if an applied file's checksum changed, never drops anything, never loads fixtures, runs only as the migration owner. | Decided |
| R2 | `pnpm db:test` calls `database/run_all.sh` unchanged. | Decided |
| R3 | A guard in the root script (not inside `database/`) refuses `db:test`/`run_all.sh` unless the target is the local compose database. It must never be pointable at staging or production. | Decided |

## M1: database tooling

| # | Item | Status |
|---|---|---|
| D1 | The runner records applied files in `migrations.applied` (own schema, no grants to any service role) with SHA-256, time and the applying user, and holds an advisory lock so two deploys cannot migrate at once. | Assumed |
| D2 | "Migration owner" check: refuses any `app_*` role; if schema `app` exists the connecting user must own it (or be superuser); on an empty database it must be superuser or have CREATEROLE (001 creates roles). | Assumed |
| D3 | The runner applies each file as one multi-statement query inside `BEGIN/COMMIT`, then resets `search_path`, matching `run_all.sh` (one psql session per file). 001-006 contain no psql meta-commands and nothing that cannot run in a transaction (checked). | Assumed |
| D4 | **Local-only guard**: compose Postgres runs with `cluster_name=winfield-local-compose`. `db:test`, `db:roles:local`, `db:types` and the tooling tests use fixed connection details (127.0.0.1:5432, local superuser) that cannot be configured, and refuse unless the server reports that marker. `db:test` also strips every inherited `PG*` variable before calling `run_all.sh` and refuses `TEST_DB` other than `winfield_test`. Verified against a plain Postgres on the same port (all three refused, nothing created) and with hostile `PGHOST/PGPORT/PGUSER/PGDATABASE` (ignored). | Decided (R3) |
| D5 | `db:test` = guard → `database/run_all.sh` (unchanged) → added suites `database/tests/*_test.py` → tooling integration tests (`*.db-test.*`, runner and pools). The summary counts database tests separately. | Decided (R2) |
| D6 | New database suite `database/tests/concurrency_test.py` (closes S6): four concurrent writer sessions × 25 events keep `seq` contiguous and the hash chain valid; the same `client_event_id` from four sessions is stored once. | Assumed |
| D7 | `pnpm db:roles:local` gives `app_api/engine/ingest/auth` LOGIN with the password in each role's `DATABASE_URL_*` (distinct per role) and applies setup guide Part 6.1 limits exactly. `app_readonly` gets no local login (no service uses it). | Assumed |
| D8 | Kysely types: `packages/shared/src/db/schema.ts`, generated by `pnpm db:types` from a scratch database migrated by the runner (never from someone's dev DB). Monthly partitions (`observations_YYYY_MM`) and the `migrations` schema are excluded so the file does not change month to month. CI runs `pnpm db:types:check` and fails on drift (verified by hand-editing a type). | Assumed |
| D9 | Pools live in `@winfield/shared/db`, a server-only subpath export, rather than a new `packages/db`, to keep the addendum §B layout. The mobile app must never import it. | Assumed |
| D10 | `createPool(role)` reads only that role's variable (never `DATABASE_URL_MIGRATE`); `verifyPoolRole` fails startup unless the login is exactly that role, not superuser, not BYPASSRLS. `createDb` qualifies every table with schema `app` (`withSchema`), so queries never depend on `search_path`. | Assumed |
| D12 | Audit ignores: exact GHSA IDs only (no CVE ignores, no wildcards), each mirrored in `infra/audit-ignores.json` with reason, date added, expiry and removal step; checked by `pnpm check:audit-ignores`. | Decided |
| D11 | Services (api, worker, ingest) are not wired to the database yet; each gets its pool when it first needs data (api/auth in M2). `withUser` arrives with authentication in M2, as the milestone table places it. | Assumed |

## Dependencies added (M1)

Checked as in M0: official repository, package age, no install scripts, version at least 7 days old.
Lockfile after M1: 741 packages, **0 younger than 7 days**.

| Package | Version | Where | Why | Approval |
|---|---|---|---|---|
| pg | 8.23.1 | shared, root dev | PostgreSQL driver (addendum §B: Kysely over pg); root scripts use it for the runner and guard | Stack |
| kysely | 0.29.9 | shared, root dev | Typed SQL (addendum §B); root copy is kysely-codegen's peer | Stack |
| kysely-codegen | 0.20.0 | root dev | Generates Kysely types from the schema | Approved list |
| @types/pg | 8.23.1 | shared, root dev | Type definitions for pg | Stack (TypeScript) |

## Open security items (M1)

| # | Item | Status |
|---|---|---|
| V1 | **Critical advisory GHSA-ghv9-86vm-4v8m** (CVE-2026-137199, CVSS 4.0 9.2): `cross-spawn` <7.1.0, command injection on Windows when spawning batch files through cmd.exe ("Other platforms aren't affected", per the advisory). Here only via `eslint > cross-spawn@7.0.6` (dev-only lint tool, not in any service or image). Entered the GitHub Advisory Database 2026-12-01, after M0 merged, so `main` fails the audit gate too. Verified on 2026-12-01: the advisory lists patched versions **7.1.0** (and 6.0.7 for the 6.x line); the registry shows 7.1.0 published 2026-11-28T18:48Z by `satazor`, the package's sole maintainer and the publisher of 7.0.6, from the same repository (moxystudio/node-cross-spawn); no provenance on either version. **Owner decision (2026-12-01): do not take 7.1.0 early.** Instead an audit ignore for exactly this GHSA ID, added 2026-12-01, **expires 2026-12-05** (`pnpm-workspace.yaml` `auditConfig.ignoreGhsas`, documented in `infra/audit-ignores.json`). `pnpm check:audit-ignores` fails CI (every PR, and the weekly security schedule) if an ignore is undocumented or past its expiry. **On or after 2026-12-05**: re-resolve the lockfile with no exemption and remove the ignore, in its own small PR. | Decided; temporary |

## M2: authentication and accounts

| # | Item | Status |
|---|---|---|
| M2-1 | Manager sign-in is email + password (setup guide Part 1 #4 default; addendum §G.3 open). MFA is required for every Winfield role and every active farm owner, checked on **every request** (the access token must show the TOTP step; becoming an owner later forces a fresh MFA sign-in). Managers are not offered MFA yet. | Assumed (default) |
| M2-2 | Password policy: 12–128 characters for **all** accounts, no composition rules. **Breached-password check: owner decision Option A** (2026-12-01): Pwned Passwords range API with k-anonymity: only the first 5 of 40 hex characters of the SHA-1 leave the server, with `Add-Padding`, no personal data. Applied on invitation acceptance (farm and staff) and `bootstrap:admin`. If the service cannot be reached the password is accepted and a warning is logged (fail open, so an outage of a third party does not block onboarding). `BREACHED_PASSWORD_CHECK=hibp` is mandatory in production; `off` is for offline local work and tests. The service must be listed as a third party in the privacy policy (addendum §H). | Decided (fail-open: see question) |
| M2-3 | Lockout (addendum §G.1): 5 failed passwords **or MFA codes** within 15 minutes lock the account for 15 minutes (setup guide Part 10: "wait 15 minutes"). One generic message for unknown account, wrong password, locked and deactivated; unknown emails still run an argon2 check so timing does not reveal accounts. Each lock is audited and logged as a warning for alerting. | Assumed |
| M2-4 | Tokens: access 15 min (proposal), Ed25519-signed JWT with only `sub`, `purpose`, `amr`; roles and memberships are read from the tables per request. Separate short-lived `mfa` (5 min) and `mfa_enroll` (15 min) tokens can only be used at their own endpoints. **Known limit:** after logout or a family revocation, an already-issued access token remains valid until it expires (≤15 min), because `app_api` cannot read refresh tokens; deactivation and membership removal are immediate. | Assumed |
| M2-5 | Refresh tokens: 30 days, rotated on every use, only SHA-256 stored. **Reuse** = a rotated token (one with a successor) presented again: the whole family is revoked and `auth.refresh_reuse_detected` is audited. A token ended by logout/revocation gets "session revoked" without re-triggering. The session method (`amr`) is stored per family (007) so refresh never upgrades a password-only session. | Assumed |
| M2-6 | TOTP via otplib (SHA-1, 6 digits, 30 s, ±1 step for clock drift: the authenticator-app standard). Secret encrypted with AES-256-GCM under `FIELD_ENCRYPTION_KEY`; a code is accepted once (last accepted step stored, 007). **No MFA reset/recovery flow yet** (lost phone): needs a super-admin procedure; planned for the console (M9). | Assumed; reset **open** |
| M2-7 | Invitations: 256-bit random token, only SHA-256 stored, token in the URL fragment. **Lifetimes (owner decision): farm invitations 7 days (`FARM_INVITE_TTL_HOURS=168`), staff invitations 72 hours (`STAFF_INVITE_TTL_HOURS=72`).** Single use and expiry enforced in the database under a row lock; an existing account must be signed in as itself to accept. | Decided |
| M2-8 | `pnpm bootstrap:admin` calls `app.bootstrap_super_admin` through the login role: works once ever (refused if any super admin row has existed), never uses the migration owner login, writes an audit row; the admin enrols MFA at first sign-in. Accepts piped input (three lines) for automation. | Assumed |
| M2-9 | Audit: every allowed call to a non-public route (owners, Winfield and managers: more than §G.1 requires), every denied attempt on a protected route (401/403/404/429), and sign-in events (success, failure, lock, MFA enrolment, refresh reuse). No passwords, tokens, secrets or emails in `meta` (tested). | Assumed |
| M2-10 | A farm user asking for another farm gets **404** (no existence leak across tenants); Winfield staff without the needed role get **403** (they can see every farm anyway). | Assumed |
| M2-11 | Rate limits: fixed window, login/MFA/invitation-accept 5/min/IP, API 120/min/user (proposals, `RATE_LIMIT_*`). **Owner decisions:** `ioredis` approved; `RedisRateLimiter` (atomic INCR + expiry script, Redis server clock) shares counts across API instances and is mandatory in production (`RATE_LIMIT_STORE=redis` + `REDIS_URL`); the in-memory store remains for local work and tests. **Trusted proxy off by default** (`TRUST_PROXY_HOPS=0`); set it to the number of proxies once hosting is known. | Decided |
| M2-12 | Email: no provider chosen. Tests use an in-memory mailer; local development writes messages to `.local-mail/` (gitignored), never to logs. **Production startup refuses** until a provider adapter exists. | **Open** (provider) |
| M2-13 | OpenAPI 3.1 at `GET /v1/openapi.json`, generated from the shared Zod contracts with Zod's built-in JSON Schema export (no new dependency). A test checks that documented and registered routes are the same set. | Assumed |
| M2-14 | Web sessions (httpOnly cookies + CSRF, addendum §G.1) are not part of M2: the API uses bearer tokens; cookie sessions arrive with the Next.js Owner web and console (M8/M9). | Planned |
| M2-15 | Not built in M2: password reset (needs the email provider and a reset-token table), account self-deletion/anonymisation (store requirement, addendum §H), user deactivation and role management endpoints (console, M9). Tests simulate deactivation directly in the database. | Planned |
| M2-16 | `pnpm keys:local` (local only, refuses `NODE_ENV=production`) replaces the dummy JWT keys and `FIELD_ENCRYPTION_KEY` in `.env` with freshly generated ones using Node's crypto; never overwrites a non-dummy value. | Assumed |
| M2-17 | ESLint forbids importing `@winfield/shared/db` or `pg` anywhere in `apps/api` except `src/db/` (the `withUser`/`withAuth` service) and the bootstrap CLI. Test files may use `any` and `!` (production code may not). | Assumed |
| M2-18 | Non-secret config names: `RATE_LIMIT_LOGIN_PER_MIN`, `RATE_LIMIT_API_PER_MIN`, `RATE_LIMIT_STORE`, `FARM_INVITE_TTL_HOURS`, `STAFF_INVITE_TTL_HOURS`, `TRUST_PROXY_HOPS`, `BREACHED_PASSWORD_CHECK` (all in `.env.example`; `INVITE_TTL_HOURS` replaced). `REDIS_URL` is a Part 6.3 secret name. | Assumed |

### Dependencies added (M2)

All from the approved list or the named stack; exact pins; at least 7 days old; no install scripts; lockfile 765 packages, 0 younger than 7 days.

| Package | Version | Where | Why | Approval |
|---|---|---|---|---|
| @node-rs/argon2 | 2.2.2 | api | argon2id hashing; the maintained prebuilt option (platform binaries as optional dependencies, no install script, provenance) | Approved list ("argon2, prefer prebuilt") |
| otplib | 13.6.0 | api | TOTP | Approved list |
| jose | 6.2.18 | api | Ed25519 JWT signing/verification | Approved list |
| fastify | 5.12.8 | api | Request/reply types (same version NestJS's Fastify adapter uses) | Stack |
| kysely, pg, @types/pg | 0.29.9, 8.23.1, 8.23.1 | api | Already in the repo (M1); direct use in the API's database service | Stack |
| ioredis | 6.1.0 | api | Shared rate-limit store (and BullMQ's client in M6). Official `redis/ioredis`, provenance, no install script, 8 days old when added | Owner-approved 2026-12-01 |

## M3: crop catalog and program authoring

| # | Item | Status |
|---|---|---|
| M3-1 | `packages/shared/src/program/program.schema.json` expresses addendum §D as JSON Schema 2020-12. Every object is closed, so a document can contain no field the schema does not define. **Band semantics:** `min`/`max` bound the acceptable range; `warn` and `critical` are read as **margins beyond min or max** (0 ≤ warn ≤ critical). §D gives one value each, so this reading is an assumption; it decides how sensor and reading alerts fire in M6/M11. **Owner decision 2026-12-03:** this reading is adopted; Winfield's agronomists confirm it on the first real program. | Decided (agronomists confirm on the first program) |
| M3-2 | Condition metrics limited to `temperature`, `humidity`, `rainfall` (the observation metrics that are not targets); target metrics exactly as §D. Size limits on every list and text. Extending either is a `schema_version` change. | Assumed |
| M3-3 | Schema validation at **save** (a draft must always be structurally valid); full semantic validation at **submit** and again at **approve** (a threat or product retired in between blocks approval). `GET` of a version shows the live result; `POST .../validate` is a dry run. | Assumed |
| M3-4 | Semantic rules: all of §D, plus rules derived from the spec, not agronomy: NPK targets must be `indicative_only` (spec §10.6); step ids unique across the program; metrics unique within a stage; `crop` and `cycle_type` must match the program's crop. | Assumed |
| M3-5 | `window_days` and `at_day` count from the **start of their stage**; a window must end within the stage's maximum duration. | Assumed |
| M3-6 | **Maker-checker gaps found in the baseline and closed in 008** (001–006 untouched): any agronomist could edit another's draft, and the content of a version could change while IN_REVIEW, so a reviewer could approve their own edits. Now only the author edits or submits a draft, and content is frozen in review (send back to DRAFT to change it, with an audited reason). | **Confirmed by the owner** (2026-12-03) |
| M3-7 | Threat library and products get the same maker-checker as programs (author ≠ approver, approver an active agronomist); approved entries are immutable. To change one, retire it and add a new entry (threat keys never change because programs refer to them). Proper threat versioning is revisited with the risk engine in M6. | Assumed |
| M3-8 | **Override layers** (spec §4.1): one program per (crop, variety, region); a variety or region program names a strictly less specific base program of the same crop. An override version stores its base version and a partial overlay; the merged document is what is stored, validated, approved and later snapshotted onto cycles. Merge is field by field: objects recursively, lists merged by identity (stages by `key`, steps and checks by `id`, targets and conditions by `metric`, vulnerabilities by `threat_key`), `$remove` deletes an item, anything else is replaced. The **supply-batch layer** (spec §4.1 #4, one cycle, agronomist only) needs cycles and arrives in M4. | Assumed |
| M3-9 | Resolution order for crop/variety/region, most specific first: variety+region, region, variety, crop default (spec §4.1: the region layer overrides the variety layer). Only APPROVED versions count; the highest version number wins. | Assumed |
| M3-10 | Demo crops: a crop named `TEST-…` must be a demo crop (constraint). A demo crop can **never** become a real crop; the safe direction (real → demo) stays allowed because the baseline suite relies on it. `cycle_type` is fixed at creation. Activation of a demo crop remains refused unless `allow_demo_cycles` is on (setup guide 7.2). | Decided by the build (safer) |
| M3-11 | Catalog writes and approvals: **agronomists only** in the API (narrowest role; the database also lets a super admin insert, but program approval requires agronomists). Every Winfield role reads; farm users never see the catalog (they will read their program through the cycle snapshot). | Assumed |
| M3-12 | `provenance.authored_by` inside the document is stamped by the server with the real author; a client value is ignored. | Assumed |
| M3-13 | No agronomy in the repository: the only program content is `packages/shared/src/program/test-fixture.ts` (demo crop `TEST-Crop`, placeholder numbers, labelled "not agronomy"), excluded from the published build. | Decided (master prompt rule 1) |
| M3-14 | **Programs carry a readings schedule** (owner decision 2026-12-03). Program `schema_version` is now **2**: each stage has a required `readings` list of `{metric, every_days}` (metrics as the target metrics), and a reading needs a target band for the same metric in that stage (semantic rule). The schedule makes `reading` expected steps that carry the band. Programs at `schema_version` 1 no longer validate; none exist outside tests. | Decided; built (M4 follow-up) |

### Dependencies added (M3)

| Package | Version | Where | Why | Approval |
|---|---|---|---|---|
| ajv | 8.20.0 | shared | JSON Schema 2020-12 validation of program content (`program.schema.json`). Official `ajv-validator/ajv`; no install scripts; 7 months old; no provenance on any version, so the trust policy is satisfied without exemption | Approved list |

## M4: supply and activation

| # | Item | Status |
|---|---|---|
| M4-1 | **Supply-batch override (fourth layer):** an agronomist records it on a DRAFT cycle only (before activation is requested); append-only and versioned (`cycle_overrides`, 009); each version is a complete overlay against the frozen snapshot, and the latest is in force. The effective program (snapshot + latest overlay) must pass full validation. After activation, changes are amendments (spec §3.5; not built yet). | Assumed |
| M4-2 | Status history records the reason for each change (009 replaces the 003 history function with the same behaviour plus the reason). Suspension, **resumption** and termination each need a reason of at least 5 characters, and it must be new for that change. | Decided (owner instruction) |
| M4-3 | Two-person rule: the API refuses requester = approver while `require_two_person_activation` is on (clear 403), and the database enforces it independently. Only operations or a super admin may approve. | Decided |
| M4-4 | Creating a cycle without a program version resolves the most specific APPROVED layer (M3) for the batch's crop and variety and the block's region (falling back to the farm's region). The database then freezes that version's content onto the cycle. | Assumed |
| M4-5 | **Schedule** (`@winfield/rules` `schedule-v2`, pure; replaces `schedule-v1`): stages laid end to end from the clock anchor using each stage's target duration; steps for feeding windows, health-check days, scouting, irrigation and reading rounds, and stage transitions (allowed between the previous stage's min and max). **Time zones (owner decision 2026-12-03):** every farm has a required IANA time zone (010; existing rows were given `UTC` once, new farms must state one; the API and the database both check the name). Times are stored in UTC; day boundaries are the farm's local midnights, so a local day can be 23 or 25 hours across a daylight-saving change (tested for Europe/Berlin, 29 March and 25 October 2026). Whole-day frequencies step by local calendar days; fractional ones by elapsed time. Receipt is due `receipt_due_hours` (setting, proposal 48) after activation or local midnight of the supply date, whichever is later; `step_grace_hours` (setting, proposal 0). Receipt and planting use step kind `cultural` with keys `RECEIPT` and `PLANTING`. | Decided (time zones); rest assumed |
| M4-6 | **Clock anchor (owner decision 2026-12-03, overriding the earlier supply-date default):** the stage calendar starts on the **confirmed planting date**, recorded at receipt confirmation. The anchor is the documented setting `cycle_clock_anchor` (`planting_date` default, or `supply_date`); the anchor in force is written onto each cycle (`crop_cycles.clock_anchor`) when it is first scheduled and is then fixed, so a later settings change never moves an in-flight calendar. Before planting, the only expected steps are receipt and **plant within N days of supply**, N being the program's required `planting_window_days` (schema v2); due at the end of local day supply + N. The worker projects `planting_date_confirmed` from the first receipt confirmation, then builds the calendar. The API refuses a planting date before the supply date or after today (farm-local). Only the engine may set the anchor and the confirmed planting date, and neither changes once set (database trigger); correcting a wrong planting date needs an amendment (not built yet). | Decided; built |
| M4-7 | Generation runs in the worker as `app_engine` (the only role that may write stages and steps), on a 30-second tick, idempotent under a per-cycle lock, with activation time = `approved_at` (deterministic). M6 moves recurring work to BullMQ. | Assumed |
| M4-8 | **Entitlement:** Ed25519-signed JWT (`ENTITLEMENT_PRIVATE_KEY`) listing the person's ACTIVE cycles (owner: whole farm; manager: assigned blocks), expiring at now + `offline_grace_days` (the setting, read through `app.offline_grace_days()` because farm users cannot read settings; no fallback constant). Verification (`@winfield/shared/entitlement`) checks signature, issuer, audience and expiry with zero clock tolerance. Suspended or terminated cycles drop out at the next refresh. The public key is built into the app (M7; not a secret, so not in Part 6.3). Whether `jose`'s Ed25519 verification runs on the target phones is checked in M7. | Assumed |
| M4-9 | Receipt confirmation is an immutable `receipt_confirmation` event through the database gate (so it is refused before activation, during suspension and after termination), idempotent by `client_event_id`, with the quantity and date variance against the supply batch in its payload. Raising that variance to Winfield as an alert comes with alerts (M6). The confirmed planting date is now projected onto the cycle by the worker (M4-6). | Assumed |
| M4-10 | **Geo-bounded blocks (owner decision 2026-12-03):** a block boundary is a GeoJSON Polygon in longitude/latitude, validated (closed rings of at least 4 positions, coordinate ranges, no crossing or touching edges, holes allowed, at most 5,000 positions, area above 0 and at most 100,000 ha), with the area computed (spherical, radius 6,378,137 m) and stored in `area_ha`. Set on block creation or with `PUT /v1/blocks/{id}/boundary` (operations, super admin; audited with old and new area). Activation (request **and** approval) requires one while the setting `require_block_boundary` is on (default on); a missing setting counts as on. The check is in the API, not the database: a database-level rule would break the unmodified baseline suite, whose fixture blocks have no boundary. The database only keeps non-polygons out. Block boundaries are location data (`docs/privacy-data-inventory.md`). | Decided; built |
| M4-12 | **Steps that would already be overdue when generated are never created** (owner decision 2026-12-03): a step whose `latest_at` + grace is before the generation time goes to `expected_step_flags` (010) with the reason, for review, and is never an expected step, so it can never count as missed. Readable by Winfield and the farm (`GET /v1/cycles/{id}/flags`); written only by the engine. Who reviews flags, and what a review does, arrives with alerts and the console (M6/M9). | Decided; built |
| M4-13 | **Settings changes are audited** in the database (010 trigger): any change to any system setting, by any route, writes `setting.changed` with who, role, old and new value, and the reason given. `PUT /v1/settings/{key}` (super admin only) changes existing keys only, keeps the value's type, and requires a reason of at least 10 characters. Turning `require_block_boundary` off is therefore always on record. | Decided; built |
| M4-14 | The engine role could not read `farms` (005 granted SELECT but no row-level policy); 010 adds a read-only policy so it can compute due times in the farm's zone. | Decided by the build |
| M4-11 | Farm members (owner and managers) can read their cycle's effective program (`GET /v1/cycles/{id}/program`), following the spec's recommendation on owner protocol visibility (§17 #8). | Assumed (recommended default) |

### Dependencies added (M4)

| Package | Version | Where | Why | Approval |
|---|---|---|---|---|
| jose | 6.2.18 | shared | Entitlement signing and client-side verification (already used by the API since M2) | Approved list |
| kysely, pg, @types/pg, zod | 0.29.9, 8.23.1, 8.23.1, 4.6.7 | worker | The worker's engine pool and config (versions already in the repo) | Stack |
