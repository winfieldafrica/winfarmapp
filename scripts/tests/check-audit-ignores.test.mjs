// The audit-ignore expiry must fail the build once passed (owner ruling, docs/assumptions.md V1).
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const run = (today) =>
  spawnSync('node', ['scripts/check-audit-ignores.mjs'], {
    env: { ...process.env, AUDIT_IGNORE_TODAY: today },
    encoding: 'utf8',
  });

describe('check:audit-ignores', () => {
  it('passes up to and including the expiry date', () => {
    expect(run('2026-12-01').status).toBe(0);
    expect(run('2026-12-05').status).toBe(0);
  });

  it('fails the day after expiry while the ignore is still present', () => {
    const r = run('2026-12-06');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/GHSA-ghv9-86vm-4v8m expired on 2026-12-05 and is still ignored/);
  });
});
