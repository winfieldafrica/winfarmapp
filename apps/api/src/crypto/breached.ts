import { createHash } from 'node:crypto';

/**
 * Breached-password check (addendum §G.1), owner decision: Option A, the Pwned Passwords range API with
 * k-anonymity. Only the first 5 hex characters of the password's SHA-1 leave the server; the comparison of the
 * remaining 35 happens here. "Add-Padding" makes every response a similar size. No personal data is sent.
 *
 * Returns true (breached), false (not found) or null (could not check: network error or timeout). Callers fail
 * open on null and log a warning, so an outage of the third party does not stop people joining (docs/assumptions.md).
 */
export interface BreachedPasswordChecker {
  isBreached(password: string): Promise<boolean | null>;
}

export const HIBP_RANGE_URL = 'https://api.pwnedpasswords.com/range/';

export class HibpChecker implements BreachedPasswordChecker {
  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 3000,
  ) {}

  async isBreached(password: string): Promise<boolean | null> {
    const sha1 = createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase();
    const prefix = sha1.slice(0, 5);
    const suffix = sha1.slice(5);
    try {
      const res = await this.fetchImpl(HIBP_RANGE_URL + prefix, {
        headers: { 'Add-Padding': 'true', 'User-Agent': 'winfield-api' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) return null;
      for (const line of (await res.text()).split('\n')) {
        const [s, count] = line.trim().split(':');
        if (s === suffix && Number(count) > 0) return true; // padding entries have count 0
      }
      return false;
    } catch {
      return null;
    }
  }
}

/** Disabled checker for local development and tests where the service is unreachable. Refused in production. */
export const noBreachCheck: BreachedPasswordChecker = { isBreached: async () => false };
