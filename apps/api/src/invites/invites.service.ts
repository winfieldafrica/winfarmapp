import { Inject, Injectable, Logger } from '@nestjs/common';
import type { api } from '@winfield/shared';
import { sql } from 'kysely';
import type { Identity } from '../auth/access.js';
import type { Clock } from '../common/clock.js';
import { ApiError, badRequest, conflict, forbidden, single } from '../common/errors.js';
import type { Mailer } from '../common/mailer.js';
import type { ApiConfig } from '../config.js';
import { hashPassword } from '../crypto/passwords.js';
import { randomToken, sha256 } from '../crypto/tokens.js';
import { DbService } from '../db/db.service.js';
import type { BreachedPasswordChecker } from '../crypto/breached.js';
import { API_CONFIG, BREACHED, CLOCK, MAILER } from '../tokens.js';

/** Database refusals from accept_*_invite, mapped to user-safe errors. */
function mapInviteError(err: unknown): never {
  const msg = (err as Error)?.message ?? '';
  if (msg.includes('invitation not found'))
    throw new ApiError(400, 'invitation_invalid', 'This invitation is not valid.');
  if (msg.includes('invitation already used'))
    throw new ApiError(400, 'invitation_used', 'This invitation has already been used.');
  if (msg.includes('invitation expired'))
    throw new ApiError(400, 'invitation_expired', 'This invitation has expired. Ask for a new one.');
  if (msg.includes('already exists'))
    throw conflict(
      'account_exists',
      'An account with this email already exists. Sign in, then accept the invitation.',
    );
  if (msg.includes('different email'))
    throw forbidden('This invitation was sent to a different email address.');
  if (msg.includes('already a member'))
    throw conflict('already_member', 'You are already a member of this farm.');
  if (msg.includes('already has an active owner'))
    throw conflict('owner_exists', 'This farm already has an owner.');
  if (msg.includes('farm is not active'))
    throw new ApiError(400, 'farm_inactive', 'This farm is not active.');
  if (msg.includes('cannot join a farm')) throw forbidden('Winfield staff accounts cannot join a farm.');
  throw err;
}

@Injectable()
export class InvitesService {
  private readonly log = new Logger('invites');

  constructor(
    @Inject(BREACHED) private readonly breached: BreachedPasswordChecker,
    @Inject(DbService) private readonly db: DbService,
    @Inject(MAILER) private readonly mailer: Mailer,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  private expiry(hours: number) {
    return new Date(this.clock.now().getTime() + hours * 3600_000);
  }

  /** Breached-password check (Option A). Fails open, with a warning, if the service cannot be reached. */
  private async rejectBreached(password: string) {
    const breached = await this.breached.isBreached(password);
    if (breached)
      throw badRequest(
        'password_breached',
        'This password has appeared in a data breach. Choose a different one.',
      );
    if (breached === null) this.log.warn('breached-password check unavailable; password accepted without it');
  }

  /** Link carries the token in the fragment, which browsers never send to servers (keeps it out of access logs). */
  private link(kind: 'invite' | 'staff-invite', token: string) {
    return `${this.config.APP_BASE_URL.replace(/\/$/, '')}/${kind}#token=${token}`;
  }

  /** Winfield (super admin, operations) may invite an owner or managers; an owner may invite managers only. */
  async createFarmInvite(me: Identity, farmId: string, input: { email: string; farm_role: api.FarmRole }) {
    const isWinfield = me.winfieldRole === 'super_admin' || me.winfieldRole === 'operations';
    if (!isWinfield && input.farm_role !== 'manager') throw forbidden('Owners can invite managers only.');
    const token = randomToken();
    const row = await this.db.withUser(me.userId, async (tx) => {
      if (input.farm_role === 'owner') {
        const owner = await tx
          .selectFrom('farm_memberships')
          .select('id')
          .where('farm_id', '=', farmId)
          .where('farm_role', '=', 'owner')
          .where('active', '=', true)
          .executeTakeFirst();
        if (owner) throw conflict('owner_exists', 'This farm already has an owner.');
      }
      return tx
        .insertInto('farm_invites')
        .values({
          farm_id: farmId,
          farm_role: input.farm_role,
          email: input.email,
          token_hash: sha256(token),
          invited_by: me.userId,
          expires_at: this.expiry(this.config.FARM_INVITE_TTL_HOURS),
        })
        .returning(['id', 'email', 'expires_at'])
        .executeTakeFirstOrThrow();
    });
    await this.mailer.send({
      to: input.email,
      subject: 'You have been invited to a farm on Winfield',
      text: `You have been invited as ${input.farm_role}. Accept within ${this.config.FARM_INVITE_TTL_HOURS / 24} days:\n${this.link('invite', token)}`,
    });
    return { id: row.id, email: row.email, expires_at: row.expires_at.toISOString() };
  }

  async createStaffInvite(me: Identity, input: { email: string; winfield_role: api.WinfieldRole }) {
    const token = randomToken();
    const row = await this.db.withUser(me.userId, (tx) =>
      tx
        .insertInto('staff_invites')
        .values({
          email: input.email,
          winfield_role: input.winfield_role,
          token_hash: sha256(token),
          invited_by: me.userId,
          expires_at: this.expiry(this.config.STAFF_INVITE_TTL_HOURS),
        })
        .returning(['id', 'email', 'expires_at'])
        .executeTakeFirstOrThrow(),
    );
    await this.mailer.send({
      to: input.email,
      subject: 'Your Winfield staff account',
      text: `You have been invited to Winfield as ${input.winfield_role}. Accept within ${this.config.STAFF_INVITE_TTL_HOURS} hours:\n${this.link('staff-invite', token)}`,
    });
    return { id: row.id, email: row.email, expires_at: row.expires_at.toISOString() };
  }

  async acceptNew(token: string, displayName: string, password: string) {
    await this.rejectBreached(password);
    const hash = await hashPassword(password);
    try {
      const r = await this.db.withAuth((tx) =>
        sql<{
          user_id: string;
        }>`SELECT user_id FROM app.accept_farm_invite(${sha256(token)}, NULL, ${displayName}, ${hash})`.execute(
          tx,
        ),
      );
      return { user_id: single(r.rows).user_id };
    } catch (e) {
      return mapInviteError(e);
    }
  }

  async acceptExisting(me: Identity, token: string) {
    try {
      const r = await this.db.withAuth(
        (tx) =>
          sql<{
            user_id: string;
          }>`SELECT user_id FROM app.accept_farm_invite(${sha256(token)}, ${me.userId}, NULL, NULL)`.execute(
            tx,
          ),
        me.userId,
      );
      return { user_id: single(r.rows).user_id };
    } catch (e) {
      // Signed in, but the invitation names another existing account.
      if ((e as Error)?.message?.includes('already exists'))
        throw forbidden('This invitation was sent to a different email address.');
      return mapInviteError(e);
    }
  }

  async acceptStaff(token: string, displayName: string, password: string) {
    await this.rejectBreached(password);
    const hash = await hashPassword(password);
    try {
      const r = await this.db.withAuth((tx) =>
        sql<{
          user_id: string;
        }>`SELECT user_id FROM app.accept_staff_invite(${sha256(token)}, ${displayName}, ${hash})`.execute(
          tx,
        ),
      );
      return { user_id: single(r.rows).user_id };
    } catch (e) {
      return mapInviteError(e);
    }
  }
}
