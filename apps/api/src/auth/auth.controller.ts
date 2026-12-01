import { Body, Controller, HttpCode, Inject, Post, Req } from '@nestjs/common';
import { api } from '@winfield/shared';
import type { Clock } from '../common/clock.js';
import { ApiError, parse } from '../common/errors.js';
import type { RateLimiter } from '../common/rate-limit.js';
import type { ApiConfig } from '../config.js';
import { API_CONFIG, CLOCK, RATE_LIMITER } from '../tokens.js';
import { Public } from './access.js';
import type { AppRequest } from './access.guard.js';
import { AuthService } from './auth.service.js';

@Controller('v1/auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Per-IP limit on every unauthenticated credential check (addendum §G.1: login 5/min/IP, configurable). */
  private async limit(req: AppRequest, bucket: string) {
    const r = await this.limiter.hit(
      `${bucket}:${req.ip}`,
      this.config.RATE_LIMIT_LOGIN_PER_MIN,
      60,
      this.clock.now().getTime(),
    );
    if (!r.allowed)
      throw new ApiError(429, 'rate_limited', 'Too many attempts. Wait a minute and try again.', {
        retry_after: r.retryAfter,
      });
  }

  @Post('login')
  @HttpCode(200)
  @Public()
  async login(@Req() req: AppRequest, @Body() body: unknown) {
    await this.limit(req, 'login');
    const { email, password } = parse(api.loginRequest, body);
    return this.auth.login(email, password, req.ip);
  }

  @Post('mfa/verify')
  @HttpCode(200)
  @Public()
  async verify(@Req() req: AppRequest, @Body() body: unknown) {
    await this.limit(req, 'mfa');
    const { mfa_token, code } = parse(api.mfaVerifyRequest, body);
    return this.auth.verifyMfa(mfa_token, code, req.ip);
  }

  @Post('mfa/enroll/start')
  @HttpCode(200)
  @Public()
  async enrollStart(@Req() req: AppRequest, @Body() body: unknown) {
    await this.limit(req, 'mfa');
    return this.auth.enrollStart(parse(api.mfaEnrollStartRequest, body).enroll_token);
  }

  @Post('mfa/enroll/confirm')
  @HttpCode(200)
  @Public()
  async enrollConfirm(@Req() req: AppRequest, @Body() body: unknown) {
    await this.limit(req, 'mfa');
    const { enroll_token, code } = parse(api.mfaEnrollConfirmRequest, body);
    return this.auth.enrollConfirm(enroll_token, code, req.ip);
  }

  @Post('refresh')
  @HttpCode(200)
  @Public()
  async refresh(@Req() req: AppRequest, @Body() body: unknown) {
    const r = await this.limiter.hit(
      `refresh:${req.ip}`,
      this.config.RATE_LIMIT_API_PER_MIN,
      60,
      this.clock.now().getTime(),
    );
    if (!r.allowed)
      throw new ApiError(429, 'rate_limited', 'Too many requests. Try again shortly.', {
        retry_after: r.retryAfter,
      });
    return this.auth.refresh(parse(api.refreshRequest, body).refresh_token, req.ip);
  }

  @Post('logout')
  @HttpCode(204)
  @Public()
  async logout(@Body() body: unknown) {
    await this.auth.logout(parse(api.refreshRequest, body).refresh_token);
  }
}
