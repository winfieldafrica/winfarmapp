import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import { api } from '@winfield/shared';
import { Authenticated, FarmAccess, WinfieldOnly } from '../auth/access.js';
import { type AppRequest, identityOf } from '../auth/access.guard.js';
import { parse } from '../common/errors.js';
import { CyclesService } from './cycles.service.js';

const ALL_WINFIELD = ['super_admin', 'agronomist', 'operations', 'analyst', 'field_officer'] as const;
const OPS = ['super_admin', 'operations'] as const;

/** Spec §2/§3: Operations records supply and runs the activation workflow; a second person approves;
 *  agronomists add supply-batch overrides; managers confirm receipt; farm members read their own cycles. */
@Controller('v1')
export class CyclesController {
  constructor(@Inject(CyclesService) private readonly cycles: CyclesService) {}

  @Post('farms/:farmId/supply-batches')
  @FarmAccess([], [...OPS])
  createBatch(@Req() req: AppRequest, @Param() params: unknown, @Body() body: unknown) {
    return this.cycles.createSupplyBatch(
      identityOf(req),
      parse(api.farmIdParam, params).farmId,
      parse(api.createSupplyBatchRequest, body),
    );
  }

  @Get('farms/:farmId/supply-batches')
  @FarmAccess(['owner', 'manager'], [...ALL_WINFIELD])
  batches(@Req() req: AppRequest, @Param() params: unknown) {
    return this.cycles.listSupplyBatches(identityOf(req), parse(api.farmIdParam, params).farmId);
  }

  @Get('farms/:farmId/cycles')
  @FarmAccess(['owner', 'manager'], [...ALL_WINFIELD])
  list(@Req() req: AppRequest, @Param() params: unknown) {
    return this.cycles.listCycles(identityOf(req), parse(api.farmIdParam, params).farmId);
  }

  @Post('cycles')
  @WinfieldOnly(...OPS)
  create(@Req() req: AppRequest, @Body() body: unknown) {
    return this.cycles.createCycle(identityOf(req), parse(api.createCycleRequest, body));
  }

  @Get('cycles/:cycleId')
  @FarmAccess(['owner', 'manager'], [...ALL_WINFIELD])
  get(@Req() req: AppRequest, @Param() params: unknown) {
    return this.cycles.getCycle(identityOf(req), parse(api.cycleIdParam, params).cycleId);
  }

  @Get('cycles/:cycleId/program')
  @FarmAccess(['owner', 'manager'], [...ALL_WINFIELD])
  program(@Req() req: AppRequest, @Param() params: unknown) {
    return this.cycles.effective(identityOf(req), parse(api.cycleIdParam, params).cycleId);
  }

  @Get('cycles/:cycleId/flags')
  @FarmAccess(['owner', 'manager'], [...ALL_WINFIELD])
  flags(@Req() req: AppRequest, @Param() params: unknown) {
    return this.cycles.listFlags(identityOf(req), parse(api.cycleIdParam, params).cycleId);
  }

  @Get('cycles/:cycleId/steps')
  @FarmAccess(['owner', 'manager'], [...ALL_WINFIELD])
  steps(@Req() req: AppRequest, @Param() params: unknown) {
    return this.cycles.listSteps(identityOf(req), parse(api.cycleIdParam, params).cycleId);
  }

  @Post('cycles/:cycleId/overrides')
  @FarmAccess([], ['agronomist'])
  override(@Req() req: AppRequest, @Param() params: unknown, @Body() body: unknown) {
    return this.cycles.addOverride(
      identityOf(req),
      parse(api.cycleIdParam, params).cycleId,
      parse(api.cycleOverrideRequest, body),
    );
  }

  @Post('cycles/:cycleId/request-activation')
  @HttpCode(200)
  @FarmAccess([], [...OPS])
  request(@Req() req: AppRequest, @Param() params: unknown) {
    return this.cycles.requestActivation(identityOf(req), parse(api.cycleIdParam, params).cycleId);
  }

  @Post('cycles/:cycleId/withdraw-request')
  @HttpCode(200)
  @FarmAccess([], [...OPS])
  withdraw(@Req() req: AppRequest, @Param() params: unknown) {
    return this.cycles.withdrawRequest(identityOf(req), parse(api.cycleIdParam, params).cycleId);
  }

  @Post('cycles/:cycleId/approve-activation')
  @HttpCode(200)
  @FarmAccess([], [...OPS])
  approve(@Req() req: AppRequest, @Param() params: unknown) {
    return this.cycles.approveActivation(identityOf(req), parse(api.cycleIdParam, params).cycleId);
  }

  @Post('cycles/:cycleId/suspend')
  @HttpCode(200)
  @FarmAccess([], [...OPS])
  suspend(@Req() req: AppRequest, @Param() params: unknown, @Body() body: unknown) {
    return this.cycles.setStatus(
      identityOf(req),
      parse(api.cycleIdParam, params).cycleId,
      'SUSPENDED',
      parse(api.reasonRequest, body).reason,
    );
  }

  @Post('cycles/:cycleId/resume')
  @HttpCode(200)
  @FarmAccess([], [...OPS])
  resume(@Req() req: AppRequest, @Param() params: unknown, @Body() body: unknown) {
    return this.cycles.setStatus(
      identityOf(req),
      parse(api.cycleIdParam, params).cycleId,
      'ACTIVE',
      parse(api.reasonRequest, body).reason,
    );
  }

  @Post('cycles/:cycleId/terminate')
  @HttpCode(200)
  @FarmAccess([], [...OPS])
  terminate(@Req() req: AppRequest, @Param() params: unknown, @Body() body: unknown) {
    return this.cycles.setStatus(
      identityOf(req),
      parse(api.cycleIdParam, params).cycleId,
      'TERMINATED',
      parse(api.reasonRequest, body).reason,
    );
  }

  @Post('cycles/:cycleId/receipt')
  @FarmAccess(['manager'], [])
  receipt(@Req() req: AppRequest, @Param() params: unknown, @Body() body: unknown) {
    return this.cycles.confirmReceipt(
      identityOf(req),
      parse(api.cycleIdParam, params).cycleId,
      parse(api.receiptRequest, body),
    );
  }

  @Get('me/entitlement')
  @Authenticated()
  entitlement(@Req() req: AppRequest) {
    return this.cycles.entitlement(identityOf(req));
  }
}
