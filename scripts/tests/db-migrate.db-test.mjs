// Migration runner tests (owner ruling R1). Each test uses a scratch database on the local compose server.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_DIR, migrate } from '../db-migrate.mjs';
import { localUrl, recreateLocalDb, rolePassword } from '../lib/local-db.mjs';

const DB = 'winfield_runner_test';
const url = localUrl(DB);
const quiet = () => {};
const baseline = readdirSync(DEFAULT_DIR)
  .filter((f) => /^\d{3}_.*\.sql$/.test(f))
  .sort();

const query = async (sql, params) => {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query(sql, params)).rows;
  } finally {
    await c.end();
  }
};
const copyBaseline = () => {
  const dir = mkdtempSync(join(tmpdir(), 'winfield-mig-'));
  for (const f of baseline) copyFileSync(join(DEFAULT_DIR, f), join(dir, f));
  return dir;
};

describe('pnpm db:migrate runner', () => {
  beforeEach(async () => {
    await recreateLocalDb(DB);
  });

  it('applies every migration in order from an empty database and records each SHA-256', async () => {
    const applied = await migrate({ url, log: quiet });
    expect(applied).toEqual(baseline);
    expect(baseline.slice(0, 6)).toEqual([
      '001_roles_extensions.sql',
      '002_schema.sql',
      '003_functions_triggers.sql',
      '004_observation_partitions.sql',
      '005_rls_grants.sql',
      '006_supporting_tables.sql',
    ]);
    const rows = await query('SELECT filename, sha256 FROM migrations.applied ORDER BY filename');
    expect(rows).toEqual(
      baseline.map((f) => ({
        filename: f,
        sha256: createHash('sha256')
          .update(readFileSync(join(DEFAULT_DIR, f)))
          .digest('hex'),
      })),
    );
    expect(await query(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'app'`)).toEqual([
      { n: expect.any(Number) },
    ]);
  });

  it('is idempotent: a second run applies nothing', async () => {
    await migrate({ url, log: quiet });
    expect(await migrate({ url, log: quiet })).toEqual([]);
  });

  it('does not load fixtures', async () => {
    await migrate({ url, log: quiet });
    expect(await query('SELECT count(*)::int AS n FROM app.users')).toEqual([{ n: 0 }]);
    expect(await query('SELECT count(*)::int AS n FROM app.farms')).toEqual([{ n: 0 }]);
  });

  it('refuses when an applied file has changed, before applying anything new', async () => {
    const dir = copyBaseline();
    await migrate({ url, dir, log: quiet });
    writeFileSync(
      join(dir, '003_functions_triggers.sql'),
      readFileSync(join(dir, '003_functions_triggers.sql'), 'utf8') + '\n-- edited\n',
    );
    writeFileSync(join(dir, '999_new.sql'), 'CREATE TABLE app.runner_probe(id int);');
    await expect(migrate({ url, dir, log: quiet })).rejects.toThrow(
      /003_functions_triggers\.sql changed after it was applied/,
    );
    expect(await query(`SELECT to_regclass('app.runner_probe') AS t`)).toEqual([{ t: null }]);
  });

  it('refuses when an applied file is missing', async () => {
    const dir = copyBaseline();
    await migrate({ url, dir, log: quiet });
    const { rmSync } = await import('node:fs');
    rmSync(join(dir, '006_supporting_tables.sql'));
    await expect(migrate({ url, dir, log: quiet })).rejects.toThrow(
      /006_supporting_tables\.sql was applied but is missing/,
    );
  });

  it('refuses a new file that sorts before an applied one', async () => {
    const dir = copyBaseline();
    await migrate({ url, dir, log: quiet });
    writeFileSync(join(dir, '003_zz_late.sql'), 'SELECT 1;');
    await expect(migrate({ url, dir, log: quiet })).rejects.toThrow(/out of order/);
  });

  it('rolls back a failing file completely and records nothing for it', async () => {
    const dir = copyBaseline();
    writeFileSync(join(dir, '999_broken.sql'), 'CREATE TABLE app.should_not_exist(id int);\nSELECT 1/0;');
    await expect(migrate({ url, dir, log: quiet })).rejects.toThrow(
      /999_broken\.sql failed and was rolled back/,
    );
    expect(await query(`SELECT to_regclass('app.should_not_exist') AS t`)).toEqual([{ t: null }]);
    expect(await query(`SELECT filename FROM migrations.applied WHERE filename = '999_broken.sql'`)).toEqual(
      [],
    );
    expect((await query('SELECT count(*)::int AS n FROM migrations.applied'))[0].n).toBe(baseline.length);
  });

  it('refuses to run as a service role', async () => {
    await migrate({ url, log: quiet });
    const asApi = localUrl(DB, 'app_api', rolePassword('app_api'));
    await expect(migrate({ url: asApi, log: quiet })).rejects.toThrow(
      /Refusing: connected as service role app_api/,
    );
  });

  it('refuses without DATABASE_URL_MIGRATE', async () => {
    await expect(migrate({ url: undefined, log: quiet })).rejects.toThrow(/DATABASE_URL_MIGRATE is not set/);
  });
});
