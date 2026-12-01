// `pnpm db:test`: the database suite (owner ruling R2/R3, docs/assumptions.md).
// 1. Guard: refuses unless 127.0.0.1:5432 is the local compose database (scripts/lib/local-db.mjs).
// 2. database/run_all.sh, unchanged, with every PG* variable forced to the local compose values so that
//    nothing inherited from the shell can redirect psql. TEST_DB is forced to winfield_test.
// 3. Added database suites: database/tests/*_test.py (new files only; the baseline is never edited).
// 4. Integration tests (*.db-test.*): migration runner, per-role pools and the API against a migrated database.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { fileURLToPath } from 'node:url';
import { LOCAL, localAdmin } from './lib/local-db.mjs';
import { setLocalRoles } from './db-roles-local.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const TEST_DB = 'winfield_test';

if (process.env.TEST_DB && process.env.TEST_DB !== TEST_DB) {
  console.error(`Refusing: TEST_DB=${process.env.TEST_DB}. db:test only uses ${TEST_DB}.`);
  process.exit(1);
}
try {
  await (await localAdmin()).end();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PG')));
Object.assign(env, {
  PGHOST: LOCAL.host,
  PGPORT: String(LOCAL.port),
  PGUSER: LOCAL.user,
  PGPASSWORD: LOCAL.password,
  TEST_DB,
});

const results = [];
const run = (label, cmd, args, extraEnv = {}) => {
  console.log(`\n=== ${label} ===`);
  const r = spawnSync(cmd, args, { cwd: root, env: { ...env, ...extraEnv }, encoding: 'utf8' });
  process.stdout.write(r.stdout ?? '');
  process.stderr.write(r.stderr ?? '');
  const out = stripVTControlCharacters(r.stdout ?? '');
  const db = /(\d+)\/(\d+) passed/.exec(out);
  const vt = /Tests\s+(?:\d+ failed \| )?(\d+) passed \((\d+)\)/.exec(out);
  const m = db ?? vt;
  const filesFailed = /Test Files\s+(\d+) failed/.exec(out);
  results.push({
    label,
    ok: r.status === 0,
    isDb: Boolean(db),
    passed: m ? Number(m[1]) : 0,
    total: m ? Number(m[2]) : 0,
    filesFailed: filesFailed ? Number(filesFailed[1]) : 0,
  });
};

run('database/run_all.sh (baseline suite, unmodified)', 'bash', ['database/run_all.sh']);
// Roles are cluster-wide and exist once 001 has run; the tooling tests log in as them.
try {
  await setLocalRoles(process.env, () => {});
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
// Forward migrations (007+) on top of the baseline database, then the baseline suite again: proof that
// no later migration weakens what 001-006 guarantee (master prompt rule 7).
const forward = readdirSync(`${root}/database`)
  .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f) && Number(f.slice(0, 3)) >= 7)
  .sort();
if (forward.length) {
  for (const f of forward)
    run(`apply database/${f} to ${TEST_DB}`, 'psql', [
      '-X',
      '-q',
      '-1',
      '-v',
      'ON_ERROR_STOP=1',
      '-d',
      TEST_DB,
      '-f',
      `database/${f}`,
    ]);
  run(
    `database/tests/run_tests.py again, with ${forward.join(', ')} applied`,
    'python3',
    ['database/tests/run_tests.py'],
    {
      PGDATABASE: TEST_DB,
    },
  );
}
for (const f of readdirSync(`${root}/database/tests`)
  .filter((f) => /_test\.py$/.test(f))
  .sort())
  run(`database/tests/${f}`, 'python3', [`database/tests/${f}`], { PGDATABASE: TEST_DB });
// The integration tests import the workspace packages through their built output (a clean clone has none yet).
run('build workspace packages', 'pnpm', ['--filter', './packages/*', 'run', 'build']);
run('integration tests (migration runner, pools, API)', 'pnpm', [
  'exec',
  'vitest',
  'run',
  '--config',
  'vitest.db.config.ts',
]);

console.log('\n=== db:test summary ===');
let failed = false;
for (const r of results) {
  failed ||= !r.ok;
  console.log(
    `${r.ok ? 'PASS' : 'FAIL'}  ${r.label}${r.total ? `: ${r.passed}/${r.total}` : ''}${r.filesFailed ? ` (${r.filesFailed} test file(s) failed to run)` : ''}`,
  );
}
const db = results.filter((r) => r.isDb && !r.label.includes(' again, with '));
console.log(
  `database tests: ${db.reduce((a, r) => a + r.passed, 0)}/${db.reduce((a, r) => a + r.total, 0)} passed`,
);
process.exit(failed ? 1 : 0);
