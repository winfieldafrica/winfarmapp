// `pnpm db:roles:local`: LOCAL ONLY. Gives the service roles LOGIN and the passwords from .env
// (DATABASE_URL_* variables), plus the safety limits from setup guide Part 6.1.
// Staging/production set these in the provider console (Part 6.1); this script refuses any other server.
import { fileURLToPath } from 'node:url';
import { ROLE_ENV, localAdmin, rolePassword } from './lib/local-db.mjs';

// Setup guide Part 6.1 "safety limits", copied exactly.
const LIMITS = {
  app_api: [
    "SET statement_timeout = '15s'",
    "SET idle_in_transaction_session_timeout = '15s'",
    'CONNECTION LIMIT 40',
  ],
  app_engine: ["SET statement_timeout = '60s'"],
  app_ingest: ["SET statement_timeout = '10s'"],
  app_auth: ["SET statement_timeout = '10s'"],
};

export async function setLocalRoles(env = process.env, log = console.log) {
  const admin = await localAdmin();
  try {
    for (const role of Object.keys(ROLE_ENV)) {
      const exists = (await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount;
      if (!exists) throw new Error(`Role ${role} does not exist yet. Run pnpm db:migrate first.`);
      await admin.query(`ALTER ROLE ${role} LOGIN PASSWORD ${admin.escapeLiteral(rolePassword(role, env))}`);
      for (const limit of LIMITS[role]) await admin.query(`ALTER ROLE ${role} ${limit}`);
      log(`local role ${role}: LOGIN, password from ${ROLE_ENV[role]}, Part 6.1 limits`);
    }
  } finally {
    await admin.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  setLocalRoles().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
