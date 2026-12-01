import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Put, Req } from '@nestjs/common';
import { api } from '@winfield/shared';
import { sql } from 'kysely';
import { Authenticated, FarmAccess, WinfieldOnly } from '../auth/access.js';
import { type AppRequest, identityOf } from '../auth/access.guard.js';
import { badRequest, notFound, parse } from '../common/errors.js';
import { DbService } from '../db/db.service.js';

const ALL_WINFIELD = ['super_admin', 'agronomist', 'operations', 'analyst', 'field_officer'] as const;
const farmCols = ['id', 'name', 'country', 'region', 'status', 'created_at'] as const;
const blockCols = ['id', 'farm_id', 'name', 'area_ha', 'region', 'created_at'] as const;
const iso = <T extends { created_at: Date }>(r: T) => ({ ...r, created_at: r.created_at.toISOString() });

/** Farms, blocks and teams. Every query runs inside withUser, so row-level security applies to each one. */
@Controller('v1')
export class FarmsController {
  constructor(@Inject(DbService) private readonly db: DbService) {}

  @Get('me')
  @Authenticated()
  async me(@Req() req: AppRequest) {
    const me = identityOf(req);
    const user = await this.db.withUser(me.userId, (tx) =>
      tx
        .selectFrom('users')
        .select(['id', 'email', 'display_name', 'kind', 'winfield_role', 'locale'])
        .where('id', '=', me.userId)
        .executeTakeFirstOrThrow(),
    );
    return {
      ...user,
      memberships: me.memberships,
      mfa_required: me.winfieldRole !== null || me.memberships.some((m) => m.farm_role === 'owner'),
    };
  }

  @Post('farms')
  @WinfieldOnly('super_admin', 'operations')
  async createFarm(@Req() req: AppRequest, @Body() body: unknown) {
    const input = parse(api.createFarmRequest, body);
    const me = identityOf(req);
    const farm = await this.db.withUser(me.userId, (tx) =>
      tx
        .insertInto('farms')
        .values({
          name: input.name,
          country: input.country,
          region: input.region ?? null,
          created_by: me.userId,
        })
        .returning([...farmCols])
        .executeTakeFirstOrThrow(),
    );
    return iso(farm);
  }

  /** Winfield staff see every farm; farm users see only their own (row-level security decides). */
  @Get('farms')
  @Authenticated()
  async listFarms(@Req() req: AppRequest) {
    const rows = await this.db.withUser(identityOf(req).userId, (tx) =>
      tx
        .selectFrom('farms')
        .select([...farmCols])
        .orderBy('name')
        .execute(),
    );
    return rows.map(iso);
  }

  @Get('farms/:farmId')
  @FarmAccess(['owner', 'manager'], [...ALL_WINFIELD])
  async getFarm(@Req() req: AppRequest, @Param() params: unknown) {
    const { farmId } = parse(api.farmIdParam, params);
    const farm = await this.db.withUser(identityOf(req).userId, (tx) =>
      tx
        .selectFrom('farms')
        .select([...farmCols])
        .where('id', '=', farmId)
        .executeTakeFirst(),
    );
    if (!farm) throw notFound();
    return iso(farm);
  }

  @Post('farms/:farmId/blocks')
  @FarmAccess([], ['super_admin', 'operations'])
  async createBlock(@Req() req: AppRequest, @Param() params: unknown, @Body() body: unknown) {
    const { farmId } = parse(api.farmIdParam, params);
    const input = parse(api.createBlockRequest, body);
    try {
      const b = await this.db.withUser(identityOf(req).userId, (tx) =>
        tx
          .insertInto('blocks')
          .values({
            farm_id: farmId,
            name: input.name,
            area_ha: input.area_ha === undefined ? null : String(input.area_ha),
            region: input.region ?? null,
          })
          .returning([...blockCols])
          .executeTakeFirstOrThrow(),
      );
      return iso(b);
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw badRequest('block_exists', 'A block with this name already exists on this farm.');
      if ((e as { code?: string }).code === '23503') throw notFound();
      throw e;
    }
  }

  @Get('farms/:farmId/blocks')
  @FarmAccess(['owner', 'manager'], [...ALL_WINFIELD])
  async listBlocks(@Req() req: AppRequest, @Param() params: unknown) {
    const { farmId } = parse(api.farmIdParam, params);
    const rows = await this.db.withUser(identityOf(req).userId, (tx) =>
      tx
        .selectFrom('blocks')
        .select([...blockCols])
        .where('farm_id', '=', farmId)
        .orderBy('name')
        .execute(),
    );
    return rows.map(iso);
  }

  /** Team list through app.farm_team: names and roles only, never other people's emails or phones. */
  @Get('farms/:farmId/team')
  @FarmAccess(['owner', 'manager'], [...ALL_WINFIELD])
  async team(@Req() req: AppRequest, @Param() params: unknown) {
    const { farmId } = parse(api.farmIdParam, params);
    const r = await this.db.withUser(identityOf(req).userId, (tx) =>
      sql<{
        user_id: string;
        display_name: string;
        farm_role: string;
        block_ids: string[];
      }>`SELECT * FROM app.farm_team(${farmId}) ORDER BY farm_role DESC, display_name`.execute(tx),
    );
    return r.rows;
  }

  /** Removal takes effect on the person's next request (memberships are read per request). Owners remove managers only. */
  @Delete('farms/:farmId/members/:userId')
  @HttpCode(204)
  @FarmAccess(['owner'], ['super_admin', 'operations'])
  async removeMember(@Req() req: AppRequest, @Param() params: unknown) {
    const { farmId, userId } = parse(api.memberParam, params);
    const me = identityOf(req);
    const removed = await this.db.withUser(me.userId, async (tx) => {
      let q = tx
        .updateTable('farm_memberships')
        .set({ active: false })
        .where('farm_id', '=', farmId)
        .where('user_id', '=', userId)
        .where('active', '=', true);
      if (!me.winfieldRole) q = q.where('farm_role', '=', 'manager');
      const r = await q.executeTakeFirst();
      if (Number(r.numUpdatedRows) === 0) return false;
      await tx
        .deleteFrom('block_assignments')
        .where('user_id', '=', userId)
        .where('block_id', 'in', (b) => b.selectFrom('blocks').select('id').where('farm_id', '=', farmId))
        .execute();
      return true;
    });
    if (!removed) throw notFound();
  }

  /** Replaces the managers assigned to a block. Each must be an active manager of the block's farm. */
  @Put('blocks/:blockId/managers')
  @FarmAccess(['owner'], ['super_admin', 'operations'])
  async setBlockManagers(@Req() req: AppRequest, @Param() params: unknown, @Body() body: unknown) {
    const { blockId } = parse(api.blockIdParam, params);
    const { user_ids } = parse(api.setBlockManagersRequest, body);
    const ids = [...new Set(user_ids)];
    return this.db.withUser(identityOf(req).userId, async (tx) => {
      const block = await tx
        .selectFrom('blocks')
        .select(['id', 'farm_id'])
        .where('id', '=', blockId)
        .executeTakeFirst();
      if (!block) throw notFound();
      if (ids.length) {
        const managers = await tx
          .selectFrom('farm_memberships')
          .select('user_id')
          .where('farm_id', '=', block.farm_id)
          .where('farm_role', '=', 'manager')
          .where('active', '=', true)
          .where('user_id', 'in', ids)
          .execute();
        if (managers.length !== ids.length)
          throw badRequest('not_a_manager', 'Every person assigned must be an active manager of this farm.');
      }
      await tx.deleteFrom('block_assignments').where('block_id', '=', blockId).execute();
      if (ids.length)
        await tx
          .insertInto('block_assignments')
          .values(ids.map((user_id) => ({ block_id: blockId, user_id })))
          .execute();
      return { block_id: blockId, user_ids: ids };
    });
  }
}
