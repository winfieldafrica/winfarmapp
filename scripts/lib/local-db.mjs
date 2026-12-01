// The local compose database, and the guard that keeps destructive tooling (db:test, local role
// passwords, type generation, runner tests) away from every other database.
//
// The guard does not trust configuration: connection details below are fixed (not read from the
// environment), and the server must also identify itself as the compose instance through the
// cluster_name set in compose.yaml. A staging or production server fails both checks.
import pg from 'pg';

export const LOCAL = Object.freeze({
  host: '127.0.0.1',
  port: 5432,
  user: 'postgres',
  password: 'local-dev-only',
  marker: 'winfield-local-compose',
});

export const ROLE_ENV = Object.freeze({
  app_api: 'DATABASE_URL_API',
  app_engine: 'DATABASE_URL_ENGINE',
  app_ingest: 'DATABASE_URL_INGEST',
  app_auth: 'DATABASE_URL_AUTH',
});

export const localUrl = (database, user = LOCAL.user, password = LOCAL.password) =>
  `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${LOCAL.host}:${LOCAL.port}/${database}`;

/** Throws unless the connected server is the local compose database. */
export async function assertLocalCompose(client) {
  const { rows } = await client.query(`SELECT current_setting('cluster_name') AS marker`);
  if (rows[0]?.marker !== LOCAL.marker) {
    throw new Error(
      `Refusing: ${LOCAL.host}:${LOCAL.port} is not the local compose database ` +
        `(cluster_name is '${rows[0]?.marker ?? ''}', expected '${LOCAL.marker}'). Start it with: docker compose up -d`,
    );
  }
}

/** Opens a superuser connection to the local compose database after passing the guard. */
export async function localAdmin(database = 'postgres') {
  const client = new pg.Client({
    connectionString: localUrl(database),
    application_name: 'winfield-local-tooling',
  });
  await client.connect();
  try {
    await assertLocalCompose(client);
  } catch (e) {
    await client.end();
    throw e;
  }
  return client;
}

/** Drops and recreates a scratch database on the local compose server (guarded). */
export async function recreateLocalDb(name) {
  if (!/^winfield_[a-z0-9_]+$/.test(name) || name === 'winfield')
    throw new Error(`Refusing to recreate database '${name}'`);
  const admin = await localAdmin();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
}

/** Password for a role, taken from its DATABASE_URL_* variable (.env). Host/port in that URL are ignored. */
export function rolePassword(role, env = process.env) {
  const url = env[ROLE_ENV[role]];
  if (!url) throw new Error(`${ROLE_ENV[role]} is not set. For local work: cp .env.example .env`);
  const password = decodeURIComponent(new URL(url).password);
  if (!password) throw new Error(`${ROLE_ENV[role]} has no password`);
  return password;
}
