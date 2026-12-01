// `pnpm db:migrate`: forward-only migration runner (owner ruling, docs/assumptions.md R1).
// - Connects only with DATABASE_URL_MIGRATE and refuses to run as any service role.
// - Applies database/NNN_*.sql in order, one transaction per file, recording each file's SHA-256.
// - Refuses before applying anything if an applied file changed, disappeared, or a new file sorts before it.
// - Never drops anything and never loads fixtures (tests/ is not read).
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const SERVICE_ROLES = ['app_api', 'app_engine', 'app_ingest', 'app_auth', 'app_readonly'];
export const DEFAULT_DIR = fileURLToPath(new URL('../database/', import.meta.url));

export async function migrate({ url, dir = DEFAULT_DIR, log = console.log }) {
  if (!url) throw new Error('DATABASE_URL_MIGRATE is not set (migration owner connection string).');
  const files = readdirSync(dir)
    .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((name) => {
      const sql = readFileSync(join(dir, name));
      return { name, sql: sql.toString('utf8'), sha: createHash('sha256').update(sql).digest('hex') };
    });
  const client = new pg.Client({ connectionString: url, application_name: 'winfield-migrate' });
  await client.connect();
  try {
    const me = (
      await client.query(`SELECT rolname, rolsuper, rolcreaterole FROM pg_roles WHERE rolname = current_user`)
    ).rows[0];
    if (SERVICE_ROLES.includes(me.rolname))
      throw new Error(
        `Refusing: connected as service role ${me.rolname}. Migrations run only as the migration owner.`,
      );
    const owner = (
      await client.query(`SELECT pg_get_userbyid(nspowner) AS o FROM pg_namespace WHERE nspname = 'app'`)
    ).rows[0]?.o;
    if (owner ? owner !== me.rolname && !me.rolsuper : !me.rolsuper && !me.rolcreaterole)
      throw new Error(
        `Refusing: ${me.rolname} is not the migration owner${owner ? ` (schema app is owned by ${owner})` : ''}.`,
      );

    await client.query(`SELECT pg_advisory_lock(hashtext('winfield-migrate'))`);
    await client.query(`CREATE SCHEMA IF NOT EXISTS migrations;
      REVOKE ALL ON SCHEMA migrations FROM PUBLIC;
      CREATE TABLE IF NOT EXISTS migrations.applied (
        filename text PRIMARY KEY, sha256 text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now(), applied_by text NOT NULL DEFAULT current_user)`);
    const applied = new Map(
      (await client.query(`SELECT filename, sha256 FROM migrations.applied`)).rows.map((r) => [
        r.filename,
        r.sha256,
      ]),
    );

    const problems = [];
    const onDisk = new Set(files.map((f) => f.name));
    for (const name of applied.keys())
      if (!onDisk.has(name)) problems.push(`${name} was applied but is missing from ${dir}`);
    for (const f of files)
      if (applied.has(f.name) && applied.get(f.name) !== f.sha)
        problems.push(`${f.name} changed after it was applied (checksum mismatch)`);
    const lastApplied = [...applied.keys()].sort().at(-1);
    const pending = files.filter((f) => !applied.has(f.name));
    for (const f of pending)
      if (lastApplied && f.name < lastApplied)
        problems.push(`${f.name} is new but sorts before already-applied ${lastApplied} (out of order)`);
    if (problems.length) throw new Error(`Refusing to migrate:\n  - ${problems.join('\n  - ')}`);

    for (const f of pending) {
      try {
        await client.query('BEGIN');
        await client.query(f.sql);
        await client.query('INSERT INTO migrations.applied(filename, sha256) VALUES ($1, $2)', [
          f.name,
          f.sha,
        ]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`${f.name} failed and was rolled back: ${e.message}`, { cause: e });
      }
      await client.query('RESET search_path; RESET ROLE');
      log(`applied ${f.name}`);
    }
    log(`${pending.length} applied, ${files.length - pending.length} already up to date.`);
    return pending.map((f) => f.name);
  } finally {
    await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  migrate({ url: process.env.DATABASE_URL_MIGRATE }).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
