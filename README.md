# Winfield Farmer App

Multi-crop farm operations system in which Winfield controls activation. Start with `docs/`:
the build spec, the backend/security addendum (wins on conflict), and the setup and deployment guide.

## Local development

```bash
cp .env.example .env
pnpm install
docker compose up -d
pnpm db:migrate        # applies database/NNN_*.sql as the migration owner
pnpm db:roles:local    # local only: gives the service roles LOGIN with the passwords from .env
pnpm keys:local        # local only: generates real JWT and field-encryption keys into .env
pnpm bootstrap:admin   # creates the first super admin (once ever)
pnpm db:test           # local only: full database suite (refuses any server but the compose one)
pnpm dev
```

Root commands (setup guide Part 4): `pnpm install`, `docker compose up -d`, `pnpm db:migrate`, `pnpm db:test`,
`pnpm test`, `pnpm e2e`, `pnpm bootstrap:admin`, `pnpm dev`. Also `pnpm lint`, `pnpm typecheck`,
`pnpm check:db-baseline`, `pnpm db:types` (regenerate Kysely types), `pnpm db:types:check`.

`database/` is the supplied, tested baseline. Never edit files `001`–`006` or the supplied tests; add a new
`007_…` migration with new tests instead. Build progress and evidence: `docs/build-report.md`;
decisions: `docs/assumptions.md`.
