import 'reflect-metadata';
import { type DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AccessGuard } from './auth/access.guard.js';
import { AuthController } from './auth/auth.controller.js';
import { AuthService } from './auth/auth.service.js';
import { TokenSigner } from './auth/jwt.js';
import { AuditService } from './common/audit.service.js';
import { type Clock, systemClock } from './common/clock.js';
import { AuditInterceptor, ErrorFilter } from './common/http.js';
import { LocalFileMailer, type Mailer } from './common/mailer.js';
import { MemoryRateLimiter, type RateLimiter, RedisRateLimiter } from './common/rate-limit.js';
import { Redis } from 'ioredis';
import { type BreachedPasswordChecker, HibpChecker, noBreachCheck } from './crypto/breached.js';
import type { ApiConfig } from './config.js';
import { FieldEncryption } from './crypto/field-encryption.js';
import { DbService } from './db/db.service.js';
import { CatalogController } from './catalog/catalog.controller.js';
import { CatalogService } from './catalog/catalog.service.js';
import { CyclesController } from './cycles/cycles.controller.js';
import { CyclesService } from './cycles/cycles.service.js';
import { FarmsController } from './farms/farms.controller.js';
import { SettingsController } from './settings/settings.controller.js';
import { HealthController } from './health.controller.js';
import { InvitesController } from './invites/invites.controller.js';
import { InvitesService } from './invites/invites.service.js';
import { OpenApiController } from './openapi.controller.js';
import { API_CONFIG, BREACHED, CLOCK, MAILER, RATE_LIMITER } from './tokens.js';

export interface AppDeps {
  config: ApiConfig;
  mailer?: Mailer;
  clock?: Clock;
  rateLimiter?: RateLimiter;
  breached?: BreachedPasswordChecker;
}

function rateLimiterFor(config: ApiConfig): RateLimiter {
  if (config.RATE_LIMIT_STORE === 'redis' && config.REDIS_URL)
    return new RedisRateLimiter(new Redis(config.REDIS_URL, { lazyConnect: false, maxRetriesPerRequest: 2 }));
  return new MemoryRateLimiter();
}

export const CONTROLLERS = [
  HealthController,
  OpenApiController,
  AuthController,
  InvitesController,
  FarmsController,
  SettingsController,
  CatalogController,
  CyclesController,
];

@Module({})
class AppModule {
  static register(deps: AppDeps): DynamicModule {
    const { config } = deps;
    if (config.NODE_ENV === 'production' && !deps.mailer) {
      throw new Error(
        'No email provider is configured for production (setup guide Part 2); invitations cannot be sent.',
      );
    }
    return {
      module: AppModule,
      controllers: CONTROLLERS,
      providers: [
        { provide: API_CONFIG, useValue: config },
        { provide: CLOCK, useValue: deps.clock ?? systemClock },
        { provide: RATE_LIMITER, useValue: deps.rateLimiter ?? rateLimiterFor(config) },
        {
          provide: BREACHED,
          useValue:
            deps.breached ?? (config.BREACHED_PASSWORD_CHECK === 'hibp' ? new HibpChecker() : noBreachCheck),
        },
        { provide: MAILER, useValue: deps.mailer ?? new LocalFileMailer('.local-mail') },
        { provide: FieldEncryption, useValue: new FieldEncryption(config.FIELD_ENCRYPTION_KEY) },
        {
          provide: TokenSigner,
          useFactory: () => TokenSigner.fromPem(config.JWT_ACCESS_PRIVATE_KEY, config.JWT_ACCESS_PUBLIC_KEY),
        },
        DbService,
        AuditService,
        AuthService,
        InvitesService,
        CatalogService,
        CyclesService,
        { provide: APP_GUARD, useClass: AccessGuard },
        { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
        { provide: APP_FILTER, useClass: ErrorFilter },
      ],
    };
  }
}

export interface RegisteredRoute {
  method: string;
  url: string;
}

export async function createApp(
  deps: AppDeps,
): Promise<{ app: NestFastifyApplication; routes: RegisteredRoute[] }> {
  const adapter = new FastifyAdapter({
    bodyLimit: 1_048_576,
    genReqId: () => randomUUID(),
    trustProxy: false,
  });
  const routes: RegisteredRoute[] = [];
  adapter.getInstance().addHook('onRoute', (r) => {
    for (const m of [r.method].flat())
      if (m !== 'HEAD' && m !== 'OPTIONS') routes.push({ method: m.toLowerCase(), url: r.url });
  });
  adapter.getInstance().addHook('onSend', async (req, reply) => {
    void reply.header('x-request-id', req.id);
  });
  const app = await NestFactory.create<NestFastifyApplication>(AppModule.register(deps), adapter, {
    logger: ['error', 'warn'],
  });
  await app.init();
  const limiter = app.get<RateLimiter>(RATE_LIMITER);
  if (limiter instanceof RedisRateLimiter)
    app
      .getHttpAdapter()
      .getInstance()
      .addHook('onClose', () => limiter.close());
  return { app, routes };
}
