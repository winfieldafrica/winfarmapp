import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { TokenSigner } from './auth/jwt.js';
import { MemoryRateLimiter } from './common/rate-limit.js';
import { loadApiConfig } from './config.js';
import { FieldEncryption } from './crypto/field-encryption.js';
import { hashPassword, verifyPassword } from './crypto/passwords.js';
import { randomToken, sha256 } from './crypto/tokens.js';

const signer = async () => {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
  return TokenSigner.fromPem(await exportPKCS8(privateKey), await exportSPKI(publicKey));
};

describe('passwords', () => {
  it('hashes with argon2id and verifies', async () => {
    const h = await hashPassword('correct horse battery staple');
    expect(h.startsWith('$argon2id$v=19$m=19456,t=2,p=1$')).toBe(true);
    expect(await verifyPassword(h, 'correct horse battery staple')).toBe(true);
    expect(await verifyPassword(h, 'wrong password!!')).toBe(false);
    expect(await verifyPassword('not-a-hash', 'x')).toBe(false);
  });
});

describe('field encryption (MFA secrets)', () => {
  const key = randomBytes(32).toString('base64');
  it('round-trips and uses a fresh IV each time', () => {
    const f = new FieldEncryption(key);
    const a = f.encrypt('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP');
    expect(f.decrypt(a)).toBe('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP');
    expect(a.equals(f.encrypt('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'))).toBe(false);
  });
  it('detects tampering and a wrong key', () => {
    const f = new FieldEncryption(key);
    const c = f.encrypt('secret');
    const tampered = Buffer.from(c);
    tampered[tampered.length - 1]! ^= 1;
    expect(() => f.decrypt(tampered)).toThrow();
    expect(() => new FieldEncryption(randomBytes(32).toString('base64')).decrypt(c)).toThrow();
  });
  it('rejects a truncated record and a shortened authentication tag', () => {
    const f = new FieldEncryption(key);
    const c = f.encrypt('secret');
    expect(() => f.decrypt(c.subarray(0, 20))).toThrow(/truncated/);
    // Keep only 4 tag bytes (a truncation attack): must fail, not verify against a short tag.
    const shortTag = Buffer.concat([c.subarray(0, 13), c.subarray(13, 17), c.subarray(29)]);
    expect(() => f.decrypt(shortTag)).toThrow();
  });
  it('rejects keys that are not 32 bytes', () => {
    expect(() => new FieldEncryption(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
  });
});

describe('tokens', () => {
  it('random tokens are 256-bit, URL-safe and unique; only hashes are stored', () => {
    const a = randomToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(a);
    expect(sha256(a)).toHaveLength(32);
  });

  it('a token is accepted only for the purpose it was issued for', async () => {
    const s = await signer();
    const mfa = await s.sign('00000000-0000-0000-0000-000000000001', 'mfa', ['pwd']);
    expect(await s.verify(mfa, 'access')).toBeNull();
    expect(await s.verify(mfa, 'mfa_enroll')).toBeNull();
    expect(await s.verify(mfa, 'mfa')).toMatchObject({
      sub: '00000000-0000-0000-0000-000000000001',
      amr: ['pwd'],
    });
  });

  it('a token signed by another key is refused', async () => {
    const [a, b] = [await signer(), await signer()];
    expect(await b.verify(await a.sign('u', 'access', ['pwd']), 'access')).toBeNull();
  });

  it('garbage is refused', async () => {
    expect(await (await signer()).verify('not.a.jwt', 'access')).toBeNull();
  });
});

describe('rate limiter', () => {
  it('allows the limit per window, then refuses with retry-after, then resets', async () => {
    const rl = new MemoryRateLimiter();
    for (let i = 0; i < 5; i++) expect((await rl.hit('login:1.2.3.4', 5, 60, 1_000)).allowed).toBe(true);
    expect(await rl.hit('login:1.2.3.4', 5, 60, 30_000)).toEqual({ allowed: false, retryAfter: 31 });
    expect((await rl.hit('login:5.6.7.8', 5, 60, 30_000)).allowed).toBe(true);
    expect((await rl.hit('login:1.2.3.4', 5, 60, 61_000)).allowed).toBe(true);
  });
});

describe('config', () => {
  const base = {
    DATABASE_URL_API: 'postgres://a',
    DATABASE_URL_AUTH: 'postgres://b',
    JWT_ACCESS_PRIVATE_KEY: 'k',
    JWT_ACCESS_PUBLIC_KEY: 'k',
    FIELD_ENCRYPTION_KEY: 'k',
    APP_BASE_URL: 'https://app.example',
    EMAIL_FROM: 'x@example.com',
  };
  it('uses the addendum proposals as defaults', () => {
    expect(loadApiConfig(base)).toMatchObject({
      RATE_LIMIT_LOGIN_PER_MIN: 5,
      RATE_LIMIT_API_PER_MIN: 120,
      INVITE_TTL_HOURS: 72,
    });
  });
  it('refuses per-process rate limits in production', () => {
    expect(() => loadApiConfig({ ...base, NODE_ENV: 'production' })).toThrow(
      /RATE_LIMIT_STORE must be "redis"/,
    );
  });
  it('accepts single-line PEM keys with escaped newlines', () => {
    expect(loadApiConfig({ ...base, JWT_ACCESS_PUBLIC_KEY: 'a\\nb' }).JWT_ACCESS_PUBLIC_KEY).toBe('a\nb');
  });
});
