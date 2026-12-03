import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Put, Req } from '@nestjs/common';
import { api } from '@winfield/shared';
import { validateBoundary } from '@winfield/shared/geo';
import { sql } from 'kysely';
import { Authenticated, FarmAccess, WinfieldOnly } from '../auth/access.js';
import { type AppRequest, identityOf } from '../auth/access.guard.js';
import { ApiError, badRequest, notFound, parse } from '../common/errors.js';
import { DbService } from '../db/db.service.js';

const ALL_WINFIELD = ['super_admin', 'agronomist', 'operations', 'analyst', 'field_officer'] as const;
const farmCols = ['id', 'name', 'country', 'region', 'timezone', 'status', 'created_at'] as const;
const blockCols = ['id', 'farm_id', 'name', 'area_ha', 'region', 'geo_boundary', 'created_at'] as const;
const iso = <T extends { created_at: Date }>(r: T) => ({ ...r, created_at: r.created_at.toISOString() });
const presentBlock = <T extends { created_at: Date; geo_boundary: unknown }>({ geo_boundary, ...b }: T) => ({
  ...iso(b),
  boundary: geo_boundary ?? null,
});

/** Validates a boundary and computes its area, or refuses with every problem found. */
function checkedBoundary(input: unknown) {
  const r = validateBoundary(input);
  if (!r.ok)
    throw new ApiError(
      400,
      'invalid_boundary',
      'The block boundary is not a valid polygon.',
      r.errors.map((message) => ({ path: 'boundary', message })),
    );
  return r;
}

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
    const farm = await this.db
      .withUser(me.userId, (tx) =>
        tx
          .insertInto('farms')
          .values({
            name: input.name,
            country: input.country,
            region: input.region ?? null,
            timezone: input.timezone,
            created_by: me.userId,
          })
          .returning([...farmCols])
          .executeTakeFirstOrThrow(),
      )
      .catch((e: { message?: string }) => {
        if (e.message?.includes('IANA time zone'))
          throw badRequest(
            'invalid_timezone',
            'timezone must be an IANA time zone name such as Africa/Nairobi.',
          );
        throw e;
      });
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
    if (input.boundary && input.area_ha !== undefined)
      throw badRequest(
        'area_from_boundary',
        'Give a boundary or an area, not both: the area is computed from the boundary.',
      );
    const geo = input.boundary ? checkedBoundary(input.boundary) : null;
    try {
      const b = await this.db.withUser(identityOf(req).userId, (tx) =>
        tx
          .insertInto('blocks')
          .values({
            farm_id: farmId,
            name: input.name,
            area_ha: geo
              ? geo.area_ha.toFixed(2)
              : input.area_ha === undefined
                ? null
                : String(input.area_ha),
            region: input.region ?? null,
            geo_boundary: geo ? JSON.stringify(geo.polygon) : null,
          })
          .returning([...blockCols])
          .executeTakeFirstOrThrow(),
      );
      return presentBlock(b);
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
    return rows.map(presentBlock);
  }

  /**
   * Sets or replaces a block's boundary (location data) and its computed area. Audited with the old and new area;
   * the coordinates themselves are not copied into the audit log.
   */
  @Put('blocks/:blockId/boundary')
  @FarmAccess([], ['super_admin', 'operations'])
  async setBoundary(@Req() req: AppRequest, @Param() params: unknown, @Body() body: unknown) {
    const { blockId } = parse(api.blockIdParam, params);
    const geo = checkedBoundary(parse(api.setBlockBoundaryRequest, body).boundary);
    return this.db.withUser(identityOf(req).userId, async (tx) => {
      const before = await tx
        .selectFrom('blocks')
        .select(['farm_id', 'area_ha', 'geo_boundary'])
        .where('id', '=', blockId)
        .executeTakeFirst();
      if (!before) throw notFound();
      const b = await tx
        .updateTable('blocks')
        .set({ geo_boundary: JSON.stringify(geo.polygon), area_ha: geo.area_ha.toFixed(2) })
        .where('id', '=', blockId)
        .returning([...blockCols])
        .executeTakeFirstOrThrow();
      await sql`SELECT app.write_audit('block.boundary_set', ${'block:' + blockId}, ${before.farm_id}::uuid, 'allowed', NULL,
        ${JSON.stringify({ replaced: before.geo_boundary !== null, area_ha_from: before.area_ha, area_ha_to: b.area_ha })}::jsonb)`.execute(
        tx,
      );
      return presentBlock(b);
    });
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
