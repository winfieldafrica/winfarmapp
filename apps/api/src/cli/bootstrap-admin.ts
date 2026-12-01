/**
 * `pnpm bootstrap:admin`: creates the first Winfield super admin (setup guide Part 5 step 5 and 6.6).
 * Runs through the login service role (app_auth) and app.bootstrap_super_admin, which refuses if a super admin
 * has ever existed, so it never needs the migration owner login and cannot be used twice.
 * MFA is enrolled at first sign-in (required for every Winfield role).
 */
import { createDb, createPool, verifyPoolRole } from '@winfield/shared/db';
import { api } from '@winfield/shared';
import { sql } from 'kysely';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { single } from '../common/errors.js';
import { HibpChecker, noBreachCheck } from '../crypto/breached.js';
import { hashPassword } from '../crypto/passwords.js';

export async function bootstrapSuperAdmin(
  input: { email: string; displayName: string; password: string },
  env = process.env,
): Promise<string> {
  const email = api.email.parse(input.email);
  const password = api.password.parse(input.password);
  const displayName = api.displayName.parse(input.displayName);
  const checker =
    env['BREACHED_PASSWORD_CHECK'] === 'off' && env['NODE_ENV'] !== 'production'
      ? noBreachCheck
      : new HibpChecker();
  const breached = await checker.isBreached(password);
  if (breached) throw new Error('This password has appeared in a data breach. Choose a different one.');
  if (breached === null) console.warn('warning: breached-password check unavailable; continuing without it');
  const pool = createPool('app_auth', { env, max: 1 });
  try {
    await verifyPoolRole(pool, 'app_auth');
    const hash = await hashPassword(password);
    const r = await sql<{
      id: string;
    }>`SELECT app.bootstrap_super_admin(${email}, ${displayName}, ${hash}) AS id`.execute(createDb(pool));
    return single(r.rows).id;
  } finally {
    await pool.end();
  }
}

async function prompt(): Promise<{ email: string; displayName: string; password: string }> {
  if (!stdin.isTTY) {
    // Non-interactive (piped) input: three lines, email / display name / password.
    let text = '';
    for await (const chunk of stdin) text += String(chunk);
    const [email = '', displayName = '', password = ''] = text.split(/\r?\n/);
    return { email, displayName, password };
  }
  const rl = createInterface({ input: stdin, output: stdout, terminal: stdin.isTTY });
  const email = await rl.question('Super admin email: ');
  const displayName = await rl.question('Display name: ');
  let muted = false;
  const write = (stdout as unknown as { write: (s: string) => boolean }).write.bind(stdout);
  (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
    if (!muted) write(s);
  };
  stdout.write('Password (min 12 characters, not shown): ');
  muted = true;
  const password = await rl.question('');
  muted = false;
  stdout.write('\n');
  rl.close();
  return { email, displayName, password };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await bootstrapSuperAdmin(await prompt());
    console.log('super admin created. Sign in and set up two-step sign-in.');
  } catch (e) {
    const msg =
      (e as { issues?: { message: string }[] }).issues?.map((i) => i.message).join('; ') ??
      (e as Error).message;
    console.error(`bootstrap failed: ${msg}`);
    process.exit(1);
  }
}
