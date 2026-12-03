/**
 * M2 integration tests: the real API (NestJS + Fastify, in-process) against a freshly migrated database on the
 * local compose server, logged in as app_api / app_auth. Everything is set up through the API itself
 * (bootstrap, staff invitations, farm onboarding, invitations, MFA enrolment); the superuser connection is used
 * only to simulate events with no API yet (deactivating a user, an invitation reaching its expiry).
 */
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { generate as totp } from 'otplib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error -- plain .mjs helpers shared with the root database scripts
import { localUrl, recreateLocalDb, rolePassword } from '../../../scripts/lib/local-db.mjs';
// @ts-expect-error -- plain .mjs helper shared with the root database scripts
import { migrate } from '../../../scripts/db-migrate.mjs';
import { ACCESS } from '../src/auth/access.js';
import { CONTROLLERS, createApp, type RegisteredRoute } from '../src/app.js';
import { TokenSigner } from '../src/auth/jwt.js';
import { MemoryMailer } from '../src/common/mailer.js';
import { MemoryRateLimiter } from '../src/common/rate-limit.js';
import { loadApiConfig } from '../src/config.js';
import { bootstrapSuperAdmin } from '../src/cli/bootstrap-admin.js';
import { ROUTES } from '../src/openapi.js';

const DB = 'winfield_api_test';
const PW = 'correct horse battery staple';
let nowMs = Date.now();
const clock = { now: () => new Date(nowMs) };
const mailer = new MemoryMailer();
const BREACHED_PW = 'this password was leaked';
const breached = { isBreached: async (pw: string) => pw === BREACHED_PW };
let app: NestFastifyApplication;
let routes: RegisteredRoute[];
let admin: pg.Client;
let signer: TokenSigner;
let env: Record<string, string>;
const secrets = new Map<string, string>(); // email -> TOTP secret, as an authenticator app would hold it

type Res = { status: number; body: any };
async function call(
  method: string,
  url: string,
  token?: string,
  payload?: unknown,
  ip = '10.0.0.1',
): Promise<Res> {
  const r = await app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: method as 'GET',
      url,
      remoteAddress: ip,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : undefined };
}
const code = (secret: string): Promise<string> => totp({ secret, epoch: Math.floor(nowMs / 1000) });
const nextStep = () => {
  nowMs += 30_000; // a TOTP code can be used once; move to the next 30-second period
};
const lastToken = (to: string) => {
  const m = [...mailer.sent].reverse().find((x) => x.to === to.toLowerCase());
  const t = m && /#token=([A-Za-z0-9_-]+)/.exec(m.text)?.[1];
  if (!t) throw new Error(`no invitation mail for ${to}`);
  return t;
};
let ipSeq = 0;
const freshIp = () => `10.1.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;

/** Signs in through the real flow, enrolling MFA on first use where required. Returns the session. */
async function signIn(email: string, password = PW): Promise<{ access: string; refresh: string }> {
  const ip = freshIp();
  const r = await call('POST', '/v1/auth/login', undefined, { email, password }, ip);
  if (r.status !== 200) throw new Error(`login ${email}: ${r.status} ${JSON.stringify(r.body)}`);
  let s = r.body;
  if (s.status === 'mfa_enrollment_required') {
    const start = await call(
      'POST',
      '/v1/auth/mfa/enroll/start',
      undefined,
      { enroll_token: s.enroll_token },
      ip,
    );
    secrets.set(email, start.body.secret);
    nextStep();
    s = (
      await call(
        'POST',
        '/v1/auth/mfa/enroll/confirm',
        undefined,
        { enroll_token: s.enroll_token, code: await code(start.body.secret) },
        ip,
      )
    ).body;
  } else if (s.status === 'mfa_required') {
    nextStep();
    s = (
      await call(
        'POST',
        '/v1/auth/mfa/verify',
        undefined,
        { mfa_token: s.mfa_token, code: await code(secrets.get(email)!) },
        ip,
      )
    ).body;
  }
  if (s.status !== 'ok') throw new Error(`sign-in ${email} did not finish: ${JSON.stringify(s)}`);
  return { access: s.access_token, refresh: s.refresh_token };
}
const userId = async (email: string) =>
  (await admin.query('SELECT id FROM app.users WHERE email = $1', [email])).rows[0].id as string;

// Fixture world, created through the API.
const W: Record<string, any> = {};

beforeAll(async () => {
  await recreateLocalDb(DB);
  await migrate({ url: localUrl(DB), log: () => {} });
  admin = new pg.Client({ connectionString: localUrl(DB) });
  await admin.connect();
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
  env = {
    NODE_ENV: 'test',
    DATABASE_URL_API: localUrl(DB, 'app_api', rolePassword('app_api')),
    DATABASE_URL_AUTH: localUrl(DB, 'app_auth', rolePassword('app_auth')),
    JWT_ACCESS_PRIVATE_KEY: await exportPKCS8(privateKey),
    JWT_ACCESS_PUBLIC_KEY: await exportSPKI(publicKey),
    FIELD_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    ENTITLEMENT_PRIVATE_KEY: generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString(),
    APP_BASE_URL: 'https://app.example.test',
    EMAIL_FROM: 'no-reply@example.test',
    BREACHED_PASSWORD_CHECK: 'off', // the API gets the fake checker below; bootstrap must not call out in tests
  };
  signer = await TokenSigner.fromPem(env.JWT_ACCESS_PRIVATE_KEY!, env.JWT_ACCESS_PUBLIC_KEY!);
  ({ app, routes } = await createApp({
    config: loadApiConfig(env),
    mailer,
    clock,
    rateLimiter: new MemoryRateLimiter(),
    breached,
  }));

  // Super admin via the bootstrap command's own function, then staff and two farms through the API.
  await bootstrapSuperAdmin({ email: 'super@wf.test', displayName: 'Super', password: PW }, env);
  W.super = await signIn('super@wf.test');
  for (const [email, role] of [
    ['ops1@wf.test', 'operations'],
    ['agro1@wf.test', 'agronomist'],
    ['analyst@wf.test', 'analyst'],
  ]) {
    expect(
      (await call('POST', '/v1/staff-invites', W.super.access, { email, winfield_role: role })).status,
    ).toBe(201);
    expect(
      (
        await call(
          'POST',
          '/v1/staff-invites/accept',
          undefined,
          { token: lastToken(email!), display_name: role, password: PW },
          freshIp(),
        )
      ).status,
    ).toBe(201);
  }
  W.ops = await signIn('ops1@wf.test');
  W.agro = await signIn('agro1@wf.test');
  W.analyst = await signIn('analyst@wf.test');

  for (const f of ['A', 'B']) {
    const farm = await call('POST', '/v1/farms', W.ops.access, {
      name: `Farm ${f}`,
      country: 'KE',
      timezone: 'Africa/Nairobi',
    });
    expect(farm.status).toBe(201);
    W[`farm${f}`] = farm.body.id;
    W[`block${f}`] = (
      await call('POST', `/v1/farms/${farm.body.id}/blocks`, W.ops.access, { name: `${f}1` })
    ).body.id;
    await call('POST', `/v1/farms/${farm.body.id}/invites`, W.ops.access, {
      email: `owner${f}@farm.test`,
      farm_role: 'owner',
    });
    expect(
      (
        await call(
          'POST',
          '/v1/invites/accept',
          undefined,
          { token: lastToken(`owner${f}@farm.test`), display_name: `Owner ${f}`, password: PW },
          freshIp(),
        )
      ).status,
    ).toBe(201);
    W[`owner${f}`] = await signIn(`owner${f}@farm.test`);
    for (const n of [1, 2]) {
      const email = `mgr${f}${n}@farm.test`;
      expect(
        (
          await call('POST', `/v1/farms/${farm.body.id}/invites`, W[`owner${f}`].access, {
            email,
            farm_role: 'manager',
          })
        ).status,
      ).toBe(201);
      expect(
        (
          await call(
            'POST',
            '/v1/invites/accept',
            undefined,
            { token: lastToken(email), display_name: `Manager ${f}${n}`, password: PW },
            freshIp(),
          )
        ).status,
      ).toBe(201);
      W[`mgr${f}${n}`] = await signIn(email);
    }
    const assign = await call('PUT', `/v1/blocks/${W[`block${f}`]}/managers`, W[`owner${f}`].access, {
      user_ids: [await userId(`mgr${f}1@farm.test`)],
    });
    expect(assign.status).toBe(200);
  }
}, 180_000);

afterAll(async () => {
  await app?.close();
  await admin?.end();
});

describe('onboarding through the API', () => {
  it('managers do not need MFA; owners and Winfield staff were made to enrol it', async () => {
    expect(secrets.has('mgrA1@farm.test')).toBe(false);
    for (const e of ['super@wf.test', 'ops1@wf.test', 'ownerA@farm.test']) expect(secrets.has(e)).toBe(true);
  });

  it('the team lists the owner and both managers with block assignments, without emails', async () => {
    const r = await call('GET', `/v1/farms/${W.farmA}/team`, W.ownerA.access);
    expect(r.status).toBe(200);
    expect(r.body.map((m: any) => [m.display_name, m.farm_role])).toEqual([
      ['Owner A', 'owner'],
      ['Manager A1', 'manager'],
      ['Manager A2', 'manager'],
    ]);
    expect(JSON.stringify(r.body)).not.toContain('@');
    expect(r.body.find((m: any) => m.display_name === 'Manager A1').block_ids).toEqual([W.blockA]);
  });

  it('/v1/me reflects roles and memberships', async () => {
    const r = await call('GET', '/v1/me', W.ownerA.access);
    expect(r.body).toMatchObject({
      email: 'ownera@farm.test',
      kind: 'farm',
      winfield_role: null,
      mfa_required: true,
    });
    expect(r.body.memberships).toEqual([{ farm_id: W.farmA, farm_role: 'owner' }]);
  });
});

describe('ACCEPTANCE: a user from farm A can never read farm B through any endpoint', () => {
  const sub = (path: string) =>
    path
      .replace('{farmId}', W.farmB)
      .replace('{blockId}', W.blockB)
      .replace('{userId}', '00000000-0000-0000-0000-0000000000b9');
  const bodyFor = (path: string, method: string) =>
    path.endsWith('/invites')
      ? { email: 'x@farm.test', farm_role: 'manager' }
      : path.endsWith('/managers')
        ? { user_ids: [] }
        : method === 'post'
          ? { name: 'X' }
          : undefined;

  it('every route that names a farm or block refuses farm A users (owner and manager) for farm B', async () => {
    const scoped = ROUTES.filter((r) => r.path.includes('{farmId}') || r.path.includes('{blockId}'));
    expect(scoped.length).toBeGreaterThanOrEqual(7);
    for (const who of ['ownerA', 'mgrA1', 'mgrA2']) {
      for (const r of scoped) {
        const res = await call(r.method.toUpperCase(), sub(r.path), W[who].access, bodyFor(r.path, r.method));
        expect([403, 404], `${who} ${r.method} ${r.path} -> ${res.status}`).toContain(res.status);
      }
    }
  });

  it('list endpoints show farm A users only their own farm', async () => {
    for (const who of ['ownerA', 'mgrA1']) {
      const r = await call('GET', '/v1/farms', W[who].access);
      expect(r.body.map((f: any) => f.id)).toEqual([W.farmA]);
    }
  });

  it('nothing about farm B changed after those attempts', async () => {
    const team = await call('GET', `/v1/farms/${W.farmB}/team`, W.ownerB.access);
    expect(team.body).toHaveLength(3);
    expect(
      (await admin.query('SELECT count(*)::int AS n FROM app.farm_invites WHERE farm_id = $1', [W.farmB]))
        .rows[0].n,
    ).toBe(3);
  });

  it('the denied attempts are in the audit log', async () => {
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM app.audit_log WHERE result = 'denied' AND farm_id = $1 AND actor_id = $2`,
      [W.farmB, await userId('ownera@farm.test')],
    );
    expect(rows[0].n).toBeGreaterThan(0);
  });

  it('Winfield staff can read farm B; an analyst cannot change it', async () => {
    expect((await call('GET', `/v1/farms/${W.farmB}`, W.analyst.access)).status).toBe(200);
    expect((await call('POST', `/v1/farms/${W.farmB}/blocks`, W.analyst.access, { name: 'X' })).status).toBe(
      403,
    );
    expect(
      (
        await call('POST', '/v1/farms', W.agro.access, {
          name: 'Nope',
          country: 'KE',
          timezone: 'Africa/Nairobi',
        })
      ).status,
    ).toBe(403);
  });
});

describe('ACCEPTANCE: revoked membership fails on the very next request', () => {
  it('a manager removed by the owner loses access with the same, still-valid access token', async () => {
    const token = W.mgrA2.access;
    expect((await call('GET', `/v1/farms/${W.farmA}`, token)).status).toBe(200);
    expect(
      (
        await call(
          'DELETE',
          `/v1/farms/${W.farmA}/members/${await userId('mgra2@farm.test')}`,
          W.ownerA.access,
        )
      ).status,
    ).toBe(204);
    expect((await call('GET', `/v1/farms/${W.farmA}`, token)).status).toBe(404);
    expect((await call('GET', `/v1/farms/${W.farmA}/blocks`, token)).status).toBe(404);
    expect((await call('GET', '/v1/farms', token)).body).toEqual([]);
  });

  it('a deactivated person is refused on the next request, and cannot refresh', async () => {
    const s = await signIn('mgrB2@farm.test');
    expect((await call('GET', '/v1/me', s.access)).status).toBe(200);
    await admin.query(`UPDATE app.users SET is_active = false WHERE email = 'mgrb2@farm.test'`);
    expect((await call('GET', '/v1/me', s.access)).status).toBe(401);
    expect((await call('POST', '/v1/auth/refresh', undefined, { refresh_token: s.refresh })).status).toBe(
      401,
    );
    expect(
      (await call('POST', '/v1/auth/login', undefined, { email: 'mgrB2@farm.test', password: PW }, freshIp()))
        .status,
    ).toBe(401);
  });

  it('an owner cannot remove another owner or themselves through the manager path', async () => {
    expect(
      (
        await call(
          'DELETE',
          `/v1/farms/${W.farmA}/members/${await userId('ownera@farm.test')}`,
          W.ownerA.access,
        )
      ).status,
    ).toBe(404);
  });
});

describe('ACCEPTANCE: refresh-token reuse revokes the whole family', () => {
  it('rotating works; replaying a used token revokes every token in the family', async () => {
    const s = await signIn('mgrA1@farm.test');
    const r1 = await call('POST', '/v1/auth/refresh', undefined, { refresh_token: s.refresh });
    expect(r1.status).toBe(200);
    expect(r1.body.refresh_token).not.toBe(s.refresh);
    const r2 = await call('POST', '/v1/auth/refresh', undefined, { refresh_token: r1.body.refresh_token });
    expect(r2.status).toBe(200);

    const replay = await call('POST', '/v1/auth/refresh', undefined, { refresh_token: s.refresh });
    expect(replay).toMatchObject({ status: 401, body: { code: 'session_revoked' } });
    // The newest token, never used, is dead too.
    expect(
      (await call('POST', '/v1/auth/refresh', undefined, { refresh_token: r2.body.refresh_token })).status,
    ).toBe(401);
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM app.audit_log WHERE action = 'auth.refresh_reuse_detected'`,
    );
    expect(rows[0].n).toBe(1);
  });

  it('other sessions of the same person are unaffected', async () => {
    const a = await signIn('mgrA1@farm.test');
    const b = await signIn('mgrA1@farm.test');
    await call('POST', '/v1/auth/refresh', undefined, { refresh_token: a.refresh });
    await call('POST', '/v1/auth/refresh', undefined, { refresh_token: a.refresh }); // reuse in family a
    expect((await call('POST', '/v1/auth/refresh', undefined, { refresh_token: b.refresh })).status).toBe(
      200,
    );
  });

  it('logout ends the family', async () => {
    const s = await signIn('mgrA1@farm.test');
    expect((await call('POST', '/v1/auth/logout', undefined, { refresh_token: s.refresh })).status).toBe(204);
    expect((await call('POST', '/v1/auth/refresh', undefined, { refresh_token: s.refresh })).status).toBe(
      401,
    );
  });

  it('refresh keeps the MFA status of the sign-in (an owner session stays MFA-verified)', async () => {
    const r = await call('POST', '/v1/auth/refresh', undefined, { refresh_token: W.ownerA.refresh });
    expect(r.status).toBe(200);
    W.ownerA = { access: r.body.access_token, refresh: r.body.refresh_token };
    expect((await call('GET', `/v1/farms/${W.farmA}`, W.ownerA.access)).status).toBe(200);
  });
});

describe('ACCEPTANCE: an invitation cannot be reused or used after expiry', () => {
  it('a farm invitation works once only', async () => {
    await call('POST', `/v1/farms/${W.farmA}/invites`, W.ownerA.access, {
      email: 'once@farm.test',
      farm_role: 'manager',
    });
    const token = lastToken('once@farm.test');
    expect(
      (
        await call(
          'POST',
          '/v1/invites/accept',
          undefined,
          { token, display_name: 'Once', password: PW },
          freshIp(),
        )
      ).status,
    ).toBe(201);
    const again = await call(
      'POST',
      '/v1/invites/accept',
      undefined,
      { token, display_name: 'Twice', password: PW },
      freshIp(),
    );
    expect(again).toMatchObject({ status: 400, body: { code: 'invitation_used' } });
  });

  it('an expired farm invitation is refused', async () => {
    await call('POST', `/v1/farms/${W.farmA}/invites`, W.ownerA.access, {
      email: 'late@farm.test',
      farm_role: 'manager',
    });
    const token = lastToken('late@farm.test');
    await admin.query(
      `UPDATE app.farm_invites SET created_at = now() - interval '4 days', expires_at = now() - interval '1 second' WHERE email = 'late@farm.test'`,
    );
    const r = await call(
      'POST',
      '/v1/invites/accept',
      undefined,
      { token, display_name: 'Late', password: PW },
      freshIp(),
    );
    expect(r).toMatchObject({ status: 400, body: { code: 'invitation_expired' } });
    expect(
      (await admin.query(`SELECT count(*)::int AS n FROM app.users WHERE email = 'late@farm.test'`)).rows[0]
        .n,
    ).toBe(0);
  });

  it('staff invitations work once only and expire too', async () => {
    await call('POST', '/v1/staff-invites', W.super.access, {
      email: 'agro2@wf.test',
      winfield_role: 'agronomist',
    });
    const token = lastToken('agro2@wf.test');
    expect(
      (
        await call(
          'POST',
          '/v1/staff-invites/accept',
          undefined,
          { token, display_name: 'A2', password: PW },
          freshIp(),
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await call(
          'POST',
          '/v1/staff-invites/accept',
          undefined,
          { token, display_name: 'A2', password: PW },
          freshIp(),
        )
      ).body.code,
    ).toBe('invitation_used');
    await call('POST', '/v1/staff-invites', W.super.access, {
      email: 'agro3@wf.test',
      winfield_role: 'agronomist',
    });
    const t3 = lastToken('agro3@wf.test');
    await admin.query(
      `UPDATE app.staff_invites SET created_at = now() - interval '4 days', expires_at = now() - interval '1 second' WHERE email = 'agro3@wf.test'`,
    );
    expect(
      (
        await call(
          'POST',
          '/v1/staff-invites/accept',
          undefined,
          { token: t3, display_name: 'A3', password: PW },
          freshIp(),
        )
      ).body.code,
    ).toBe('invitation_expired');
  });

  it('only the SHA-256 of an invitation token is stored', async () => {
    const token = lastToken('once@farm.test');
    const { rows } = await admin.query(
      `SELECT token_hash FROM app.farm_invites WHERE email = 'once@farm.test'`,
    );
    expect(rows[0].token_hash.toString('hex')).not.toContain(Buffer.from(token).toString('hex'));
    expect(rows[0].token_hash).toHaveLength(32);
  });

  it('an existing person accepts a second farm only while signed in as themselves', async () => {
    await call('POST', `/v1/farms/${W.farmB}/invites`, W.ownerB.access, {
      email: 'mgrA1@farm.test',
      farm_role: 'manager',
    });
    const token = lastToken('mgrA1@farm.test');
    expect(
      (
        await call(
          'POST',
          '/v1/invites/accept',
          undefined,
          { token, display_name: 'X', password: PW },
          freshIp(),
        )
      ).body.code,
    ).toBe('account_exists');
    expect((await call('POST', '/v1/invites/accept-existing', W.mgrB1.access, { token })).status).toBe(403);
    const mine = await call('POST', '/v1/invites/accept-existing', W.mgrA1.access, { token });
    expect(mine.status).toBe(201);
    expect((await call('GET', '/v1/farms', W.mgrA1.access)).body.map((f: any) => f.id).sort()).toEqual(
      [W.farmA, W.farmB].sort(),
    );
  });

  it('owners invite managers only; managers cannot invite', async () => {
    expect(
      (
        await call('POST', `/v1/farms/${W.farmA}/invites`, W.ownerA.access, {
          email: 'o2@farm.test',
          farm_role: 'owner',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call('POST', `/v1/farms/${W.farmA}/invites`, W.mgrA1.access, {
          email: 'm9@farm.test',
          farm_role: 'manager',
        })
      ).status,
    ).toBe(403);
  });
});

describe('owner decisions applied (breached passwords, invitation lifetimes)', () => {
  it('a breached password is refused when accepting an invitation, and no account is created', async () => {
    await call('POST', `/v1/farms/${W.farmA}/invites`, W.ownerA.access, {
      email: 'leaky@farm.test',
      farm_role: 'manager',
    });
    const r = await call(
      'POST',
      '/v1/invites/accept',
      undefined,
      { token: lastToken('leaky@farm.test'), display_name: 'L', password: BREACHED_PW },
      freshIp(),
    );
    expect(r).toMatchObject({ status: 400, body: { code: 'password_breached' } });
    expect(
      (await admin.query(`SELECT count(*)::int AS n FROM app.users WHERE email = 'leaky@farm.test'`)).rows[0]
        .n,
    ).toBe(0);
    // The invitation is still usable with a safe password.
    expect(
      (
        await call(
          'POST',
          '/v1/invites/accept',
          undefined,
          { token: lastToken('leaky@farm.test'), display_name: 'L', password: PW },
          freshIp(),
        )
      ).status,
    ).toBe(201);
  });

  it('farm invitations last 7 days; staff invitations 72 hours', async () => {
    const farm = await call('POST', `/v1/farms/${W.farmA}/invites`, W.ownerA.access, {
      email: 'ttl@farm.test',
      farm_role: 'manager',
    });
    const staff = await call('POST', '/v1/staff-invites', W.super.access, {
      email: 'ttl@wf.test',
      winfield_role: 'analyst',
    });
    const hours = (iso: string) => Math.round((Date.parse(iso) - nowMs) / 3600_000);
    expect(hours(farm.body.expires_at)).toBe(168);
    expect(hours(staff.body.expires_at)).toBe(72);
  });
});

describe('MFA, lockout and rate limits', () => {
  it('an access token without the MFA step is refused for an owner and for Winfield staff', async () => {
    for (const email of ['ownera@farm.test', 'ops1@wf.test']) {
      const pwdOnly = await signer.sign(await userId(email), 'access', ['pwd']);
      expect(await call('GET', '/v1/me', pwdOnly)).toMatchObject({
        status: 403,
        body: { code: 'mfa_required' },
      });
    }
  });

  it('a TOTP code cannot be replayed', async () => {
    const ip = freshIp();
    const first = await call(
      'POST',
      '/v1/auth/login',
      undefined,
      { email: 'ownerB@farm.test', password: PW },
      ip,
    );
    nextStep();
    const c = await code(secrets.get('ownerB@farm.test')!);
    expect(
      (await call('POST', '/v1/auth/mfa/verify', undefined, { mfa_token: first.body.mfa_token, code: c }, ip))
        .status,
    ).toBe(200);
    const second = await call(
      'POST',
      '/v1/auth/login',
      undefined,
      { email: 'ownerB@farm.test', password: PW },
      ip,
    );
    expect(
      (
        await call(
          'POST',
          '/v1/auth/mfa/verify',
          undefined,
          { mfa_token: second.body.mfa_token, code: c },
          ip,
        )
      ).body.code,
    ).toBe('invalid_code');
  });

  it('an mfa token is not an access token', async () => {
    const r = await call(
      'POST',
      '/v1/auth/login',
      undefined,
      { email: 'ownerB@farm.test', password: PW },
      freshIp(),
    );
    expect((await call('GET', '/v1/me', r.body.mfa_token)).status).toBe(401);
  });

  it('5 failed passwords in 15 minutes lock the account for 15 minutes, with a generic message', async () => {
    const email = 'mgrB1@farm.test';
    for (let i = 0; i < 5; i++) {
      nowMs += 61_000; // stay under the per-IP rate limit but inside the 15-minute window
      const r = await call(
        'POST',
        '/v1/auth/login',
        undefined,
        { email, password: 'wrong password here' },
        '10.9.9.9',
      );
      expect(r.body.code).toBe('sign_in_failed');
    }
    nowMs += 61_000;
    const locked = await call('POST', '/v1/auth/login', undefined, { email, password: PW }, '10.9.9.9');
    expect(locked).toMatchObject({ status: 401, body: { code: 'sign_in_failed' } });
    const unknown = await call(
      'POST',
      '/v1/auth/login',
      undefined,
      { email: 'nobody@farm.test', password: PW },
      '10.9.9.8',
    );
    expect(unknown.body.message).toBe(locked.body.message);
    nowMs += 15 * 60_000;
    expect(
      (await call('POST', '/v1/auth/login', undefined, { email, password: PW }, '10.9.9.9')).body.status,
    ).toBe('ok');
  });

  it('login is limited to 5 per minute per IP', async () => {
    const statuses = [];
    for (let i = 0; i < 6; i++)
      statuses.push(
        (
          await call(
            'POST',
            '/v1/auth/login',
            undefined,
            { email: 'nobody@farm.test', password: 'x' },
            '10.8.8.8',
          )
        ).status,
      );
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
  });
});

describe('API conventions', () => {
  it('deny by default: every route handler declares an access rule', () => {
    for (const C of CONTROLLERS)
      for (const name of Object.getOwnPropertyNames(C.prototype).filter((n) => n !== 'constructor')) {
        const handler = C.prototype[name];
        if (Reflect.getMetadata('path', handler) === undefined) continue;
        expect(
          Reflect.getMetadata(ACCESS, handler) ?? Reflect.getMetadata(ACCESS, C),
          `${C.name}.${name}`,
        ).toBeDefined();
      }
  });

  it('the OpenAPI document lists exactly the registered routes', async () => {
    const registered = routes.map((r) => `${r.method} ${r.url.replace(/:(\w+)/g, '{$1}')}`).sort();
    expect(ROUTES.map((r) => `${r.method} ${r.path}`).sort()).toEqual(registered);
    const doc = await call('GET', '/v1/openapi.json');
    expect(doc.body.openapi).toBe('3.1.0');
    expect(Object.keys(doc.body.paths)).toContain('/v1/farms/{farmId}/invites');
  });

  it('errors share one shape with a request id', async () => {
    const r = await call('GET', '/v1/me');
    expect(r.status).toBe(401);
    expect(Object.keys(r.body).sort()).toEqual(['code', 'message', 'request_id']);
    const v = await call('POST', '/v1/farms', W.ops.access, { name: '', country: 'Kenya' });
    expect(v).toMatchObject({ status: 400, body: { code: 'validation_failed' } });
    expect(v.body.details.map((d: any) => d.path).sort()).toEqual(['country', 'name', 'timezone']);
  });

  it('every allowed call by an owner or Winfield staff to farm data is audited', async () => {
    const before = (
      await admin.query(
        `SELECT count(*)::int AS n FROM app.audit_log WHERE action = 'GET /v1/farms/:farmId' AND result = 'allowed'`,
      )
    ).rows[0].n;
    await call('GET', `/v1/farms/${W.farmA}`, W.ownerA.access);
    await call('GET', `/v1/farms/${W.farmA}`, W.analyst.access);
    const after = (
      await admin.query(
        `SELECT count(*)::int AS n, array_agg(DISTINCT actor_role) AS roles FROM app.audit_log WHERE action = 'GET /v1/farms/:farmId' AND result = 'allowed'`,
      )
    ).rows[0];
    expect(after.n).toBe(before + 2);
    expect(after.roles).toEqual(expect.arrayContaining(['owner', 'analyst']));
  });

  it('no password, token or TOTP secret appears in the audit log', async () => {
    const { rows } = await admin.query(
      `SELECT coalesce(string_agg(meta::text, ' '), '') AS t FROM app.audit_log`,
    );
    expect(rows[0].t).not.toContain(PW);
    for (const s of secrets.values()) expect(rows[0].t).not.toContain(s);
  });
});

describe('bootstrap:admin', () => {
  it('refuses to create a second super admin', async () => {
    await expect(
      bootstrapSuperAdmin({ email: 'again@wf.test', displayName: 'Again', password: PW }, env),
    ).rejects.toThrow(/already exists/);
  });
  it('enforces the password policy before touching the database', async () => {
    await expect(
      bootstrapSuperAdmin({ email: 'short@wf.test', displayName: 'S', password: 'short' }, env),
    ).rejects.toThrow(/12 characters/);
  });
});
