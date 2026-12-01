// Unit tests for the local-only guard (no database needed).
import { describe, expect, it } from 'vitest';
import { LOCAL, assertLocalCompose, localUrl, recreateLocalDb, rolePassword } from '../lib/local-db.mjs';

const fakeClient = (marker) => ({ query: async () => ({ rows: [{ marker }] }) });

describe('local compose guard', () => {
  it('accepts only the compose marker', async () => {
    await expect(assertLocalCompose(fakeClient(LOCAL.marker))).resolves.toBeUndefined();
    await expect(assertLocalCompose(fakeClient(''))).rejects.toThrow(/not the local compose database/);
    await expect(assertLocalCompose(fakeClient('winfield-prod'))).rejects.toThrow(
      /not the local compose database/,
    );
  });

  it('always targets the fixed loopback address, never configuration', () => {
    expect(localUrl('winfield_test')).toBe('postgres://postgres:local-dev-only@127.0.0.1:5432/winfield_test');
  });

  it('refuses to recreate the dev database or any non-scratch name (before connecting)', async () => {
    for (const name of ['winfield', 'postgres', 'production', 'winfield; DROP', 'Winfield_x'])
      await expect(recreateLocalDb(name)).rejects.toThrow(/Refusing to recreate/);
  });

  it('takes role passwords from the role variable and requires it', () => {
    expect(
      rolePassword('app_api', { DATABASE_URL_API: 'postgres://app_api:s%40cret@db.example:5432/x' }),
    ).toBe('s@cret');
    expect(() => rolePassword('app_api', {})).toThrow(/DATABASE_URL_API is not set/);
  });
});
