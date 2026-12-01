import { Controller, Get } from '@nestjs/common';
import { Public } from './auth/access.js';
import { buildOpenApi } from './openapi.js';

@Controller('v1')
export class OpenApiController {
  private readonly doc = buildOpenApi();

  @Get('openapi.json')
  @Public()
  openapi() {
    return this.doc;
  }
}
