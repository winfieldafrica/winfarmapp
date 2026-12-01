import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'kysely';
import { DbService } from '../db/db.service.js';

export interface AuditEntry {
  action: string;
  resource: string;
  result: 'allowed' | 'denied';
  farmId?: string | null;
  ip?: string | null;
  meta?: Record<string, unknown>;
}

/**
 * Writes to the append-only audit log through app.write_audit (the only way rows enter it; addendum §G.1).
 * With a user: written inside that user's withUser transaction, so the database records actor and role itself.
 * Without one (failed sign-in, unknown token): written by the login service with no actor.
 * Never records passwords, tokens or full personal data; emails in meta are reduced to their domain.
 */
@Injectable()
export class AuditService {
  private readonly log = new Logger('audit');
  constructor(@Inject(DbService) private readonly db: DbService) {}

  async record(userId: string | null, e: AuditEntry): Promise<void> {
    const q = sql`SELECT app.write_audit(${e.action}, ${e.resource}, ${e.farmId ?? null}::uuid, ${e.result},
                  ${e.ip ?? null}::inet, ${e.meta ? JSON.stringify(e.meta) : null}::jsonb)`;
    try {
      if (userId) await this.db.withUser(userId, (tx) => q.execute(tx));
      else await this.db.withAuth((tx) => q.execute(tx));
    } catch (err) {
      // Audit must never be silently lost: surface loudly for the on-call alert (addendum §I.3).
      this.log.error(`audit write failed for ${e.action}: ${(err as Error).message}`);
      throw err;
    }
  }
}

export const emailDomain = (email: string) => email.slice(email.lastIndexOf('@') + 1);
