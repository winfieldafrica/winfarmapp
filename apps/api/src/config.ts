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
  APP_BASE_URL: z.url(),
  EMAIL_FROM: z.string().min(1),
  // Proposals (addendum §G.1): configurable without a code release.
  RATE_LIMIT_LOGIN_PER_MIN: positiveInt(5),
  RATE_LIMIT_API_PER_MIN: positiveInt(120),
  RATE_LIMIT_STORE: z.enum(['memory', 'redis']).default('memory'),
  INVITE_TTL_HOURS: positiveInt(72),
});
export type ApiConfig = z.infer<typeof apiEnv>;

export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const config = loadConfig(apiEnv, env);
  if (config.NODE_ENV === 'production' && config.RATE_LIMIT_STORE !== 'redis') {
    // In-memory counters are per process; production runs at least two API instances (setup guide 6.4).
    throw new Error('RATE_LIMIT_STORE must be "redis" in production');
  }
  return config;
}
