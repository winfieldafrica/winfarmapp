/**
 * Shared integration-test harness: a freshly migrated database on the local compose server, the real API in
 * process, and helpers that go through the real flows (bootstrap, staff invitations, MFA enrolment).
 */
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { generate as totp } from 'otplib';
import pg from 'pg';
// @ts-expect-error -- plain .mjs helpers shared with the root database scripts
import { localUrl, recreateLocalDb, rolePassword } from '../../../scripts/lib/local-db.mjs';
// @ts-expect-error -- plain .mjs helper shared with the root database scripts
import { migrate } from '../../../scripts/db-migrate.mjs';
import { createApp } from '../src/app.js';
import { bootstrapSuperAdmin } from '../src/cli/bootstrap-admin.js';
import { MemoryMailer } from '../src/common/mailer.js';
import { MemoryRateLimiter } from '../src/common/rate-limit.js';
import { loadApiConfig } from '../src/config.js';

export const PW = 'correct horse battery staple';

export interface Harness {
  db: string;
  env: Record<string, string>;
  entitlementPublicKey: string;
  createdUser(email: string): Promise<string>;
  inviteToFarm(farmId: string, by: string, email: string, role: 'owner' | 'manager'): Promise<string>;
  app: NestFastifyApplication;
  admin: pg.Client;
  mailer: MemoryMailer;
  call(
    method: string,
    url: string,
    token?: string,
    payload?: unknown,
  ): Promise<{ status: number; body: any }>;
  signIn(email: string): Promise<string>;
  staff(email: string, role: string): Promise<string>;
  superToken: string;
  close(): Promise<void>;
}

export async function startHarness(db: string): Promise<Harness> {
  await recreateLocalDb(db);
  await migrate({ url: localUrl(db), log: () => {} });
  const admin = new pg.Client({ connectionString: localUrl(db) });
  await admin.connect();
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
  const ent = generateKeyPairSync('ed25519');
  const entitlementPublicKey = ent.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const env = {
    NODE_ENV: 'test',
    ENTITLEMENT_PRIVATE_KEY: ent.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    DATABASE_URL_API: localUrl(db, 'app_api', rolePassword('app_api')),
    DATABASE_URL_AUTH: localUrl(db, 'app_auth', rolePassword('app_auth')),
    JWT_ACCESS_PRIVATE_KEY: await exportPKCS8(privateKey),
    JWT_ACCESS_PUBLIC_KEY: await exportSPKI(publicKey),
    FIELD_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    APP_BASE_URL: 'https://app.example.test',
    EMAIL_FROM: 'no-reply@example.test',
    BREACHED_PASSWORD_CHECK: 'off',
  };
  const mailer = new MemoryMailer();
  let nowMs = Date.now();
  const clock = { now: () => new Date(nowMs) };
  const { app } = await createApp({
    config: loadApiConfig(env),
    mailer,
    clock,
    rateLimiter: new MemoryRateLimiter(),
    breached: { isBreached: async () => false },
  });
  const secrets = new Map<string, string>();
  let ip = 0;

  const call = async (method: string, url: string, token?: string, payload?: unknown) => {
    const r = await app
      .getHttpAdapter()
      .getInstance()
      .inject({
        method: method as 'GET',
        url,
        remoteAddress: `10.2.${Math.floor(++ip / 250)}.${ip % 250}`,
        headers: token ? { authorization: `Bearer ${token}` } : {},
        ...(payload === undefined ? {} : { payload: payload as object }),
      });
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : undefined };
  };
  const code = (secret: string): Promise<string> => totp({ secret, epoch: Math.floor(nowMs / 1000) });
  const signIn = async (email: string): Promise<string> => {
    let s = (await call('POST', '/v1/auth/login', undefined, { email, password: PW })).body;
    nowMs += 30_000;
    if (s.status === 'mfa_enrollment_required') {
      const start = await call('POST', '/v1/auth/mfa/enroll/start', undefined, {
        enroll_token: s.enroll_token,
      });
      secrets.set(email, start.body.secret);
      s = (
        await call('POST', '/v1/auth/mfa/enroll/confirm', undefined, {
          enroll_token: s.enroll_token,
          code: await code(start.body.secret),
        })
      ).body;
    } else if (s.status === 'mfa_required') {
      s = (
        await call('POST', '/v1/auth/mfa/verify', undefined, {
          mfa_token: s.mfa_token,
          code: await code(secrets.get(email)!),
        })
      ).body;
    }
    if (s.status !== 'ok') throw new Error(`sign-in ${email}: ${JSON.stringify(s)}`);
    return s.access_token;
  };
  const tokenFor = (to: string) => {
    const m = [...mailer.sent].reverse().find((x) => x.to === to.toLowerCase());
    const t = m && /#token=([A-Za-z0-9_-]+)/.exec(m.text)?.[1];
    if (!t) throw new Error(`no invitation mail for ${to}`);
    return t;
  };

  await bootstrapSuperAdmin({ email: 'super@wf.test', displayName: 'Super', password: PW }, env);
  const superToken = await signIn('super@wf.test');
  const staff = async (email: string, role: string) => {
    const inv = await call('POST', '/v1/staff-invites', superToken, { email, winfield_role: role });
    if (inv.status !== 201) throw new Error(`staff invite ${email}: ${JSON.stringify(inv.body)}`);
    const acc = await call('POST', '/v1/staff-invites/accept', undefined, {
      token: tokenFor(email),
      display_name: email.split('@')[0],
      password: PW,
    });
    if (acc.status !== 201) throw new Error(`staff accept ${email}: ${JSON.stringify(acc.body)}`);
    return signIn(email);
  };
  const userIdOf = async (email: string) =>
    (await admin.query('SELECT id FROM app.users WHERE email = $1', [email.toLowerCase()])).rows[0]
      .id as string;
  const inviteToFarm = async (farmId: string, by: string, email: string, role: 'owner' | 'manager') => {
    const inv = await call('POST', `/v1/farms/${farmId}/invites`, by, { email, farm_role: role });
    if (inv.status !== 201) throw new Error(`invite ${email}: ${JSON.stringify(inv.body)}`);
    const acc = await call('POST', '/v1/invites/accept', undefined, {
      token: tokenFor(email),
      display_name: email.split('@')[0],
      password: PW,
    });
    if (acc.status !== 201) throw new Error(`accept ${email}: ${JSON.stringify(acc.body)}`);
    return signIn(email);
  };
  return {
    db,
    env,
    entitlementPublicKey,
    createdUser: userIdOf,
    inviteToFarm,
    app,
    admin,
    mailer,
    call,
    signIn,
    staff,
    superToken,
    close: async () => {
      await app.close();
      await admin.end();
    },
  };
}
