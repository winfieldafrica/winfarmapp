/**
 * Fixed-window rate limiting (addendum §G.1 proposals: login 5/min/IP, API 120/min/user; configurable).
 * MemoryRateLimiter is per process and is refused in production by config (RATE_LIMIT_STORE must be redis there).
 * The Redis store needs a Redis client package, which awaits owner approval (docs/assumptions.md A-M2).
 */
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
