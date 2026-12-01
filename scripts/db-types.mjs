// `pnpm db:types`: regenerates packages/shared/src/db/schema.ts (Kysely types) from the real schema.
// `pnpm db:types:check`: fails if the committed file differs from what the migrations produce (CI).
// Types come from a throwaway database on the local compose server, migrated from scratch by the same
// runner as production, so they never depend on the state of anyone's dev database.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from './db-migrate.mjs';
import { localUrl, recreateLocalDb } from './lib/local-db.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const target = join(root, 'packages/shared/src/db/schema.ts');
const check = process.argv.includes('--check');
const DB = 'winfield_types';

const sh = (cmd, args) => {
  const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed`);
};

try {
  await recreateLocalDb(DB);
  await migrate({ url: localUrl(DB), log: () => {} });
  const tmp = mkdtempSync(join(tmpdir(), 'winfield-types-'));
  const out = check ? join(tmp, 'schema.ts') : target;
  sh('pnpm', [
    'exec',
    'kysely-codegen',
    '--dialect',
    'postgres',
    '--url',
    localUrl(DB),
    '--default-schema',
    'app',
    '--include-pattern',
    'app.*',
    '--exclude-pattern',
    'app.observations_*',
    '--log-level',
    'warn',
    '--out-file',
    out,
  ]);
  sh('pnpm', [
    'exec',
    'prettier',
    '--config',
    join(root, '.prettierrc.json'),
    '--write',
    '--log-level',
    'warn',
    out,
  ]);
  if (check) {
    const same = readFileSync(out, 'utf8') === readFileSync(target, 'utf8');
    rmSync(tmp, { recursive: true });
    if (!same)
      throw new Error(
        'packages/shared/src/db/schema.ts is out of date with the migrations. Run: pnpm db:types',
      );
    console.log('Kysely types match the migrated schema.');
  } else {
    rmSync(tmp, { recursive: true });
    console.log(`wrote ${target}`);
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
