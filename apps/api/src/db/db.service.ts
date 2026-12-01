import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { createDb, createPool, verifyPoolRole, type DB } from '@winfield/shared/db';
import { sql, type Kysely, type Transaction } from 'kysely';
import type pg from 'pg';
import { API_CONFIG } from '../tokens.js';
import type { ApiConfig } from '../config.js';

export type Tx = Transaction<DB>;

/**
 * The only path from the API to the database (addendum §C.3). Pools and query builders are private:
 *  - withUser(userId, fn): app_api role; one transaction that FIRST sets app.user_id with
 *    set_config(..., true) (transaction-local), so row-level security sees exactly this person and the setting
 *    disappears at COMMIT/ROLLBACK. There is no service-wide "current user".
 *  - withAuth(fn): app_auth role (credentials, refresh tokens, invitation acceptance), for the login flow only.
 * ESLint forbids importing the database package anywhere else in apps/api.
 */
@Injectable()
export class DbService implements OnModuleInit, OnModuleDestroy {
  private readonly apiPool: pg.Pool;
  private readonly authPool: pg.Pool;
  private readonly api: Kysely<DB>;
  private readonly auth: Kysely<DB>;

  constructor(@Inject(API_CONFIG) config: ApiConfig) {
    const env = { DATABASE_URL_API: config.DATABASE_URL_API, DATABASE_URL_AUTH: config.DATABASE_URL_AUTH };
    this.apiPool = createPool('app_api', { env });
    this.authPool = createPool('app_auth', { env, max: 5 });
    this.api = createDb(this.apiPool);
    this.auth = createDb(this.authPool);
  }

  /** Refuses to start unless each pool logs in as its own non-privileged role (never the migration owner). */
  async onModuleInit(): Promise<void> {
    await verifyPoolRole(this.apiPool, 'app_api');
    await verifyPoolRole(this.authPool, 'app_auth');
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([this.apiPool.end(), this.authPool.end()]);
  }

  withUser<T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.api.transaction().execute(async (tx) => {
      await sql`SELECT set_config('app.user_id', ${userId}, true)`.execute(tx);
      return fn(tx);
    });
  }

  /** Login-service transaction. userId (when known) is set the same transaction-local way, for audit attribution. */
  withAuth<T>(fn: (tx: Tx) => Promise<T>, userId?: string): Promise<T> {
    return this.auth.transaction().execute(async (tx) => {
      if (userId) await sql`SELECT set_config('app.user_id', ${userId}, true)`.execute(tx);
      return fn(tx);
    });
  }

  async ping(): Promise<void> {
    await sql`SELECT 1`.execute(this.api);
  }
}
