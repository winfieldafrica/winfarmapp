/**
 * Fixed-window rate limiting (addendum §G.1 proposals: login 5/min/IP, API 120/min/user; configurable).
 * MemoryRateLimiter is per process and is refused in production by config (RATE_LIMIT_STORE must be redis there).
 * RedisRateLimiter shares counters across all API instances (required in production). Windows use the Redis
 * server's clock: INCR, and set the expiry on the first hit of a window, in one atomic script.
 */
import type { Redis } from 'ioredis';
export interface RateLimiter {
  hit(
    key: string,
    limit: number,
    windowSeconds: number,
    nowMs: number,
  ): Promise<{ allowed: boolean; retryAfter: number }>;
}

export class MemoryRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  async hit(key: string, limit: number, windowSeconds: number, nowMs: number) {
    const windowMs = windowSeconds * 1000;
    const w = this.windows.get(key);
    if (!w || nowMs - w.start >= windowMs) {
      this.windows.set(key, { start: nowMs, count: 1 });
      if (this.windows.size > 100_000) this.prune(nowMs, windowMs);
      return { allowed: true, retryAfter: 0 };
    }
    w.count += 1;
    const retryAfter = Math.ceil((w.start + windowMs - nowMs) / 1000);
    return { allowed: w.count <= limit, retryAfter };
  }

  private prune(nowMs: number, windowMs: number) {
    for (const [k, w] of this.windows) if (nowMs - w.start >= windowMs) this.windows.delete(k);
  }
}

const HIT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {n, redis.call('PTTL', KEYS[1])}`;

export class RedisRateLimiter implements RateLimiter {
  constructor(private readonly redis: Redis) {}

  async hit(key: string, limit: number, windowSeconds: number) {
    const [count, pttl] = (await this.redis.eval(HIT, 1, `rl:${key}`, String(windowSeconds * 1000))) as [
      number,
      number,
    ];
    return { allowed: count <= limit, retryAfter: count <= limit ? 0 : Math.max(1, Math.ceil(pttl / 1000)) };
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}
