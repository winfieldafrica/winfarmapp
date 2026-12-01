import { Inject, Injectable, Logger } from '@nestjs/common';
import type { api } from '@winfield/shared';
import { sql } from 'kysely';
import { generateSecret, generateURI, verify as verifyTotp } from 'otplib';
import { randomUUID } from 'node:crypto';
import { AuditService } from '../common/audit.service.js';
import type { Clock } from '../common/clock.js';
import { ApiError, unauthorized } from '../common/errors.js';
import { DbService, type Tx } from '../db/db.service.js';
import { FieldEncryption } from '../crypto/field-encryption.js';
import { burnPasswordCheck, verifyPassword } from '../crypto/passwords.js';
import { randomToken, sha256 } from '../crypto/tokens.js';
import { CLOCK } from '../tokens.js';
import { type Amr, TokenSigner, TTL_SECONDS } from './jwt.js';

/** Addendum §G.1 security baseline (not proposals): 5 failures in 15 minutes lock the account for 15 minutes. */
export const LOCKOUT = { threshold: 5, windowMs: 15 * 60_000, lockMs: 15 * 60_000 } as const;
/** Addendum §G.1: refresh tokens last 30 days, rotate on every use, and reuse revokes the whole family. */
export const REFRESH_TTL_MS = 30 * 24 * 3600_000;

const signInFailed = () =>
  new ApiError(401, 'sign_in_failed', 'Sign-in failed. Check your details, or try again later.');

interface Profile {
  is_active: boolean;
  mfa_required: boolean;
}

@Injectable()
export class AuthService {
  private readonly log = new Logger('auth');

  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(TokenSigner) private readonly signer: TokenSigner,
    @Inject(FieldEncryption) private readonly crypto: FieldEncryption,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  // ───────── Password step ─────────
  async login(email: string, password: string, ip: string): Promise<api.LoginResponse> {
    const now = this.clock.now();
    const row = await this.db.withAuth((tx) =>
      tx
        .selectFrom('users')
        .innerJoin('user_credentials', 'user_credentials.user_id', 'users.id')
        .select([
          'users.id',
          'users.is_active',
          'user_credentials.password_hash',
          'user_credentials.locked_until',
          'user_credentials.mfa_enabled',
        ])
        .where('users.email', '=', email)
        .executeTakeFirst(),
    );
    if (!row) {
      await burnPasswordCheck(password);
      await this.audit.record(null, {
        action: 'auth.login',
        resource: 'session',
        result: 'denied',
        ip,
        meta: { reason: 'unknown_account' },
      });
      throw signInFailed();
    }
    if (row.locked_until && row.locked_until > now) {
      await burnPasswordCheck(password);
      await this.auditUser(row.id, 'auth.login', 'denied', ip, { reason: 'locked' });
      throw signInFailed();
    }
    if (!(await verifyPassword(row.password_hash, password))) {
      await this.recordFailure(row.id, ip);
      throw signInFailed();
    }
    const profile = await this.profile(row.id);
    if (!row.is_active || !profile?.is_active) {
      await this.auditUser(row.id, 'auth.login', 'denied', ip, { reason: 'deactivated' });
      throw signInFailed();
    }
    await this.resetFailures(row.id);

    if (!profile.mfa_required) {
      await this.auditUser(row.id, 'auth.login', 'allowed', ip, { amr: ['pwd'] });
      return this.issueSession(row.id, ['pwd']);
    }
    if (row.mfa_enabled)
      return { status: 'mfa_required', mfa_token: await this.signer.sign(row.id, 'mfa', ['pwd']) };
    return {
      status: 'mfa_enrollment_required',
      enroll_token: await this.signer.sign(row.id, 'mfa_enroll', ['pwd']),
    };
  }

  // ───────── Second factor ─────────
  async verifyMfa(mfaToken: string, code: string, ip: string): Promise<api.Session> {
    const claims = await this.signer.verify(mfaToken, 'mfa');
    if (!claims) throw unauthorized();
    const creds = await this.credentials(claims.sub);
    if (!creds?.mfa_enabled || !creds.mfa_secret_enc) throw unauthorized();
    if (creds.locked_until && creds.locked_until > this.clock.now()) throw signInFailed();
    const step = await this.checkTotp(creds.mfa_secret_enc, code, creds.mfa_last_step);
    if (step === null) {
      await this.recordFailure(claims.sub, ip);
      throw new ApiError(401, 'invalid_code', 'That code is not valid. Try the current code.');
    }
    await this.db.withAuth((tx) =>
      tx
        .updateTable('user_credentials')
        .set({
          mfa_last_step: String(step),
          failed_attempts: 0,
          failed_window_start: null,
          locked_until: null,
        })
        .where('user_id', '=', claims.sub)
        .execute(),
    );
    await this.auditUser(claims.sub, 'auth.login', 'allowed', ip, { amr: ['pwd', 'otp'] });
    return this.issueSession(claims.sub, ['pwd', 'otp']);
  }

  async enrollStart(enrollToken: string): Promise<{ otpauth_uri: string; secret: string }> {
    const claims = await this.signer.verify(enrollToken, 'mfa_enroll');
    if (!claims) throw unauthorized();
    const secret = generateSecret();
    const enc = this.crypto.encrypt(secret);
    const email = await this.db.withAuth(async (tx) => {
      const c = await tx
        .selectFrom('user_credentials')
        .select('mfa_enabled')
        .where('user_id', '=', claims.sub)
        .forUpdate()
        .executeTakeFirst();
      if (!c) throw unauthorized();
      if (c.mfa_enabled)
        throw new ApiError(409, 'mfa_already_enrolled', 'Two-step sign-in is already set up.');
      await tx
        .updateTable('user_credentials')
        .set({ mfa_secret_enc: enc, mfa_last_step: null })
        .where('user_id', '=', claims.sub)
        .execute();
      return (
        await tx.selectFrom('users').select('email').where('id', '=', claims.sub).executeTakeFirstOrThrow()
      ).email;
    });
    return { otpauth_uri: generateURI({ issuer: 'Winfield', label: email, secret }), secret };
  }

  async enrollConfirm(enrollToken: string, code: string, ip: string): Promise<api.Session> {
    const claims = await this.signer.verify(enrollToken, 'mfa_enroll');
    if (!claims) throw unauthorized();
    const creds = await this.credentials(claims.sub);
    if (!creds?.mfa_secret_enc)
      throw new ApiError(400, 'mfa_not_started', 'Start two-step sign-in setup first.');
    if (creds.mfa_enabled)
      throw new ApiError(409, 'mfa_already_enrolled', 'Two-step sign-in is already set up.');
    const step = await this.checkTotp(creds.mfa_secret_enc, code, null);
    if (step === null) {
      await this.recordFailure(claims.sub, ip);
      throw new ApiError(401, 'invalid_code', 'That code is not valid. Try the current code.');
    }
    await this.db.withAuth((tx) =>
      tx
        .updateTable('user_credentials')
        .set({ mfa_enabled: true, mfa_last_step: String(step) })
        .where('user_id', '=', claims.sub)
        .execute(),
    );
    await this.auditUser(claims.sub, 'auth.mfa_enrolled', 'allowed', ip);
    return this.issueSession(claims.sub, ['pwd', 'otp']);
  }

  // ───────── Refresh tokens: rotation with reuse detection ─────────
  async refresh(refreshToken: string, ip: string): Promise<api.Session> {
    const now = this.clock.now();
    const outcome = await this.db.withAuth(async (tx) => {
      const t = await tx
        .selectFrom('refresh_tokens')
        .selectAll()
        .where('token_hash', '=', sha256(refreshToken))
        .forUpdate()
        .executeTakeFirst();
      if (!t) return { kind: 'unknown' as const };
      if (t.revoked_at && !t.replaced_by) return { kind: 'revoked' as const }; // ended by logout or a family revocation
      if (t.revoked_at) {
        // A rotated (already used) token came back: someone else may hold the family. Revoke all of it.
        await tx
          .updateTable('refresh_tokens')
          .set({ revoked_at: now })
          .where('family_id', '=', t.family_id)
          .where('revoked_at', 'is', null)
          .execute();
        return { kind: 'reuse' as const, userId: t.user_id, familyId: t.family_id };
      }
      if (t.expires_at <= now) return { kind: 'expired' as const, userId: t.user_id };
      const profile = await this.profileTx(tx, t.user_id);
      if (!profile?.is_active) {
        await tx
          .updateTable('refresh_tokens')
          .set({ revoked_at: now })
          .where('family_id', '=', t.family_id)
          .where('revoked_at', 'is', null)
          .execute();
        return { kind: 'inactive' as const, userId: t.user_id };
      }
      const amr = t.amr as Amr[];
      if (profile.mfa_required && !amr.includes('otp')) return { kind: 'mfa' as const, userId: t.user_id };
      const next = await this.insertRefresh(tx, t.user_id, t.family_id, amr, now);
      await tx
        .updateTable('refresh_tokens')
        .set({ revoked_at: now, replaced_by: next.id })
        .where('id', '=', t.id)
        .execute();
      return { kind: 'ok' as const, userId: t.user_id, amr, token: next.token };
    });

    switch (outcome.kind) {
      case 'ok':
        return this.session(outcome.userId, outcome.amr, outcome.token);
      case 'reuse':
        this.log.warn(`refresh token reuse detected; family revoked (request from ${ip})`);
        await this.auditUser(outcome.userId, 'auth.refresh_reuse_detected', 'denied', ip, {
          family_id: outcome.familyId,
        });
        throw new ApiError(401, 'session_revoked', 'This session has ended. Sign in again.');
      case 'revoked':
        throw new ApiError(401, 'session_revoked', 'This session has ended. Sign in again.');
      case 'mfa':
        throw new ApiError(403, 'mfa_required', 'Two-step sign-in is required. Sign in again.');
      case 'expired':
      case 'inactive':
      case 'unknown':
        throw unauthorized();
    }
  }

  async logout(refreshToken: string): Promise<void> {
    const now = this.clock.now();
    await this.db.withAuth(async (tx) => {
      const t = await tx
        .selectFrom('refresh_tokens')
        .select('family_id')
        .where('token_hash', '=', sha256(refreshToken))
        .executeTakeFirst();
      if (t)
        await tx
          .updateTable('refresh_tokens')
          .set({ revoked_at: now })
          .where('family_id', '=', t.family_id)
          .where('revoked_at', 'is', null)
          .execute();
    });
  }

  async issueSession(userId: string, amr: Amr[]): Promise<api.Session> {
    const refresh = await this.db.withAuth((tx) =>
      this.insertRefresh(tx, userId, randomUUID(), amr, this.clock.now()),
    );
    return this.session(userId, amr, refresh.token);
  }

  // ───────── Internals ─────────
  private async session(userId: string, amr: Amr[], refreshToken: string): Promise<api.Session> {
    return {
      status: 'ok',
      access_token: await this.signer.sign(userId, 'access', amr),
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: TTL_SECONDS.access,
    };
  }

  private async insertRefresh(tx: Tx, userId: string, familyId: string, amr: Amr[], now: Date) {
    const token = randomToken();
    const row = await tx
      .insertInto('refresh_tokens')
      .values({
        user_id: userId,
        token_hash: sha256(token),
        family_id: familyId,
        amr,
        expires_at: new Date(now.getTime() + REFRESH_TTL_MS),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { id: row.id, token };
  }

  /** Returns the accepted TOTP time step, or null. A step at or before the last accepted one is refused (no replay). */
  private async checkTotp(secretEnc: Buffer, code: string, lastStep: string | null): Promise<number | null> {
    const secret = this.crypto.decrypt(secretEnc);
    const r = await verifyTotp({
      secret,
      token: code,
      epoch: Math.floor(this.clock.now().getTime() / 1000),
      epochTolerance: 30,
    });
    if (!r.valid || !('epoch' in r)) return null;
    const step = Math.floor(r.epoch / 30); // start of the matched 30-second period, as a step number
    if (lastStep !== null && step <= Number(lastStep)) return null;
    return step;
  }

  private credentials(userId: string) {
    return this.db.withAuth((tx) =>
      tx
        .selectFrom('user_credentials')
        .select(['mfa_enabled', 'mfa_secret_enc', 'mfa_last_step', 'locked_until'])
        .where('user_id', '=', userId)
        .executeTakeFirst(),
    );
  }

  private profile(userId: string): Promise<Profile | undefined> {
    return this.db.withAuth((tx) => this.profileTx(tx, userId));
  }

  private async profileTx(tx: Tx, userId: string): Promise<Profile | undefined> {
    const r = await sql<Profile>`SELECT is_active, mfa_required FROM app.auth_profile(${userId})`.execute(tx);
    return r.rows[0];
  }

  /** Counts a failed password or code inside the 15-minute window; the fifth locks the account for 15 minutes. */
  private async recordFailure(userId: string, ip: string): Promise<void> {
    const now = this.clock.now();
    const locked = await this.db.withAuth(async (tx) => {
      const c = await tx
        .selectFrom('user_credentials')
        .select(['failed_attempts', 'failed_window_start'])
        .where('user_id', '=', userId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const inWindow =
        c.failed_window_start && now.getTime() - c.failed_window_start.getTime() < LOCKOUT.windowMs;
      const attempts = (inWindow ? c.failed_attempts : 0) + 1;
      if (attempts >= LOCKOUT.threshold) {
        await tx
          .updateTable('user_credentials')
          .set({
            failed_attempts: 0,
            failed_window_start: null,
            locked_until: new Date(now.getTime() + LOCKOUT.lockMs),
          })
          .where('user_id', '=', userId)
          .execute();
        return true;
      }
      await tx
        .updateTable('user_credentials')
        .set({ failed_attempts: attempts, failed_window_start: inWindow ? c.failed_window_start : now })
        .where('user_id', '=', userId)
        .execute();
      return false;
    });
    await this.auditUser(userId, locked ? 'auth.locked' : 'auth.login', 'denied', ip, {
      reason: 'bad_credentials',
    });
    if (locked) this.log.warn(`account locked after ${LOCKOUT.threshold} failed attempts (user ${userId})`);
  }

  private async resetFailures(userId: string): Promise<void> {
    await this.db.withAuth((tx) =>
      tx
        .updateTable('user_credentials')
        .set({ failed_attempts: 0, failed_window_start: null, locked_until: null })
        .where('user_id', '=', userId)
        .execute(),
    );
  }

  /** Sign-in events are attributed to the person through the login service (they have no session yet). */
  private auditUser(
    userId: string,
    action: string,
    result: 'allowed' | 'denied',
    ip: string,
    meta?: Record<string, unknown>,
  ) {
    return this.db.withAuth(
      (tx) =>
        sql`SELECT app.write_audit(${action}, ${'user:' + userId}, NULL::uuid, ${result}, ${ip}::inet, ${meta ? JSON.stringify(meta) : null}::jsonb)`.execute(
          tx,
        ),
      userId,
    );
  }
}
