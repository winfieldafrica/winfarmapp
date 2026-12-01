import { Controller, Get } from '@nestjs/common';
import { healthBody, type HealthBody } from '@winfield/shared';
import { Public } from './auth/access.js';

/** Liveness only; database readiness is checked when the pools start (DbService.onModuleInit). */
@Controller()
export class HealthController {
  @Get('health')
  @Public()
  health(): HealthBody {
    return healthBody('api');
  }
}
