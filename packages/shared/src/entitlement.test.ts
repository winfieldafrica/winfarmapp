import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signEntitlement, verifyEntitlement } from './entitlement.js';

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    pub: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
};
const k = pair();
const now = new Date('2026-03-01T12:00:00Z');
const cycles = [
  {
    cycle_id: '00000000-0000-0000-0000-0000000000c1',
    farm_id: '00000000-0000-0000-0000-0000000000f1',
    block_id: '00000000-0000-0000-0000-0000000000e1',
  },
];
const sign = (over: Partial<Parameters<typeof signEntitlement>[1]> = {}, priv = k.priv) =>
  signEntitlement(priv, {
    userId: '00000000-0000-0000-0000-0000000000b2',
    cycles,
    now,
    graceDays: 14,
    ...over,
  });

describe('offline entitlement', () => {
  it('a genuine token verifies on the client and lists the active cycles', async () => {
    const { token, expiresAt } = await sign();
    expect(expiresAt.toISOString()).toBe('2026-03-15T12:00:00.000Z'); // now + 14 days (the setting)
    const r = await verifyEntitlement(token, k.pub, new Date('2026-03-10T00:00:00Z'));
    expect(r).toMatchObject({ ok: true, userId: '00000000-0000-0000-0000-0000000000b2', cycles });
  });

  it('the grace period is a parameter, not a constant', async () => {
    const { expiresAt } = await sign({ graceDays: 3 });
    expect(expiresAt.toISOString()).toBe('2026-03-04T12:00:00.000Z');
    await expect(sign({ graceDays: 0 })).rejects.toThrow(/positive/);
  });

  it('an expired token is refused', async () => {
    const { token } = await sign();
    expect(await verifyEntitlement(token, k.pub, new Date('2026-03-15T12:00:01Z'))).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('a token signed with another key (forged) is refused', async () => {
    const other = pair();
    const { token } = await sign({}, other.priv);
    expect(await verifyEntitlement(token, k.pub, now)).toEqual({ ok: false, reason: 'invalid_signature' });
  });

  it('a token whose content was altered is refused', async () => {
    const { token } = await sign();
    const [h, p, s] = token.split('.');
    const body = JSON.parse(Buffer.from(p!, 'base64url').toString());
    body.cycles.push({ cycle_id: 'ffffffff-ffff-ffff-ffff-ffffffffffff', farm_id: 'x', block_id: 'x' });
    const tampered = [h, Buffer.from(JSON.stringify(body)).toString('base64url'), s].join('.');
    expect(await verifyEntitlement(tampered, k.pub, now)).toEqual({ ok: false, reason: 'invalid_signature' });
  });

  it('garbage is refused', async () => {
    expect(await verifyEntitlement('not-a-token', k.pub, now)).toEqual({ ok: false, reason: 'malformed' });
  });
});
