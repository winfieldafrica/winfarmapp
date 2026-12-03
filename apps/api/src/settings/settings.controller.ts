import { Body, Controller, Get, Inject, Param, Put, Req } from '@nestjs/common';
import { api } from '@winfield/shared';
import { sql } from 'kysely';
import { WinfieldOnly } from '../auth/access.js';
import { type AppRequest, identityOf } from '../auth/access.guard.js';
import { badRequest, notFound, parse } from '../common/errors.js';
import { DbService } from '../db/db.service.js';

const ALL_WINFIELD = ['super_admin', 'agronomist', 'operations', 'analyst', 'field_officer'] as const;
const jsonType = (v: unknown) =>
  typeof v === 'boolean' ? 'boolean' : typeof v === 'number' ? 'number' : 'string';

/**
 * System settings. Existing keys only (settings are created by reviewed migrations), and a value keeps its type.
 * Every change is written to the audit log by the database (010 settings_audit), with the reason given here.
 */
@Controller('v1/settings')
export class SettingsController {
  constructor(@Inject(DbService) private readonly db: DbService) {}

  @Get()
  @WinfieldOnly(...ALL_WINFIELD)
  async list(@Req() req: AppRequest) {
    const rows = await this.db.withUser(identityOf(req).userId, (tx) =>
      tx.selectFrom('system_settings').select(['key', 'value', 'updated_at']).orderBy('key').execute(),
    );
    return rows.map((r) => ({ ...r, updated_at: r.updated_at.toISOString() }));
  }

  @Put(':key')
  @WinfieldOnly('super_admin')
  async set(@Req() req: AppRequest, @Param() params: unknown, @Body() body: unknown) {
    const { key } = parse(api.settingKeyParam, params);
    const { value, reason } = parse(api.setSettingRequest, body);
    const me = identityOf(req);
    return this.db.withUser(me.userId, async (tx) => {
      const current = await tx
        .selectFrom('system_settings')
        .select('value')
        .where('key', '=', key)
        .executeTakeFirst();
      if (!current) throw notFound('No such setting.');
      if (jsonType(current.value) !== jsonType(value))
        throw badRequest('wrong_type', `The setting "${key}" takes a ${jsonType(current.value)} value.`);
      await sql`SELECT set_config('app.setting_reason', ${reason}, true)`.execute(tx);
      const r = await tx
        .updateTable('system_settings')
        .set({ value: JSON.stringify(value), updated_by: me.userId, updated_at: new Date() })
        .where('key', '=', key)
        .returning(['key', 'value', 'updated_at'])
        .executeTakeFirstOrThrow();
      return { ...r, updated_at: r.updated_at.toISOString() };
    });
  }
}
