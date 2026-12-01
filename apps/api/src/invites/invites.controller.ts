import { Body, Controller, Inject, Param, Post, Req } from '@nestjs/common';
import { api } from '@winfield/shared';
import { Authenticated, FarmAccess, Public, WinfieldOnly } from '../auth/access.js';
import { type AppRequest, identityOf } from '../auth/access.guard.js';
import type { Clock } from '../common/clock.js';
import { ApiError, parse } from '../common/errors.js';
import type { RateLimiter } from '../common/rate-limit.js';
import type { ApiConfig } from '../config.js';
import { API_CONFIG, CLOCK, RATE_LIMITER } from '../tokens.js';
import { InvitesService } from './invites.service.js';

@Controller('v1')
export class InvitesController {
  constructor(
    @Inject(InvitesService) private readonly invites: InvitesService,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  private async limit(req: AppRequest) {
    const r = await this.limiter.hit(
      `invite:${req.ip}`,
      this.config.RATE_LIMIT_LOGIN_PER_MIN,
      60,
      this.clock.now().getTime(),
    );
    if (!r.allowed)
      throw new ApiError(429, 'rate_limited', 'Too many attempts. Wait a minute and try again.', {
        retry_after: r.retryAfter,
      });
  }

  @Post('farms/:farmId/invites')
  @FarmAccess(['owner'], ['super_admin', 'operations'])
  create(@Req() req: AppRequest, @Param() params: unknown, @Body() body: unknown) {
    const { farmId } = parse(api.farmIdParam, params);
    return this.invites.createFarmInvite(identityOf(req), farmId, parse(api.createFarmInviteRequest, body));
  }

  @Post('invites/accept')
  @Public()
  async accept(@Req() req: AppRequest, @Body() body: unknown) {
    await this.limit(req);
    const { token, display_name, password } = parse(api.acceptInviteRequest, body);
    return this.invites.acceptNew(token, display_name, password);
  }

  @Post('invites/accept-existing')
  @Authenticated()
  acceptExisting(@Req() req: AppRequest, @Body() body: unknown) {
    return this.invites.acceptExisting(identityOf(req), parse(api.acceptExistingInviteRequest, body).token);
  }

  @Post('staff-invites')
  @WinfieldOnly('super_admin')
  createStaff(@Req() req: AppRequest, @Body() body: unknown) {
    return this.invites.createStaffInvite(identityOf(req), parse(api.createStaffInviteRequest, body));
  }

  @Post('staff-invites/accept')
  @Public()
  async acceptStaff(@Req() req: AppRequest, @Body() body: unknown) {
    await this.limit(req);
    const { token, display_name, password } = parse(api.acceptInviteRequest, body);
    return this.invites.acceptStaff(token, display_name, password);
  }
}
