import { Inject, Injectable } from '@nestjs/common';
import type { api } from '@winfield/shared';
import { signEntitlement } from '@winfield/shared/entitlement';
import {
  applyOverrides,
  effectiveProgram,
  type Issue,
  validateProgram,
  validateSchema,
} from '@winfield/shared/program';
import { sql } from 'kysely';
import type { Identity } from '../auth/access.js';
import { CatalogService } from '../catalog/catalog.service.js';
import type { Clock } from '../common/clock.js';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../common/errors.js';
import type { ApiConfig } from '../config.js';
import { DbService, type Tx } from '../db/db.service.js';
import { API_CONFIG, CLOCK } from '../tokens.js';

/** The calendar date at an instant in an IANA time zone. */
export const localToday = (now: Date, timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    now,
  );

type CycleRow = Awaited<ReturnType<CyclesService['loadCycle']>>;
const dateOnly = (d: Date | string | null) =>
  d === null
    ? null
    : typeof d === 'string'
      ? d.slice(0, 10)
      : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Database refusals (state machine, two-person rule, demo guard, event gate, 009) mapped to user-safe errors. */
function mapDbError(err: unknown): never {
  if (err instanceof ApiError) throw err;
  const e = err as { code?: string; message?: string };
  const msg = e.message ?? '';
  if (msg.includes('Awaiting Winfield activation'))
    throw conflict(
      'awaiting_activation',
      'Awaiting Winfield activation: this cycle is not active, so nothing can be recorded yet.',
    );
  if (msg.includes('is CLOSED'))
    throw conflict('cycle_closed', 'This cycle is closed: nothing more can be recorded.');
  if (msg.includes('cannot be recorded for that period'))
    throw conflict('outside_active_period', 'This work is dated in a period when the cycle was not active.');
  if (msg.includes('two-person rule'))
    throw new ApiError(403, 'two_person_rule', 'The person who requested activation cannot also approve it.');
  if (msg.includes('demo crops cannot be activated'))
    throw conflict('demo_crop', 'Demo crops cannot be activated in this environment.');
  if (msg.includes('illegal cycle status change'))
    throw conflict('illegal_transition', msg.replace(/^ERROR:\s*/, ''));
  if (msg.includes('reason is required') || msg.includes('give a new reason'))
    throw badRequest('reason_required', msg.replace(/^ERROR:\s*/, ''));
  if (msg.includes('only APPROVED program versions'))
    throw badRequest('program_not_approved', 'Only an APPROVED program version can be attached to a cycle.');
  if (msg.includes('supply batch crop does not match'))
    throw badRequest('crop_mismatch', 'The program is for a different crop than the supply batch.');
  if (msg.includes('farm account is')) throw conflict('farm_inactive', 'The farm account is not active.');
  if (msg.includes('only be recorded while the cycle is DRAFT'))
    throw conflict(
      'not_draft',
      'Supply-batch overrides can only be recorded before activation is requested. After activation, use an amendment.',
    );
  if (msg.includes('only an active Winfield super admin or operations user'))
    throw forbidden('Only Winfield operations or a super admin can approve activation.');
  if (e.code === '42501') throw forbidden();
  if (e.code === '23503') throw notFound();
  throw err;
}

@Injectable()
export class CyclesService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  private run<T>(me: Identity, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.withUser(me.userId, fn).catch(mapDbError);
  }

  // ───────── Supply batches ─────────
  createSupplyBatch(me: Identity, farmId: string, input: api.SupplyBatchCreate) {
    return this.run(me, async (tx) => {
      const block = await tx
        .selectFrom('blocks')
        .select('id')
        .where('id', '=', input.block_id)
        .where('farm_id', '=', farmId)
        .executeTakeFirst();
      if (!block) throw badRequest('block_not_on_farm', 'The block does not belong to this farm.');
      return tx
        .insertInto('supply_batches')
        .values({
          farm_id: farmId,
          block_id: input.block_id,
          crop_id: input.crop_id,
          variety_id: input.variety_id ?? null,
          nursery_lot_code: input.nursery_lot_code,
          quantity: input.quantity,
          plant_spec: input.plant_spec ? JSON.stringify(input.plant_spec) : null,
          supply_date: input.supply_date,
          delivery_note_ref: input.delivery_note_ref ?? null,
          created_by: me.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    }).then((b) => ({ ...b, supply_date: dateOnly(b.supply_date), created_at: b.created_at.toISOString() }));
  }

  listSupplyBatches(me: Identity, farmId: string) {
    return this.run(me, (tx) =>
      tx
        .selectFrom('supply_batches')
        .selectAll()
        .where('farm_id', '=', farmId)
        .orderBy('supply_date', 'desc')
        .execute(),
    ).then((rows) =>
      rows.map((b) => ({
        ...b,
        supply_date: dateOnly(b.supply_date),
        created_at: b.created_at.toISOString(),
      })),
    );
  }

  // ───────── Cycles ─────────
  /** Creates a DRAFT cycle. The database freezes the program version's content onto it as the snapshot. */
  async createCycle(
    me: Identity,
    input: { supply_batch_id: string; program_version_id?: string | undefined },
  ) {
    const id = await this.run(me, async (tx) => {
      const sb = await tx
        .selectFrom('supply_batches as s')
        .innerJoin('blocks as b', 'b.id', 's.block_id')
        .innerJoin('farms as f', 'f.id', 's.farm_id')
        .select([
          's.id',
          's.farm_id',
          's.block_id',
          's.crop_id',
          's.variety_id',
          'b.region as block_region',
          'f.region as farm_region',
        ])
        .where('s.id', '=', input.supply_batch_id)
        .executeTakeFirst();
      if (!sb) throw notFound('Supply batch not found.');
      let versionId = input.program_version_id;
      if (!versionId) {
        const region = sb.block_region ?? sb.farm_region ?? undefined;
        versionId = (
          await this.catalog.resolve(me, {
            crop_id: sb.crop_id,
            variety_id: sb.variety_id ?? undefined,
            region,
          })
        ).version_id;
      }
      const row = await tx
        .insertInto('crop_cycles')
        .values({
          farm_id: sb.farm_id,
          block_id: sb.block_id,
          supply_batch_id: sb.id,
          program_version_id: versionId,
          created_by: me.userId,
          program_snapshot: '{}',
          cycle_type: 'SHORT_CYCLE',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });
    return this.getCycle(me, id);
  }

  private async loadCycle(tx: Tx, cycleId: string) {
    const c = await tx.selectFrom('crop_cycles').selectAll().where('id', '=', cycleId).executeTakeFirst();
    if (!c) throw notFound();
    const history = await tx
      .selectFrom('cycle_status_history')
      .select(['status', 'changed_at', 'changed_by', 'reason'])
      .where('cycle_id', '=', cycleId)
      .orderBy('id')
      .execute();
    const override = await tx
      .selectFrom('cycle_overrides')
      .select(['version_no', 'overrides'])
      .where('cycle_id', '=', cycleId)
      .orderBy('version_no', 'desc')
      .limit(1)
      .executeTakeFirst();
    return { c, history, override };
  }

  private present({ c, history, override }: CycleRow) {
    return {
      id: c.id,
      farm_id: c.farm_id,
      block_id: c.block_id,
      supply_batch_id: c.supply_batch_id,
      program_version_id: c.program_version_id,
      cycle_type: c.cycle_type,
      status: c.status,
      clock_start_date: dateOnly(c.clock_start_date),
      planting_date_confirmed: dateOnly(c.planting_date_confirmed),
      clock_anchor: c.clock_anchor,
      projected_end_date: dateOnly(c.projected_end_date),
      requested_by: c.requested_by,
      requested_at: c.requested_at?.toISOString() ?? null,
      approved_by: c.approved_by,
      approved_at: c.approved_at?.toISOString() ?? null,
      status_reason: c.status_reason,
      override_version: override?.version_no ?? null,
      history: history.map((h) => ({
        status: h.status,
        changed_at: h.changed_at.toISOString(),
        changed_by: h.changed_by,
        reason: h.reason,
      })),
    };
  }

  getCycle(me: Identity, cycleId: string) {
    return this.run(me, (tx) => this.loadCycle(tx, cycleId)).then((r) => this.present(r));
  }

  listCycles(me: Identity, farmId: string) {
    return this.run(me, async (tx) => {
      const ids = await tx
        .selectFrom('crop_cycles')
        .select('id')
        .where('farm_id', '=', farmId)
        .orderBy('created_at', 'desc')
        .execute();
      return Promise.all(ids.map(async ({ id }) => this.present(await this.loadCycle(tx, id))));
    });
  }

  /** The program this cycle runs: frozen snapshot + latest supply-batch override. */
  async effective(me: Identity, cycleId: string) {
    return this.run(me, async (tx) => {
      const { c, override } = await this.loadCycle(tx, cycleId);
      return {
        program_version_id: c.program_version_id,
        override_version: override?.version_no ?? null,
        content: effectiveProgram(c.program_snapshot, override?.overrides ?? null),
      };
    });
  }

  listSteps(me: Identity, cycleId: string) {
    return this.run(me, (tx) =>
      tx
        .selectFrom('expected_steps')
        .selectAll()
        .where('cycle_id', '=', cycleId)
        .orderBy('earliest_at')
        .orderBy('step_key')
        .execute(),
    ).then((rows) =>
      rows.map((s) => ({
        ...s,
        earliest_at: s.earliest_at.toISOString(),
        due_at: s.due_at.toISOString(),
        latest_at: s.latest_at.toISOString(),
        updated_at: s.updated_at.toISOString(),
      })),
    );
  }

  /** Steps that were already overdue when the schedule was generated: for review, never counted as missed. */
  listFlags(me: Identity, cycleId: string) {
    return this.run(me, async (tx) => {
      await this.loadCycle(tx, cycleId);
      return tx
        .selectFrom('expected_step_flags')
        .select(['step_key', 'kind', 'title', 'earliest_at', 'due_at', 'latest_at', 'reason', 'generated_at'])
        .where('cycle_id', '=', cycleId)
        .orderBy('earliest_at')
        .orderBy('step_key')
        .execute();
    }).then((rows) =>
      rows.map((f) => ({
        ...f,
        earliest_at: f.earliest_at.toISOString(),
        due_at: f.due_at.toISOString(),
        latest_at: f.latest_at.toISOString(),
        generated_at: f.generated_at.toISOString(),
      })),
    );
  }

  /** Supply-batch override (fourth layer): agronomist only, DRAFT only; the effective program must still validate. */
  async addOverride(
    me: Identity,
    cycleId: string,
    input: { overrides: Record<string, unknown>; reason: string },
  ) {
    await this.run(me, async (tx) => {
      const { c } = await this.loadCycle(tx, cycleId);
      if (c.status !== 'DRAFT')
        throw conflict(
          'not_draft',
          'Supply-batch overrides can only be recorded before activation is requested. After activation, use an amendment.',
        );
      let merged: unknown;
      try {
        merged = applyOverrides(c.program_snapshot, input.overrides);
      } catch (e) {
        throw new ApiError(400, 'program_invalid', 'The overrides cannot be applied to the program.', [
          { path: 'overrides', message: (e as Error).message },
        ]);
      }
      await this.requireValid(tx, c.program_version_id, merged);
      await tx
        .insertInto('cycle_overrides')
        .values({
          cycle_id: cycleId,
          overrides: JSON.stringify(input.overrides),
          reason: input.reason,
          created_by: me.userId,
          version_no: 1,
        })
        .execute();
    });
    return this.getCycle(me, cycleId);
  }

  private async requireValid(tx: Tx, programVersionId: string, content: unknown) {
    const crop = await tx
      .selectFrom('program_versions as v')
      .innerJoin('crop_programs as p', 'p.id', 'v.program_id')
      .innerJoin('crops as c', 'c.id', 'p.crop_id')
      .select(['c.name', 'c.cycle_type'])
      .where('v.id', '=', programVersionId)
      .executeTakeFirstOrThrow();
    const threats = await tx.selectFrom('threats').select('key').where('status', '=', 'APPROVED').execute();
    const products = await tx.selectFrom('products').select('id').where('status', '=', 'APPROVED').execute();
    const r = validateProgram(content, {
      cropName: crop.name,
      cycleType: crop.cycle_type,
      approvedThreatKeys: new Set(threats.map((t) => t.key)),
      approvedProductIds: new Set(products.map((p) => p.id)),
    });
    if (!r.ok)
      throw new ApiError(400, 'program_invalid', "The cycle's effective program fails validation.", r.issues);
  }

  // ───────── Activation workflow (state machine and two-person rule enforced by the database) ─────────
  /**
   * Activation needs a mapped block (setting require_block_boundary, default on; every change to it is audited by
   * the database). Read by Winfield staff, who are the only ones who request or approve activation. A missing
   * setting counts as on.
   */
  private async requireBoundary(tx: Tx, blockId: string) {
    const setting = await tx
      .selectFrom('system_settings')
      .select('value')
      .where('key', '=', 'require_block_boundary')
      .executeTakeFirst();
    if (setting?.value === false) return;
    const block = await tx
      .selectFrom('blocks')
      .select('geo_boundary')
      .where('id', '=', blockId)
      .executeTakeFirstOrThrow();
    if (block.geo_boundary === null)
      throw conflict(
        'block_boundary_required',
        "The block has no boundary: map the block's boundary before activation.",
      );
  }

  async requestActivation(me: Identity, cycleId: string) {
    await this.run(me, async (tx) => {
      const { c, override } = await this.loadCycle(tx, cycleId);
      if (c.status !== 'DRAFT')
        throw conflict('illegal_transition', `A ${c.status} cycle cannot be put forward for activation.`);
      await this.requireBoundary(tx, c.block_id);
      const content = effectiveProgram(c.program_snapshot, override?.overrides ?? null);
      // The snapshot was validated when its version was approved; an override is re-validated here.
      const issues: Issue[] = override ? [] : validateSchema(content);
      if (issues.length)
        throw new ApiError(400, 'program_invalid', "The cycle's program fails validation.", issues);
      if (override) await this.requireValid(tx, c.program_version_id, content);
      await tx
        .updateTable('crop_cycles')
        .set({ status: 'PENDING_ACTIVATION', status_reason: null })
        .where('id', '=', cycleId)
        .execute();
    });
    return this.getCycle(me, cycleId);
  }

  async withdrawRequest(me: Identity, cycleId: string) {
    await this.run(me, (tx) =>
      tx
        .updateTable('crop_cycles')
        .set({ status: 'DRAFT' })
        .where('id', '=', cycleId)
        .where('status', '=', 'PENDING_ACTIVATION')
        .execute(),
    ).then((r) => {
      if (Number(r[0]?.numUpdatedRows ?? 0) === 0)
        throw conflict('illegal_transition', 'Only a pending request can be withdrawn.');
    });
    return this.getCycle(me, cycleId);
  }

  async approveActivation(me: Identity, cycleId: string) {
    await this.run(me, async (tx) => {
      const { c } = await this.loadCycle(tx, cycleId);
      if (c.status !== 'PENDING_ACTIVATION')
        throw conflict('illegal_transition', `A ${c.status} cycle has no activation request to approve.`);
      await this.requireBoundary(tx, c.block_id);
      const twoPerson = await tx
        .selectFrom('system_settings')
        .select('value')
        .where('key', '=', 'require_two_person_activation')
        .executeTakeFirst();
      if (twoPerson?.value !== false && c.requested_by === me.userId) {
        throw new ApiError(
          403,
          'two_person_rule',
          'The person who requested activation cannot also approve it.',
        );
      }
      await tx
        .updateTable('crop_cycles')
        .set({ status: 'ACTIVE', approved_by: me.userId, status_reason: null })
        .where('id', '=', cycleId)
        .execute();
    });
    return this.getCycle(me, cycleId);
  }

  async setStatus(me: Identity, cycleId: string, to: 'SUSPENDED' | 'ACTIVE' | 'TERMINATED', reason: string) {
    await this.run(me, async (tx) => {
      const { c } = await this.loadCycle(tx, cycleId);
      const legal =
        to === 'ACTIVE'
          ? c.status === 'SUSPENDED'
          : to === 'SUSPENDED'
            ? c.status === 'ACTIVE'
            : ['ACTIVE', 'SUSPENDED'].includes(c.status);
      if (!legal) throw conflict('illegal_transition', `A ${c.status} cycle cannot move to ${to}.`);
      await tx
        .updateTable('crop_cycles')
        .set({ status: to, status_reason: reason })
        .where('id', '=', cycleId)
        .execute();
    });
    return this.getCycle(me, cycleId);
  }

  // ───────── First farm step after activation: receipt confirmation (spec §5.1 step 3) ─────────
  /** Recorded as an immutable event; the database gate refuses it unless the cycle was ACTIVE at occurred_at. */
  async confirmReceipt(me: Identity, cycleId: string, input: api.ReceiptRequest) {
    return this.run(me, async (tx) => {
      const c = await tx
        .selectFrom('crop_cycles as c')
        .innerJoin('supply_batches as s', 's.id', 'c.supply_batch_id')
        .innerJoin('farms as f', 'f.id', 'c.farm_id')
        .select(['s.quantity', 's.supply_date', 'f.timezone'])
        .where('c.id', '=', cycleId)
        .executeTakeFirst();
      if (!c) throw notFound();
      // The planting date anchors the stage calendar, so it must be plausible: not before supply, not in the
      // future (both judged on the farm's local calendar).
      const supplyDate = dateOnly(c.supply_date) ?? '';
      const today = localToday(this.clock.now(), c.timezone);
      if (input.planting_date < supplyDate)
        throw badRequest(
          'planting_before_supply',
          `The planting date cannot be before the supply date (${supplyDate}).`,
        );
      if (input.planting_date > today)
        throw badRequest(
          'planting_in_future',
          `The planting date cannot be in the future (today is ${today} on the farm).`,
        );
      const variance = {
        quantity_supplied: c.quantity,
        quantity_received: input.quantity_received,
        quantity_difference: input.quantity_received - c.quantity,
        supply_date: dateOnly(c.supply_date),
        planting_date: input.planting_date,
      };
      const existing = await tx
        .selectFrom('events')
        .select(['id', 'seq'])
        .where('cycle_id', '=', cycleId)
        .where('client_event_id', '=', input.client_event_id)
        .executeTakeFirst();
      if (existing) return { result: 'duplicate' as const, event_id: existing.id, variance };
      const ev = await tx
        .insertInto('events')
        .values({
          cycle_id: cycleId,
          farm_id: '00000000-0000-0000-0000-000000000000', // overwritten from the cycle by the database
          block_id: '00000000-0000-0000-0000-000000000000', // overwritten from the cycle by the database
          actor_id: me.userId,
          type: 'receipt_confirmation',
          occurred_at: input.occurred_at,
          payload: JSON.stringify({
            quantity_received: input.quantity_received,
            condition: input.condition ?? null,
            planting_date: input.planting_date,
            variance,
          }),
          client_event_id: input.client_event_id,
          seq: '0', // assigned by the database (hash chain)
          hash: Buffer.alloc(0), // computed by the database
        })
        .returning(['id', 'seq'])
        .executeTakeFirstOrThrow();
      return { result: 'accepted' as const, event_id: ev.id, variance };
    });
  }

  // ───────── Signed offline entitlement ─────────
  /** ACTIVE cycles this person may record against: an owner's whole farm, a manager's assigned blocks. */
  async entitlement(me: Identity) {
    const { cycles, graceDays } = await this.run(me, async (tx) => {
      const owned = me.memberships.filter((m) => m.farm_role === 'owner').map((m) => m.farm_id);
      const rows = await tx
        .selectFrom('crop_cycles as c')
        .select(['c.id as cycle_id', 'c.farm_id', 'c.block_id'])
        .where('c.status', '=', 'ACTIVE')
        .where((eb) =>
          eb.or([
            ...(owned.length ? [eb('c.farm_id', 'in', owned)] : []),
            eb(
              'c.block_id',
              'in',
              eb.selectFrom('block_assignments').select('block_id').where('user_id', '=', me.userId),
            ),
          ]),
        )
        .orderBy('c.id')
        .execute();
      // The setting, read through app.offline_grace_days() (farm users cannot read system_settings). No fallback:
      // a missing setting is an error, never a silent constant.
      const g = await sql<{ days: string | null }>`SELECT app.offline_grace_days() AS days`.execute(tx);
      const graceDays = Number(g.rows[0]?.days);
      if (!(graceDays > 0)) throw new Error('setting offline_grace_days is missing or not positive');
      return { cycles: rows, graceDays };
    });
    const { token, expiresAt } = await signEntitlement(this.config.ENTITLEMENT_PRIVATE_KEY, {
      userId: me.userId,
      cycles,
      now: this.clock.now(),
      graceDays,
    });
    return { token, expires_at: expiresAt.toISOString(), cycles };
  }
}
