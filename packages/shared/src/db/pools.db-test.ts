// Per-role pool tests against the fixture database that database/run_all.sh leaves behind (winfield_test).
import { sql } from 'kysely';
import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error -- plain .mjs helper shared with the root database scripts
import { LOCAL, localUrl, rolePassword } from '../../../../scripts/lib/local-db.mjs';
import { ROLE_ENV, createDb, createPool, verifyPoolRole, type ServiceRole } from './index.js';

const TEST_DB = 'winfield_test';
const MGR_A1 = '00000000-0000-0000-0000-0000000000b2';
const roles = Object.keys(ROLE_ENV) as ServiceRole[];
const envFor = (role: ServiceRole, user: string = role, password: string = rolePassword(role)) => ({
  [ROLE_ENV[role]]: localUrl(TEST_DB, user, password),
});
const pools: pg.Pool[] = [];
const pool = (role: ServiceRole, env = envFor(role)) => {
  const p = createPool(role, { env, max: 2 });
  pools.push(p);
  return p;
};

afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
});

describe('per-role connection pools', () => {
  it.each(roles)('%s pool logs in as exactly that role, without superuser or BYPASSRLS', async (role) => {
    await expect(verifyPoolRole(pool(role), role)).resolves.toBeUndefined();
  });

  it('a pool pointed at the migration owner is rejected', async () => {
    const owner = pool('app_api', envFor('app_api', LOCAL.user, LOCAL.password));
    await expect(verifyPoolRole(owner, 'app_api')).rejects.toThrow(/connected as 'postgres' \(superuser\)/);
  });

  it('a pool for one role cannot pass as another', async () => {
    await expect(verifyPoolRole(pool('app_engine'), 'app_api')).rejects.toThrow(/connected as 'app_engine'/);
  });

  it('only reads its own variable; DATABASE_URL_MIGRATE is never used', () => {
    const env = { DATABASE_URL_MIGRATE: localUrl(TEST_DB) };
    expect(() => createPool('app_api', { env })).toThrow(/DATABASE_URL_API is not set/);
  });

  it('app_api with no user set sees no farms (setup guide Part 6.1 check)', async () => {
    const { rows } = await pool('app_api').query<{ n: number }>('SELECT count(*)::int AS n FROM app.farms');
    expect(rows[0]?.n).toBe(0);
  });

  it('app_api cannot read credentials (setup guide Part 6.1 check)', async () => {
    await expect(pool('app_api').query('SELECT * FROM app.user_credentials')).rejects.toThrow(
      /permission denied/,
    );
  });

  it('Part 6.1 safety limits are applied to app_api', async () => {
    const { rows } = await pool('app_api').query<{ s: string; i: string }>(
      `SELECT current_setting('statement_timeout') AS s, current_setting('idle_in_transaction_session_timeout') AS i`,
    );
    expect(rows[0]).toEqual({ s: '15s', i: '15s' });
  });

  it("typed Kysely query with a transaction-local user sees only that user's farm", async () => {
    const db = createDb(pool('app_api'));
    const farms = await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.user_id', ${MGR_A1}, true)`.execute(trx);
      return trx.selectFrom('farms').select(['id', 'name']).execute();
    });
    expect(farms).toEqual([{ id: '00000000-0000-0000-0000-0000000000f1', name: 'Farm A' }]);
    // the setting was transaction-local: the next statement on the pool sees nothing again
    const after = await db.selectFrom('farms').select('id').execute();
    expect(after).toEqual([]);
  });
});
