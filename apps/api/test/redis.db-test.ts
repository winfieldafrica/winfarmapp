// RedisRateLimiter against the local compose Redis (run through `pnpm db:test`, which starts from compose).
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { RedisRateLimiter } from '../src/common/rate-limit.js';

const redis = new Redis('redis://127.0.0.1:6379', { maxRetriesPerRequest: 1 });
const limiter = new RedisRateLimiter(redis);
afterAll(async () => {
  await limiter.close();
});

describe('Redis rate limiter (shared across API instances)', () => {
  it('allows the limit, then refuses with a retry-after, per key', async () => {
    const key = `test:${randomUUID()}`;
    const results = [];
    for (let i = 0; i < 6; i++) results.push(await limiter.hit(key, 5, 60));
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, true, true, false]);
    expect(results[5]!.retryAfter).toBeGreaterThan(0);
    expect(results[5]!.retryAfter).toBeLessThanOrEqual(60);
    expect((await limiter.hit(`test:${randomUUID()}`, 5, 60)).allowed).toBe(true);
  });

  it('two limiter instances (two API processes) share one count', async () => {
    const key = `test:${randomUUID()}`;
    const other = new RedisRateLimiter(new Redis('redis://127.0.0.1:6379'));
    for (let i = 0; i < 3; i++) await limiter.hit(key, 5, 60);
    for (let i = 0; i < 2; i++) await other.hit(key, 5, 60);
    expect((await other.hit(key, 5, 60)).allowed).toBe(false);
    await other.close();
  });

  it('the window expires', async () => {
    const key = `test:${randomUUID()}`;
    await limiter.hit(key, 1, 1);
    expect((await limiter.hit(key, 1, 1)).allowed).toBe(false);
    await new Promise((r) => setTimeout(r, 1100));
    expect((await limiter.hit(key, 1, 1)).allowed).toBe(true);
  });
});
