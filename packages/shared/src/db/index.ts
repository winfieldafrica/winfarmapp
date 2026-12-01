/**
 * Server-only database access (import from '@winfield/shared/db'; never from the mobile app).
 *
 * One pool per service role (addendum §C.2). A pool is created only from that role's own variable
 * (setup guide Part 6.3); DATABASE_URL_MIGRATE is never accepted, so no running service can connect as
 * the migration owner. verifyPoolRole() proves at startup that the pool really logs in as the expected,
 * non-privileged role and fails fast otherwise.
 *
 * Per-request identity (withUser, addendum §C.3) is added with authentication in M2.
 */
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { DB } from './schema.js';

export type { DB } from './schema.js';

export type ServiceRole = 'app_api' | 'app_engine' | 'app_ingest' | 'app_auth';

export const ROLE_ENV: Readonly<Record<ServiceRole, string>> = Object.freeze({
  app_api: 'DATABASE_URL_API',
  app_engine: 'DATABASE_URL_ENGINE',
  app_ingest: 'DATABASE_URL_INGEST',
  app_auth: 'DATABASE_URL_AUTH',
});

export interface PoolOptions {
  max?: number;
  env?: NodeJS.ProcessEnv;
}

export function createPool(role: ServiceRole, { max = 10, env = process.env }: PoolOptions = {}): pg.Pool {
  const name = ROLE_ENV[role];
  const connectionString = env[name];
  if (!connectionString) throw new Error(`${name} is not set`);
  return new pg.Pool({ connectionString, max, application_name: `winfield-${role}` });
}

/** Throws unless the pool logs in as exactly `role`, without superuser or BYPASSRLS. */
export async function verifyPoolRole(pool: pg.Pool, role: ServiceRole): Promise<void> {
  const { rows } = await pool.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
    'SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
  );
  const me = rows[0];
  if (!me || me.rolname !== role || me.rolsuper || me.rolbypassrls) {
    throw new Error(
      `Database pool for ${role} is connected as '${me?.rolname ?? 'unknown'}'` +
        `${me?.rolsuper ? ' (superuser)' : ''}${me?.rolbypassrls ? ' (bypasses RLS)' : ''}. ` +
        `Check ${ROLE_ENV[role]}; services must never connect as the migration owner.`,
    );
  }
}

/** Typed query builder. Every table is qualified with the `app` schema explicitly (no reliance on search_path). */
export function createDb(pool: pg.Pool): Kysely<DB> {
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) }).withSchema('app');
}
