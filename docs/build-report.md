# Build report

Evidence for each milestone. Only results that were actually run and observed are recorded here.

## M0: Monorepo scaffold

**Status: built; acceptance checks pass locally and in CI. S3 store deferred to M5 by owner ruling.**

### Built

- pnpm workspace with the addendum §B layout: `apps/{api,worker,ingest,console,mobile}`, `packages/{shared,rules}`,
  `database/` (baseline, unmodified), `infra/`, `docs/`.
- TypeScript strict (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), ESLint (typescript-eslint strict),
  Prettier. Purity rules for `packages/rules`.
- `/health` on all four services: api (NestJS + Fastify), ingest (Fastify), worker (node:http), console (Next.js route).
- `compose.yaml`: Postgres 16.16 and Redis 7.4.12, digest-pinned, healthchecks, bound to 127.0.0.1.
- `.env.example`: every setup guide Part 6.3 secret name with dummy values, plus documented non-secret names.
- Root scripts from setup guide Part 4: `dev`, `test` work; `db:migrate`, `db:test`, `e2e`, `bootstrap:admin` are
  stubs that exit 1. Plus `lint`, `typecheck`, `build`, `format`, `check:db-baseline`.
- CI: `.github/workflows/ci.yml` (install, baseline check, lint, typecheck, test, audit; compose + live health),
  `.github/workflows/security.yml` (gitleaks, Semgrep OSS, weekly schedule), `.github/dependabot.yml`.

### Ran (local, 2026-11-19, Node 22.23.5, pnpm 10.28.0, Docker 29.10.0)

| Command | Result |
|---|---|
| `pnpm install` | 645 packages; no install scripts declared by any dependency |
| `pnpm lint` | ESLint 0 problems; Prettier "All matched files use Prettier code style!" |
| `pnpm typecheck` | 7 workspace projects, 0 errors |
| `pnpm test` | 5 files, **9/9 tests passed** |
| `pnpm check:db-baseline` | "database/ baseline OK (9 files match)"; tamper test (appended a line to 002 + added a stray file) → exit 1 naming both; restored → OK |
| `docker compose up -d` | postgres and redis both **healthy**; `select version()` → PostgreSQL 16.16; `redis-cli ping` → PONG |
| `pnpm dev` + curl `/health` | api :4000, ingest :4100, worker :4200, console :3000 all HTTP 200 `{"status":"ok",...}` |
| `database/run_all.sh` against compose Postgres (informational; wired in M1) | **99/99 passed** |
| `pnpm audit --audit-level high` | exit 0; 1 moderate (minimatch via expo) |
| `pnpm db:migrate`, `db:test`, `e2e`, `bootstrap:admin` | each prints "not implemented yet (arrives in Mx)" and exits 1, as intended |
| gitleaks 8.30.1 `git` mode (history) | no leaks |
| gitleaks `dir` mode (working tree) | 4 hits, all in `apps/console/.next/` (Next dev cache, gitignored, never committed) |
| Semgrep OSS 1.186.0 | **could not run locally**: `semgrep.dev` (rule registry) is blocked by this environment's proxy. Runs in CI. |

### CI on GitHub (PR #1)

First run, head `6bf8e47`:

| Job | Result |
|---|---|
| install, baseline, lint, typecheck, test, audit | success |
| docker compose up + /health on every service | success |
| secret scan (gitleaks) | success |
| SAST (Semgrep OSS) | **failure**: 7 blocking findings, all missing supply-chain settings (pnpm `minimumReleaseAge`, `trustPolicy`, `blockExoticSubdeps`; npm `min-release-age`; Dependabot `cooldown` ×3) |

Fix: settings added (assumptions T15); the lockfile was re-resolved under them (0 of 708 packages younger than
7 days; five direct pins moved back one patch); one version-exact trust exemption, `undici-types@6.21.0`, with evidence
(assumptions T16). Local re-run: install, baseline, lint, typecheck, tests 9/9, audit gate all pass. 

Second run, head `6fb688d`: **all four jobs green.** Semgrep: 254 rules, 61 files, **0 findings**. gitleaks: no leaks.

### Not done

- **S3-compatible store in compose**: blocked (assumptions I4).
- Semgrep cannot run in the build environment (registry blocked); it runs in CI only.

## M1: Database baseline wired in

**Status: built; database acceptance checks pass locally. CI result: see PR. Blocked item: the audit gate (critical
advisory V1, needs owner decision).**

### Built

- `pnpm db:migrate`: custom forward-only runner (`scripts/db-migrate.mjs`): `DATABASE_URL_MIGRATE` only, refuses
  service roles and non-owners, one transaction per file, SHA-256 record in `migrations.applied`, refuses on changed,
  missing or out-of-order files before applying anything, never drops, never loads fixtures.
- `pnpm db:test`: local-only guard → unchanged `database/run_all.sh` → new `database/tests/concurrency_test.py` →
  runner/pool integration tests. `pnpm db:roles:local` (Part 6.1 passwords/limits, local only).
- Kysely types `packages/shared/src/db/schema.ts` (33 tables) via `pnpm db:types`; drift check `pnpm db:types:check`.
- Per-role pools in `@winfield/shared/db`: `createPool`, `verifyPoolRole`, `createDb`.
- CI job `database`: compose Postgres, baseline check, migrate twice (all applied, then 0), types drift check, `pnpm db:test`.

### Ran (local, 2026-12-01)

| Command | Result |
|---|---|
| `pnpm db:migrate` on an empty dev database | 001–006 applied in order; recorded checksums match `infra/database-baseline.sha256` |
| `pnpm db:migrate` again | `0 applied, 6 already up to date.` |
| `pnpm db:test` | **run_all.sh 99/99**, **concurrency 2/2** (database tests **101/101**), tooling tests **20/20** |
| `pnpm db:test` with `PGHOST=10.255.255.1 PGPORT=1 PGUSER=nobody PGDATABASE=prod` | same results: inherited PG* ignored |
| `TEST_DB=winfield pnpm db:test` | refused, exit 1 |
| `db:test`, `db:roles:local`, `db:types` against a plain Postgres 16 on 127.0.0.1:5432 (no marker) | all refused, exit 1; no database created on it |
| `pnpm db:types:check` | matches; after hand-editing one type → fails, exit 1; restored → matches |
| `pnpm lint` / `pnpm typecheck` / `pnpm test` | clean / 0 errors / **13/13** (adds 4 guard unit tests) |
| `pnpm check:db-baseline` | OK (9 files); `database/` additions are new test files only |
| `pnpm audit --audit-level high` | **fails**: 1 critical (GHSA-ghv9-86vm-4v8m, cross-spawn via eslint), 1 moderate (minimatch). Same result on `main`. See assumptions V1. |

One real defect was found and fixed during the run: the typed query failed with `relation "farms" does not exist`
because service roles do not have `app` on their search path; `createDb` now qualifies every table with `app`.

Audit gate (owner decision V1): exact ignore for GHSA-ghv9-86vm-4v8m until 2026-12-05. `pnpm audit --audit-level high`
→ exit 0, "1 critical (1 ignored)", the moderate minimatch still reported. `pnpm check:audit-ignores` passes today;
the same check dated 2026-12-06 fails (unit test), and an undocumented ignore fails (checked by hand).

### Not done

- Remove the GHSA-ghv9-86vm-4v8m ignore on or after 2026-12-05 (own PR, after re-resolving the lockfile).
- Services are not yet connected to the database (planned for M2, assumptions D11).

## M2: Authentication and accounts

**Status: built; acceptance tests pass locally. CI result: see PR.**

### Built

- Migration `007_auth_support.sql` (forward-only; 001–006 untouched): lockout window and TOTP replay columns,
  per-family session method on refresh tokens, `staff_invites`, and narrow functions for the login role
  (`auth_profile`, `accept_farm_invite`, `accept_staff_invite`, `bootstrap_super_admin`). 32 new database tests.
- `db:test` now applies 007+ to the test database and **re-runs the unchanged baseline suite on top**.
- API: `DbService.withUser` / `withAuth` (transaction-local `app.user_id`, per-role pools verified at startup),
  deny-by-default guard reading identity, role and memberships per request, MFA enforcement, audit interceptor
  and error filter, argon2id, TOTP enrolment and verification, lockout, rate limits, rotating refresh tokens with
  reuse detection, farm and staff invitations, farms, blocks, team, member removal, block assignment, `/v1/me`,
  OpenAPI 3.1 from the shared Zod contracts. `pnpm bootstrap:admin`, `pnpm keys:local`.

### Ran (local, 2026-12-01)

| Command | Result |
|---|---|
| `pnpm db:test` | baseline **99/99**; baseline again with 007 **99/99**; 007 suite **32/32**; concurrency **2/2** (database tests **133/133**); integration **53/53** (runner 9, pools 11, API 33) |
| `pnpm test` | **26/26** (adds 13 security unit tests: argon2id parameters, AES-GCM tamper detection, token purpose separation, rate limiter, config) |
| `pnpm lint` / `pnpm typecheck` | clean / 0 errors |
| `pnpm db:types:check`, `check:db-baseline`, `check:audit-ignores` | pass |
| `pnpm audit --audit-level high` | exit 0 (critical GHSA-ghv9-86vm-4v8m ignored until 2026-12-05; moderate minimatch reported) |
| `pnpm bootstrap:admin` twice against the dev database | "super admin created", then refused ("can only run once"), exit 1 |
| Built API + `curl` | `/health` ok; super admin login → `mfa_enrollment_required`; `/v1/me` without a token → 401 in the standard error shape |

API acceptance tests (all in `apps/api/test/api.db-test.ts`, through HTTP):

- **Farm A cannot read farm B through any endpoint**: every route with a farm or block in its path, called by
  farm A's owner and both managers with farm B's ids, is refused (403/404); farm lists show only farm A; farm B is
  unchanged; the attempts are audited as denied.
- **Revoked membership fails on the next request**: a removed manager's still-valid access token gets 404 at once;
  a deactivated person gets 401 at once and cannot refresh or sign in.
- **Refresh-token reuse revokes the family**: replaying a rotated token returns `session_revoked` and kills the
  newest token too; other sessions survive; one audit row.
- **Invitations**: second use → `invitation_used`; after expiry → `invitation_expired` (no account created);
  staff invitations likewise; only SHA-256 stored; existing accounts must be signed in as themselves.

First CI run: two failures, both fixed. (1) Semgrep flagged AES-GCM decryption without a pinned tag length
(a truncated-tag forgery risk); the tag length is now pinned to 16 bytes in both directions, with a unit test that a
shortened tag is refused. (2) The database job could not load `@winfield/shared/db` on a clean checkout (no built
packages); `db:test` now builds the workspace packages first. Reproduced locally (same error), then passing.

Defects found and fixed while testing: Winfield staff without the needed role got 404 instead of 403; a token
revoked with its family was re-reported as "reuse"; signing in as the wrong person to accept an invitation gave
409 instead of 403; the bootstrap CLI hung on piped input.

### Not done (see assumptions M2-2, M2-6, M2-11, M2-12, M2-14, M2-15)

- Breached-password check; MFA reset; Redis rate-limit store; email provider; password reset; account deletion;
  cookie/CSRF web sessions; deactivation and role-management endpoints.

## M2 follow-ups (owner decisions of 2026-12-01)

Built: breached-password check (Option A, k-anonymity range API, fail open with a warning), Redis rate-limit store
(`ioredis`, mandatory in production), farm invitations 7 days / staff 72 hours, `TRUST_PROXY_HOPS` (off by default).

Ran (local): `pnpm test` 31/31 (adds 5: only the 5-character prefix is sent, padding rows ignored, network
failure → "could not check", production config rules, proxy bound); `pnpm db:test` database 133/133, integration
58/58 (adds 3 Redis limiter tests against compose Redis, including two instances sharing one count, and 2 API tests:
a breached password is refused with no account created; invitation lifetimes 168 h / 72 h). The live breached-password
service is blocked from the build environment, so the real HTTP call has not been exercised here; CI runners can
reach it (the CI bootstrap step now uses random passwords).

## Not yet built: where each item lands

Items deliberately not built so far, the milestone that delivers each, and what (if anything) it waits for.

| Item | Source | Lands in | Waits for |
|---|---|---|---|
| Email provider adapter (invitations, resets); production refuses to start without one | Guide Part 2, M2-12 | M12 (adapter interface exists since M2) | Owner: provider choice and sender domain |
| Password reset (request + token + reset) | Addendum §E | M9 (with console sign-in) | Email provider |
| MFA reset / recovery (lost phone) | M2-6 | M9 (super-admin procedure in the console) | Owner: recovery procedure (who may reset, what evidence) |
| User deactivation, role changes, staff list endpoints | Spec §14 console | M9 | — |
| Account self-deletion / anonymisation (store requirement) | Addendum §H, §K.7 | M12 | Legal review of anonymisation |
| Cookie sessions with CSRF for Owner web and console | Addendum §G.1 | M8 (Owner web), M9 (console) | — |
| Manager MFA (optional) / SMS sign-in | Addendum §G.3 | Not scheduled | Owner decision (G.3 #1) |
| Breached-password check on password change | M2-2 | M9 (with password reset/change) | — |
| Supply batches, cycles, activation, entitlement | Spec §3, §5 | M4 | — |
| Expected-step generation, rules engine, worker, alerts | Spec §6–§8 | M4 (generation), M6 | — |
| Event sync, media upload + ClamAV, S3 store in compose | Addendum §F, §G.1 | M5 | Owner: S3-compatible image choice (candidates at M5) |
| Mobile app, Owner experience, console UI | Spec §14 | M7, M8, M9 | Owner: bundle identifier before EAS (M12) |
| Compliance engine, closure, traceability export | Spec §5.2, §9 | M10 | Owner: score weights sign-off (proposals in place) |
| Sensor and weather ingestion | Spec §10 | M11 | Owner: sensor vendors, weather source |
| Retention jobs | Addendum §H | M12 | Owner + counsel: retention periods |
| Supply-batch override layer (fourth layer, one cycle, agronomist only) | Spec §4.1 #4, M3-8 | M4 | — |
| Readings schedule in the program schema (data compliance) | Spec §9.1, M3-14 | **Done** (M4 follow-up, schema v2) | — |
| Agronomists confirm the `warn`/`critical` margin reading on the first real program | M3-1 | First real program | Winfield agronomists |
| Amendments to active cycles (spec §3.5) | Spec §3.5, M4-1 | M6 (with the engine that re-plans steps) | — |
| Receipt variance alert to Winfield | Spec §5.1 step 3, M4-9 | M6 | — |
| Review of steps flagged as already overdue at generation (who, and what a review does) | M4-12 | M6/M9 | — |
| Correcting a wrong planting date (amendment that re-plans the calendar) | M4-6, spec §3.5 | M6 | — |
| Console screens for block boundaries (map editor) and settings | M4-10, M4-13 | M9 | — |
| Farm time zones; planting-date clock; block boundary at activation | M4-5, M4-6, M4-10 | **Done** (M4 follow-up) | — |
| Removal of the GHSA-ghv9-86vm-4v8m audit ignore | V1 | Own PR on/after 2026-12-05 | 7-day minimum for cross-spawn 7.1.0 |
| Re-check minimatch advisory and `undici-types` exemption | V1, T16 | M7 | — |
## M3: Crop catalog and program authoring

**Status: built; acceptance tests pass locally. CI result: see PR.**

### Built

- `program.schema.json` (addendum §D) with a validator that names the exact location of every problem, semantic
  validation (all §D rules plus spec-derived ones), and the override-layer merge. Pure functions in
  `@winfield/shared/program`; schema at save, semantics at submit and approval.
- Migration `008_catalog_authoring.sql` (001–007 untouched): `TEST-` crops must be demo; a demo crop can never become
  real; `cycle_type` fixed; maker-checker for the threat library and products; one program per scope; override-layer
  links; and two maker-checker gaps closed (only the author edits/submits a draft; content frozen in review).
- Catalog API (24 routes): crops, varieties, threats, products (create, approve by a second agronomist, retire),
  programs, versions (create from content, copy or base + overrides; edit draft; submit; approve; send back with a
  reason; retire), dry-run validation, and layer resolution.

### Ran (local)

| Command | Result |
|---|---|
| `pnpm db:test` | baseline **99/99**; baseline again with 007 and 008 **99/99**; 007 **32/32**; 008 **33/33**; concurrency **2/2** (database tests **166/166**); integration **77/77** (M2 53 + catalog 24) |
| `pnpm test` | **45/45** (adds 19 program validation and override tests) |
| lint, typecheck, types drift check, baseline check, audit gate | pass |

Acceptance tests (through HTTP, `apps/api/test/catalog.db-test.ts`):

- **Invalid or contradictory programs are rejected with precise messages**: unknown fields and missing sections at
  save (e.g. `stages[0].targets[0].colour: unknown field`); min above max, a window outside its stage and no critical
  control point at submission, each with its exact path; unknown or unapproved threats named.
- **Author cannot approve their own version**: through the API (403 `maker_checker`) and directly in the database.
- **Approved versions cannot be edited**: API 409, database refuses; a new version leaves the approved one unchanged.
- **A demo crop cannot be activated on a real farm**: refused with `allow_demo_cycles` off; the same steps succeed
  only when it is on; a demo crop can never be made real.

Defects found while testing and fixed: the "less specific base" rule let a variety-only program be the base of a
region-only one (NULL comparison); the first version of the `is_demo` rule broke a baseline test (now one-directional:
demo → real forbidden); a service error was relabelled by the database-error mapper.

### Not done

- Supply-batch overrides (fourth layer): need cycles (M4).
- Readings schedule in the program schema: owner decision (assumptions M3-14).

## M4: Supply and activation

**Status: built; acceptance tests pass locally. The `ws` advisory that failed the audit job (also on `main`) was fixed by
PR #12, merged into this branch.**

### Built

- Migration `009_supply_activation.sql` (001–008 untouched): supply-batch overrides (append-only, versioned, DRAFT
  only, agronomists), reasons in the status history, a new reason required to suspend, resume or terminate, a
  read-only `offline_grace_days()` for farm users, and two step-generation settings (proposals).
- `@winfield/rules` `buildSchedule` (pure): stage calendar and expected steps; table and property tests.
- `@winfield/shared/entitlement`: Ed25519 sign and client-side verify; `effectiveProgram` (snapshot + override).
- Worker: generates stages and expected steps for newly ACTIVE cycles as `app_engine`, idempotently.
- API (16 routes): supply batches; cycle creation (program resolved and frozen); overrides; request, withdraw and
  approve activation (two people); suspend, resume and terminate with reasons; effective program; expected steps;
  receipt confirmation; `GET /v1/me/entitlement`.

### Ran (local, 2026-12-03)

| Command | Result |
|---|---|
| `pnpm db:test` | baseline **99/99**; baseline again with 007–009 **99/99**; 007 **32/32**; 008 **33/33**; 009 **21/21**; concurrency **2/2** (database tests **187/187**); integration **103/103** (adds 21 M4 tests) |
| `pnpm test` | **68/68** (adds 12 schedule and 6 entitlement tests) |
| lint, typecheck, types drift check, baseline check, audit-ignore check | pass |
| `pnpm audit --audit-level high` | failed on new high GHSA-37g9-w4hg-h9qr (`ws` via react-native, also on `main`); passes after PR #12 was merged into this branch |

Acceptance tests (over HTTP and in the database, `apps/api/test/cycles.db-test.ts`):

- **No ACTIVE cycle, no operational data**: receipt refused while DRAFT and while pending (API 409
  `awaiting_activation`); the same insert directly in the database as the manager is refused by the gate; refused
  during suspension (`outside_active_period`) and after termination.
- **Same person cannot request and approve**: API 403 `two_person_rule`; directly in the database, refused; owners
  and agronomists cannot approve; a second operations user activates.
- **A new program version never changes an in-flight cycle**: after v2 is approved, the active cycle's program and
  expected steps are byte-for-byte unchanged; a new cycle picks up v2.
- **Demo crop cannot be activated on a real farm**: with `allow_demo_cycles` off, approval is refused (409
  `demo_crop`) and the cycle stays pending.
- **Entitlement**: lists exactly the manager's ACTIVE cycles; verifies with the public key; expires after the
  setting (14 days; 3 when the setting is changed); expired and forged tokens are refused; another farm's manager
  gets nothing; a suspended cycle drops out.
- Receipt comes after activation, once (idempotent retry), with the variance against the supply recorded.

Problems found and fixed while testing: farm users could not read the grace-period setting, and an early version fell
back silently to 14 (now a dedicated read-only function and no fallback); the config unit tests' sample environment
lacked the new entitlement key.

## M4 follow-ups (owner decisions of 2026-12-03)

**This overrides the earlier supply-date default (M4-6):** the stage calendar now starts on the **confirmed planting
date**, set at receipt confirmation. The anchor is the documented setting `cycle_clock_anchor` (default
`planting_date`; `supply_date` remains available) and is fixed on each cycle when it is first scheduled.

### Built

- Migration `010_zones_anchor_boundaries.sql` (001–009 untouched): required IANA time zone per farm; `clock_anchor`
  per cycle, settable once and only by the engine (as is the confirmed planting date); `expected_step_flags`;
  boundary shape check; settings `cycle_clock_anchor` and `require_block_boundary`; every settings change audited
  with its reason; engine read access to farms.
- Program `schema_version` 2: required `planting_window_days`, and a `readings` schedule per stage (M3-14).
- `@winfield/rules` `schedule-v2`: activation steps (receipt; plant within N days of supply), then the calendar from
  the anchor date; farm-local days in an IANA zone, stored in UTC; steps already overdue at generation returned as
  flags, never created; `reading` steps.
- Worker in three passes: activation steps and anchor; confirmed planting date from the first receipt; calendar.
- `@winfield/shared/geo`: polygon validation and area.
- API: farm `timezone` (required); block `boundary` on creation and `PUT /v1/blocks/{id}/boundary`; activation
  request and approval refuse an unmapped block (409 `block_boundary_required`) while the setting is on;
  `GET /v1/cycles/{id}/flags`; `GET /v1/settings` and `PUT /v1/settings/{key}` (super admin, reason, audited);
  planting date validated against the supply date and the farm's today.
- `docs/privacy-data-inventory.md`: the privacy-policy data list, including **block boundaries are location data**.
- Assumptions updated: M3-1, M3-6, M3-14, M4-5, M4-6, M4-9, M4-10; new M4-12 to M4-14.

### Ran (local, 2026-12-03)

| Command | Result |
|---|---|
| `pnpm db:test` | baseline **99/99**; baseline again with 007–010 **99/99**; 007 **32/32**; 008 **33/33**; 009 **21/21**; 010 **20/20**; concurrency **2/2** (database tests **207/207**); integration **113/113** |
| `pnpm test` | **91/91** (includes schedule-v2 19, geo 14, program 21) |
| lint, typecheck, types drift check, baseline check, audit-ignore check | pass |
| `pnpm audit --audit-level high` | no unignored high or critical (cross-spawn ignore until 2026-12-05, as before) |

New acceptance tests (`apps/api/test/cycles.db-test.ts`):

- At activation only receipt and planting are expected, and the anchor is recorded.
- The API role cannot set the anchor or the planting date.
- Planting dates before supply or in the future are refused.
- The calendar is built from the confirmed planting date in Nairobi local time.
- An old supply recorded late produces flags, not expected steps.
- A Europe/Berlin farm across the 29 March 2026 change gets due times at the right UTC instants.
- Invalid time zones are refused.
- An unmapped block cannot be put forward or approved, and invalid polygons are refused.
- Only a super admin can switch the boundary requirement off, with a reason, and the change is audited.
- With the anchor set to `supply_date`, a new cycle gets its calendar at once and keeps that anchor after the setting
  is switched back.
