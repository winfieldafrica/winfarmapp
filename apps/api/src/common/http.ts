import {
  type ArgumentsHost,
  type CallHandler,
  Catch,
  type ExceptionFilter,
  type ExecutionContext,
  HttpException,
  Inject,
  Injectable,
  Logger,
  type NestInterceptor,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { from, mergeMap, type Observable } from 'rxjs';
import type { AppRequest } from '../auth/access.guard.js';
import { AuditService } from './audit.service.js';
import { ApiError } from './errors.js';

const routeOf = (req: AppRequest) => `${req.method} ${req.routeOptions?.url ?? req.url.split('?')[0]}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const farmOf = (req: AppRequest) => {
  const id = ((req.params ?? {}) as Record<string, string>)['farmId'];
  return id && UUID.test(id) ? id : null;
};

/** Audits every allowed call to a non-public route: every Owner and Winfield read of farm data is included. */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(@Inject(AuditService) private readonly audit: AuditService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest<AppRequest>();
    return next.handle().pipe(
      mergeMap((body) => {
        if (!req.identity || req.accessRule?.kind === 'public') return from([body]);
        return from(
          this.audit
            .record(req.identity.userId, {
              action: routeOf(req),
              resource: req.url.split('?')[0] ?? '',
              result: 'allowed',
              farmId: farmOf(req),
              ip: req.ip,
              meta: { request_id: req.id },
            })
            .then(() => body),
        );
      }),
    );
  }
}

/** One error shape everywhere; denied attempts on protected routes are audited as 'denied'. */
@Catch()
@Injectable()
export class ErrorFilter implements ExceptionFilter {
  private readonly log = new Logger('http');
  constructor(@Inject(AuditService) private readonly audit: AuditService) {}

  async catch(err: unknown, host: ArgumentsHost): Promise<void> {
    const req = host.switchToHttp().getRequest<AppRequest>();
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    let status = 500;
    let code = 'internal_error';
    let message = 'Something went wrong. Try again.';
    let details: unknown;
    if (err instanceof ApiError) {
      ({ status, code, message, details } = err);
    } else if (err instanceof HttpException) {
      status = err.getStatus();
      code = status === 404 ? 'not_found' : status === 413 ? 'payload_too_large' : 'bad_request';
      message = status === 404 ? 'Not found.' : status === 413 ? 'Request is too large.' : 'Bad request.';
    } else if (
      typeof (err as { statusCode?: unknown })?.statusCode === 'number' &&
      (err as { statusCode: number }).statusCode < 500
    ) {
      status = (err as { statusCode: number }).statusCode; // Fastify body parsing / size errors
      code = status === 413 ? 'payload_too_large' : 'bad_request';
      message = status === 413 ? 'Request is too large.' : 'The request body could not be read.';
    } else {
      this.log.error(`${routeOf(req)} [${req.id}] ${(err as Error)?.stack ?? String(err)}`);
    }

    if ([401, 403, 404, 429].includes(status) && req.accessRule && req.accessRule.kind !== 'public') {
      await this.audit
        .record(req.identity?.userId ?? null, {
          action: routeOf(req),
          resource: req.url.split('?')[0] ?? '',
          result: 'denied',
          farmId: farmOf(req),
          ip: req.ip,
          meta: { request_id: req.id, status, code },
        })
        .catch(() => undefined); // already logged loudly by AuditService
    }
    void reply
      .status(status)
      .send({ code, message, ...(details === undefined ? {} : { details }), request_id: req.id });
  }
}
