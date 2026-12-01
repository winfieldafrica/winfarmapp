import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Query, Req } from '@nestjs/common';
import { api } from '@winfield/shared';
import { WinfieldOnly } from '../auth/access.js';
import { type AppRequest, identityOf } from '../auth/access.guard.js';
import { parse } from '../common/errors.js';
import { CatalogService } from './catalog.service.js';

// Spec §2: agronomists author and approve the catalog; every Winfield role can read it; farms never see it
// (they read their program through the cycle snapshot). The database enforces the same with RLS and 008.
const READ = ['super_admin', 'agronomist', 'operations', 'analyst', 'field_officer'] as const;
const AUTHOR = 'agronomist' as const;

@Controller('v1/catalog')
export class CatalogController {
  constructor(@Inject(CatalogService) private readonly catalog: CatalogService) {}

  @Get('crops')
  @WinfieldOnly(...READ)
  crops(@Req() req: AppRequest) {
    return this.catalog.listCrops(identityOf(req));
  }

  @Post('crops')
  @WinfieldOnly(AUTHOR)
  createCrop(@Req() req: AppRequest, @Body() body: unknown) {
    return this.catalog.createCrop(identityOf(req), parse(api.createCropRequest, body));
  }

  @Post('crops/:cropId/varieties')
  @WinfieldOnly(AUTHOR)
  createVariety(@Req() req: AppRequest, @Param() params: unknown, @Body() body: unknown) {
    return this.catalog.createVariety(
      identityOf(req),
      parse(api.cropIdParam, params).cropId,
      parse(api.createVarietyRequest, body).name,
    );
  }

  @Get('threats')
  @WinfieldOnly(...READ)
  threats(@Req() req: AppRequest) {
    return this.catalog.listLibrary(identityOf(req), 'threats');
  }

  @Post('threats')
  @WinfieldOnly(AUTHOR)
  createThreat(@Req() req: AppRequest, @Body() body: unknown) {
    return this.catalog.createEntry(identityOf(req), 'threats', parse(api.createThreatRequest, body));
  }

  @Post('threats/:entryId/approve')
  @HttpCode(200)
  @WinfieldOnly(AUTHOR)
  approveThreat(@Req() req: AppRequest, @Param() params: unknown) {
    return this.catalog.setEntryStatus(
      identityOf(req),
      'threats',
      parse(api.entryIdParam, params).entryId,
      'APPROVED',
    );
  }

  @Post('threats/:entryId/retire')
  @HttpCode(200)
  @WinfieldOnly(AUTHOR)
  retireThreat(@Req() req: AppRequest, @Param() params: unknown) {
    return this.catalog.setEntryStatus(
      identityOf(req),
      'threats',
      parse(api.entryIdParam, params).entryId,
      'RETIRED',
    );
  }

  @Get('products')
  @WinfieldOnly(...READ)
  products(@Req() req: AppRequest) {
    return this.catalog.listLibrary(identityOf(req), 'products');
  }

  @Post('products')
  @WinfieldOnly(AUTHOR)
  createProduct(@Req() req: AppRequest, @Body() body: unknown) {
    return this.catalog.createEntry(identityOf(req), 'products', parse(api.createProductRequest, body));
  }

  @Post('products/:entryId/approve')
  @HttpCode(200)
  @WinfieldOnly(AUTHOR)
  approveProduct(@Req() req: AppRequest, @Param() params: unknown) {
    return this.catalog.setEntryStatus(
      identityOf(req),
      'products',
      parse(api.entryIdParam, params).entryId,
      'APPROVED',
    );
  }

  @Post('products/:entryId/retire')
  @HttpCode(200)
  @WinfieldOnly(AUTHOR)
  retireProduct(@Req() req: AppRequest, @Param() params: unknown) {
    return this.catalog.setEntryStatus(
      identityOf(req),
      'products',
      parse(api.entryIdParam, params).entryId,
      'RETIRED',
    );
  }

  @Get('programs')
  @WinfieldOnly(...READ)
  programs(@Req() req: AppRequest) {
    return this.catalog.listPrograms(identityOf(req));
  }

  /** Must be declared before programs/:programId so "resolve" is not read as an id. */
  @Get('programs/resolve')
  @WinfieldOnly(...READ)
  resolve(@Req() req: AppRequest, @Query() query: unknown) {
    return this.catalog.resolve(identityOf(req), parse(api.resolveQuery, query));
  }

  @Post('programs')
  @WinfieldOnly(AUTHOR)
  createProgram(@Req() req: AppRequest, @Body() body: unknown) {
    return this.catalog.createProgram(identityOf(req), parse(api.createProgramRequest, body));
  }

  @Get('programs/:programId')
  @WinfieldOnly(...READ)
  program(@Req() req: AppRequest, @Param() params: unknown) {
    return this.catalog.getProgram(identityOf(req), parse(api.programIdParam, params).programId);
  }

  @Post('programs/:programId/versions')
  @WinfieldOnly(AUTHOR)
  createVersion(@Req() req: AppRequest, @Param() params: unknown, @Body() body: unknown) {
    return this.catalog.createVersion(
      identityOf(req),
      parse(api.programIdParam, params).programId,
      parse(api.createVersionRequest, body),
    );
  }

  @Get('program-versions/:versionId')
  @WinfieldOnly(...READ)
  version(@Req() req: AppRequest, @Param() params: unknown) {
    return this.catalog.getVersion(identityOf(req), parse(api.versionIdParam, params).versionId);
  }

  @Put('program-versions/:versionId')
  @WinfieldOnly(AUTHOR)
  updateVersion(@Req() req: AppRequest, @Param() params: unknown, @Body() body: unknown) {
    return this.catalog.updateVersion(
      identityOf(req),
      parse(api.versionIdParam, params).versionId,
      parse(api.updateVersionRequest, body),
    );
  }

  @Post('program-versions/:versionId/submit')
  @HttpCode(200)
  @WinfieldOnly(AUTHOR)
  submit(@Req() req: AppRequest, @Param() params: unknown) {
    return this.catalog.transition(identityOf(req), parse(api.versionIdParam, params).versionId, 'IN_REVIEW');
  }

  @Post('program-versions/:versionId/approve')
  @HttpCode(200)
  @WinfieldOnly(AUTHOR)
  approve(@Req() req: AppRequest, @Param() params: unknown) {
    return this.catalog.transition(identityOf(req), parse(api.versionIdParam, params).versionId, 'APPROVED');
  }

  @Post('program-versions/:versionId/return')
  @HttpCode(200)
  @WinfieldOnly(AUTHOR)
  sendBack(@Req() req: AppRequest, @Param() params: unknown, @Body() body: unknown) {
    const { reason } = parse(api.returnVersionRequest, body);
    return this.catalog.transition(
      identityOf(req),
      parse(api.versionIdParam, params).versionId,
      'DRAFT',
      reason,
    );
  }

  @Post('program-versions/:versionId/retire')
  @HttpCode(200)
  @WinfieldOnly(AUTHOR)
  retire(@Req() req: AppRequest, @Param() params: unknown) {
    return this.catalog.transition(identityOf(req), parse(api.versionIdParam, params).versionId, 'RETIRED');
  }

  @Post('program-versions/validate')
  @HttpCode(200)
  @WinfieldOnly(...READ)
  validate(@Req() req: AppRequest, @Body() body: unknown) {
    const { crop_id, content } = parse(api.validateRequest, body);
    return this.catalog.validateDraft(identityOf(req), crop_id, content);
  }
}
