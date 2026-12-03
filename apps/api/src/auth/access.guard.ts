import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { ApiError, forbidden, notFound, unauthorized } from '../common/errors.js';
import type { Clock } from '../common/clock.js';
import type { RateLimiter } from '../common/rate-limit.js';
import type { ApiConfig } from '../config.js';
import { DbService } from '../db/db.service.js';
import { API_CONFIG, CLOCK, RATE_LIMITER } from '../tokens.js';
import { ACCESS, type AccessRule, type Identity } from './access.js';
import { TokenSigner } from './jwt.js';

export type AppRequest = FastifyRequest & { identity?: Identity; accessRule?: AccessRule };

/**
 * Global guard. Deny by default: a route without an access rule is refused. For every non-public request:
 * verify the access token, rate-limit per user, then read the person's status, Winfield role and active farm
 * memberships from the database for THIS request (so deactivation or removal applies on the very next request),
 * enforce MFA for Winfield roles and owners, and apply the route's rule.
 */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(DbService) private readonly db: DbService,
    @Inject(TokenSigner) private readonly signer: TokenSigner,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const rule = this.reflector.getAllAndOverride<AccessRule | undefined>(ACCESS, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    const req = ctx.switchToHttp().getRequest<AppRequest>();
    if (!rule) throw forbidden('This route has no access rule.');
    req.accessRule = rule;
    if (rule.kind === 'public') return true;

    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const claims = token ? await this.signer.verify(token, 'access') : null;
    if (!claims) throw unauthorized();

    const rl = await this.limiter.hit(
      `api:${claims.sub}`,
      this.config.RATE_LIMIT_API_PER_MIN,
      60,
      this.clock.now().getTime(),
    );
    if (!rl.allowed)
      throw new ApiError(429, 'rate_limited', 'Too many requests. Try again shortly.', {
        retry_after: rl.retryAfter,
      });

    const identity = await this.db.withUser(claims.sub, async (tx) => {
      const user = await tx
        .selectFrom('users')
        .select(['id', 'kind', 'winfield_role', 'is_active'])
        .where('id', '=', claims.sub)
        .executeTakeFirst();
      if (!user || !user.is_active) return null;
      const memberships = await tx
        .selectFrom('farm_memberships')
        .select(['farm_id', 'farm_role'])
        .where('user_id', '=', claims.sub)
        .where('active', '=', true)
        .execute();
      return {
        userId: user.id,
        kind: user.kind as Identity['kind'],
        winfieldRole: user.winfield_role as Identity['winfieldRole'],
        memberships: memberships as Identity['memberships'],
        amr: claims.amr,
      } satisfies Identity;
    });
    if (!identity) throw unauthorized();
    req.identity = identity;

    const mfaRequired =
      identity.winfieldRole !== null || identity.memberships.some((m) => m.farm_role === 'owner');
    if (mfaRequired && !identity.amr.includes('otp'))
      throw new ApiError(403, 'mfa_required', 'Two-step sign-in is required. Sign in again.');

    switch (rule.kind) {
      case 'authenticated':
        return true;
      case 'winfield':
        if (identity.winfieldRole && rule.roles.includes(identity.winfieldRole)) return true;
        throw forbidden();
      case 'farm':
        return this.farmAccess(req, identity, rule);
    }
  }

  private async farmAccess(
    req: AppRequest,
    identity: Identity,
    rule: Extract<AccessRule, { kind: 'farm' }>,
  ): Promise<boolean> {
    const params = (req.params ?? {}) as Record<string, string>;
    let farmId = params['farmId'];
    if (!farmId && params['cycleId']) {
      const cycleId = params['cycleId'];
      const cycle = /^[0-9a-f-]{36}$/i.test(cycleId)
        ? await this.db.withUser(identity.userId, (tx) =>
            tx.selectFrom('crop_cycles').select('farm_id').where('id', '=', cycleId).executeTakeFirst(),
          )
        : undefined;
      if (!cycle) throw notFound();
      farmId = cycle.farm_id;
    }
    if (!farmId && params['blockId']) {
      const blockId = params['blockId'];
      const block = /^[0-9a-f-]{36}$/i.test(blockId)
        ? await this.db.withUser(identity.userId, (tx) =>
            tx.selectFrom('blocks').select('farm_id').where('id', '=', blockId).executeTakeFirst(),
          )
        : undefined;
      if (!block) throw notFound();
      farmId = block.farm_id;
    }
    if (!farmId) throw forbidden('This route has no farm in its path.');
    if (identity.winfieldRole) {
      // Winfield staff can see every farm, so a plain refusal hides nothing.
      if (rule.winfield.includes(identity.winfieldRole)) return true;
      throw forbidden();
    }
    const m = identity.memberships.find((x) => x.farm_id === farmId);
    // Not a member of this farm: answer as if it does not exist (no existence leak across tenants).
    if (!m) throw notFound();
    if (rule.farmRoles.includes(m.farm_role)) return true;
    throw forbidden();
  }
}

/** The caller on a non-public route. The guard always sets it; a missing one is a server bug, so fail closed. */
export function identityOf(req: AppRequest): Identity {
  if (!req.identity) throw unauthorized();
  return req.identity;
}
