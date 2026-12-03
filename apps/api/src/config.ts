import { baseEnv, loadConfig, port } from '@winfield/shared';
import { z } from 'zod';

/** Keys arrive as PEM; a single-line form with literal "\n" (as .env files need) is accepted too. */
const pem = z
  .string()
  .min(1)
  .transform((s) => s.replace(/\\n/g, '\n'));
const positiveInt = (fallback: number) => z.coerce.number().int().positive().default(fallback);

export const apiEnv = baseEnv.extend({
  API_PORT: port(4000),
  DATABASE_URL_API: z.string().min(1),
  DATABASE_URL_AUTH: z.string().min(1),
  JWT_ACCESS_PRIVATE_KEY: pem,
  JWT_ACCESS_PUBLIC_KEY: pem,
  FIELD_ENCRYPTION_KEY: z.string().min(1),
  // Signs offline entitlements (setup guide 6.3); the matching public key is built into the app.
  ENTITLEMENT_PRIVATE_KEY: pem,
  APP_BASE_URL: z.url(),
  EMAIL_FROM: z.string().min(1),
  // Proposals (addendum §G.1): configurable without a code release.
  RATE_LIMIT_LOGIN_PER_MIN: positiveInt(5),
  RATE_LIMIT_API_PER_MIN: positiveInt(120),
  RATE_LIMIT_STORE: z.enum(['memory', 'redis']).default('memory'),
  REDIS_URL: z.string().optional(),
  // Owner decisions: farm invitations last 7 days, staff invitations 72 hours.
  FARM_INVITE_TTL_HOURS: positiveInt(168),
  STAFF_INVITE_TTL_HOURS: positiveInt(72),
  // Owner decision: trusted proxy off by default. Set to the number of proxies in front of the API once the
  // hosting is known, so per-IP rate limits see the client's address instead of the load balancer's.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  // Owner decision: breached-password check Option A (k-anonymity range API). 'off' only outside production.
  BREACHED_PASSWORD_CHECK: z.enum(['hibp', 'off']).default('hibp'),
});
export type ApiConfig = z.infer<typeof apiEnv>;

export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const config = loadConfig(apiEnv, env);
  if (config.NODE_ENV === 'production' && config.RATE_LIMIT_STORE !== 'redis') {
    // In-memory counters are per process; production runs at least two API instances (setup guide 6.4).
    throw new Error('RATE_LIMIT_STORE must be "redis" in production');
  }
  if (config.RATE_LIMIT_STORE === 'redis' && !config.REDIS_URL)
    throw new Error('REDIS_URL is required when RATE_LIMIT_STORE is "redis"');
  if (config.NODE_ENV === 'production' && config.BREACHED_PASSWORD_CHECK !== 'hibp') {
    throw new Error('BREACHED_PASSWORD_CHECK must be "hibp" in production');
  }
  return config;
}
