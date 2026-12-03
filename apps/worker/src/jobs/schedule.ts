/**
 * Expected-step generation (spec §5.1 step 2; owner decisions of 2026-12-03). Runs as app_engine, the only role
 * allowed to write cycle_stages, expected_steps and expected_step_flags. Three passes, each idempotent:
 *
 *  1. Activation: for an ACTIVE cycle not yet scheduled, record the clock anchor (setting cycle_clock_anchor, fixed
 *     on the cycle from then on) and create the pre-planting steps: confirm receipt, and plant within the program's
 *     planting_window_days of supply. With the supply-date anchor the stage calendar is created at once.
 *  2. Planting date: project the confirmed planting date from the first receipt confirmation event.
 *  3. Calendar: for a planting-date-anchored cycle whose planting date is confirmed, create the stage calendar.
 *
 * Times are computed in the farm's IANA time zone and stored in UTC. A step already past its deadline when it is
 * generated is written to expected_step_flags for review and never becomes an expected step, so it cannot count as
 * missed. A per-cycle advisory lock plus a re-check inside each transaction means nothing is generated twice.
 */
import { buildActivationSteps, buildCalendar, type Plan, type ScheduleStage } from '@winfield/rules';
import type { DB } from '@winfield/shared/db';
import { effectiveProgram } from '@winfield/shared/program';
import { type Kysely, sql, type Transaction } from 'kysely';

export interface ScheduledCycle {
  cycle_id: string;
  phase: 'activation' | 'calendar';
  anchor: 'planting_date' | 'supply_date';
  stages: number;
  steps: number;
  flagged: number;
}

type Tx = Transaction<DB>;
type Log = (m: string) => void;

async function setting(tx: Tx, key: string): Promise<unknown> {
  const r = await tx.selectFrom('system_settings').select('value').where('key', '=', key).executeTakeFirst();
  if (r === undefined) throw new Error(`system setting "${key}" is missing`);
  return r.value;
}
async function numberSetting(tx: Tx, key: string): Promise<number> {
  const n = Number(await setting(tx, key));
  if (!Number.isFinite(n) || n < 0) throw new Error(`system setting "${key}" must be a number >= 0`);
  return n;
}
async function anchorSetting(tx: Tx): Promise<'planting_date' | 'supply_date'> {
  const v = await setting(tx, 'cycle_clock_anchor');
  if (v !== 'planting_date' && v !== 'supply_date')
    throw new Error('system setting "cycle_clock_anchor" must be "planting_date" or "supply_date"');
  return v;
}

/** pg returns DATE columns as local-midnight Date objects; format the calendar date without shifting it. */
export function toDate(d: Date | string): string {
  if (typeof d === 'string') return d.slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function eachCycle(
  db: Kysely<DB>,
  ids: string[],
  log: Log,
  what: string,
  fn: (tx: Tx, id: string) => Promise<ScheduledCycle | null>,
): Promise<ScheduledCycle[]> {
  const done: ScheduledCycle[] = [];
  for (const id of ids) {
    try {
      const r = await db.transaction().execute(async (tx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 1))`.execute(tx);
        return fn(tx, id);
      });
      if (r) {
        done.push(r);
        log(
          `${what} for cycle ${id} (${r.anchor} anchor): ${r.stages} stages, ${r.steps} expected steps, ${r.flagged} flagged for review`,
        );
      }
    } catch (e) {
      // Leave it visible and retry next tick; the transaction rolls back, so nothing is half-written.
      log(`could not generate ${what} for cycle ${id}: ${(e as Error).message}`);
    }
  }
  return done;
}

async function loadCycle(tx: Tx, cycleId: string) {
  const c = await tx
    .selectFrom('crop_cycles as c')
    .innerJoin('farms as f', 'f.id', 'c.farm_id')
    .select([
      'c.status',
      'c.program_snapshot',
      'c.clock_start_date',
      'c.approved_at',
      'c.clock_anchor',
      'c.planting_date_confirmed',
      'f.timezone',
    ])
    .where('c.id', '=', cycleId)
    .executeTakeFirstOrThrow();
  const override = await tx
    .selectFrom('cycle_overrides')
    .select('overrides')
    .where('cycle_id', '=', cycleId)
    .orderBy('version_no', 'desc')
    .limit(1)
    .executeTakeFirst();
  const program = effectiveProgram(
    c.program_snapshot as unknown as { stages: ScheduleStage[]; planting_window_days?: number },
    override?.overrides ?? null,
  ) as { stages: ScheduleStage[]; planting_window_days?: number };
  return { c, program };
}

async function write(tx: Tx, cycleId: string, plan: Plan, generatedAt: string) {
  const stageIds = new Map<string, string>();
  for (const s of plan.stages) {
    const row = await tx
      .insertInto('cycle_stages')
      .values({
        cycle_id: cycleId,
        stage_key: s.stage_key,
        name: s.name,
        ord: s.ord,
        planned_start: s.planned_start,
        planned_end: s.planned_end,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    stageIds.set(s.stage_key, row.id);
  }
  for (let i = 0; i < plan.steps.length; i += 500) {
    await tx
      .insertInto('expected_steps')
      .values(
        plan.steps.slice(i, i + 500).map((s) => ({
          cycle_id: cycleId,
          cycle_stage_id: s.stage_key ? (stageIds.get(s.stage_key) ?? null) : null,
          step_key: s.step_key,
          kind: s.kind,
          title: s.title,
          earliest_at: s.earliest_at,
          due_at: s.due_at,
          latest_at: s.latest_at,
          grace_hours: s.grace_hours,
          critical: s.critical,
          prescription: s.prescription === null ? null : JSON.stringify(s.prescription),
          evidence_required: s.evidence_required === null ? null : JSON.stringify(s.evidence_required),
        })),
      )
      .execute();
  }
  for (let i = 0; i < plan.flagged.length; i += 500) {
    await tx
      .insertInto('expected_step_flags')
      .values(
        plan.flagged.slice(i, i + 500).map((s) => ({
          cycle_id: cycleId,
          step_key: s.step_key,
          kind: s.kind,
          title: s.title,
          earliest_at: s.earliest_at,
          due_at: s.due_at,
          latest_at: s.latest_at,
          reason: s.reason,
          generated_at: generatedAt,
        })),
      )
      .execute();
  }
  if (plan.projected_end)
    await tx
      .updateTable('crop_cycles')
      .set({ projected_end_date: plan.projected_end })
      .where('id', '=', cycleId)
      .execute();
}

const merge = (a: Plan, b: Plan): Plan => ({
  formula: a.formula,
  stages: [...a.stages, ...b.stages],
  steps: [...a.steps, ...b.steps],
  flagged: [...a.flagged, ...b.flagged],
  projected_end: b.projected_end ?? a.projected_end,
});

// ───────── Pass 1: at activation ─────────
async function activate(tx: Tx, cycleId: string, now: Date): Promise<ScheduledCycle | null> {
  const { c, program } = await loadCycle(tx, cycleId);
  if (c.status !== 'ACTIVE' || c.clock_anchor !== null || !c.approved_at || !c.clock_start_date) return null;
  const existing = await tx
    .selectFrom('expected_steps')
    .select('id')
    .where('cycle_id', '=', cycleId)
    .limit(1)
    .executeTakeFirst();
  if (existing) return null; // scheduled before the anchor existed (pre-010): leave it as it is
  if (typeof program.planting_window_days !== 'number')
    throw new Error(
      'the program has no planting_window_days (schema v1): attach a schema v2 program version',
    );

  const anchor = await anchorSetting(tx);
  const generatedAt = now.toISOString();
  const ctx = { timeZone: c.timezone, generatedAt, graceHours: await numberSetting(tx, 'step_grace_hours') };
  const supplyDate = toDate(c.clock_start_date);
  let plan = buildActivationSteps({
    supplyDate,
    activatedAt: c.approved_at.toISOString(),
    plantingWindowDays: program.planting_window_days,
    receiptDueHours: await numberSetting(tx, 'receipt_due_hours'),
    ctx,
  });
  if (anchor === 'supply_date')
    plan = merge(plan, buildCalendar({ stages: program.stages, anchorDate: supplyDate, ctx }));

  await tx.updateTable('crop_cycles').set({ clock_anchor: anchor }).where('id', '=', cycleId).execute();
  await write(tx, cycleId, plan, generatedAt);
  return {
    cycle_id: cycleId,
    phase: 'activation',
    anchor,
    stages: plan.stages.length,
    steps: plan.steps.length,
    flagged: plan.flagged.length,
  };
}

// ───────── Pass 2: the confirmed planting date, from the first receipt confirmation ─────────
async function projectPlantingDates(db: Kysely<DB>, log: Log): Promise<number> {
  const rows = await db
    .selectFrom('crop_cycles as c')
    .select('c.id')
    .where('c.status', '=', 'ACTIVE')
    .where('c.planting_date_confirmed', 'is', null)
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom('events as e')
          .select('e.id')
          .whereRef('e.cycle_id', '=', 'c.id')
          .where('e.type', '=', 'receipt_confirmation'),
      ),
    )
    .execute();
  let n = 0;
  for (const { id } of rows) {
    try {
      await db.transaction().execute(async (tx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 1))`.execute(tx);
        const ev = await tx
          .selectFrom('events')
          .select(sql<string | null>`payload->>'planting_date'`.as('planting_date'))
          .where('cycle_id', '=', id)
          .where('type', '=', 'receipt_confirmation')
          .orderBy('seq', 'asc')
          .limit(1)
          .executeTakeFirst();
        if (!ev?.planting_date || !/^\d{4}-\d{2}-\d{2}$/.test(ev.planting_date)) return;
        const r = await tx
          .updateTable('crop_cycles')
          .set({ planting_date_confirmed: ev.planting_date })
          .where('id', '=', id)
          .where('planting_date_confirmed', 'is', null)
          .executeTakeFirst();
        if (Number(r.numUpdatedRows) > 0) {
          n += 1;
          log(`cycle ${id}: planting date confirmed as ${ev.planting_date}`);
        }
      });
    } catch (e) {
      log(`could not record the planting date for cycle ${id}: ${(e as Error).message}`);
    }
  }
  return n;
}

// ───────── Pass 3: the stage calendar from the confirmed planting date ─────────
async function calendar(tx: Tx, cycleId: string, now: Date): Promise<ScheduledCycle | null> {
  const { c, program } = await loadCycle(tx, cycleId);
  if (c.status !== 'ACTIVE' || c.clock_anchor !== 'planting_date' || !c.planting_date_confirmed) return null;
  const already = await tx
    .selectFrom('cycle_stages')
    .select('id')
    .where('cycle_id', '=', cycleId)
    .limit(1)
    .executeTakeFirst();
  if (already) return null;
  const generatedAt = now.toISOString();
  const plan = buildCalendar({
    stages: program.stages,
    anchorDate: toDate(c.planting_date_confirmed),
    ctx: { timeZone: c.timezone, generatedAt, graceHours: await numberSetting(tx, 'step_grace_hours') },
  });
  await write(tx, cycleId, plan, generatedAt);
  return {
    cycle_id: cycleId,
    phase: 'calendar',
    anchor: 'planting_date',
    stages: plan.stages.length,
    steps: plan.steps.length,
    flagged: plan.flagged.length,
  };
}

export async function generatePendingSchedules(
  db: Kysely<DB>,
  log: Log = () => {},
  now: () => Date = () => new Date(),
): Promise<ScheduledCycle[]> {
  const toActivate = await db
    .selectFrom('crop_cycles as c')
    .select('c.id')
    .where('c.status', '=', 'ACTIVE')
    .where('c.clock_anchor', 'is', null)
    .where(({ not, exists, selectFrom }) =>
      not(exists(selectFrom('expected_steps as s').select('s.id').whereRef('s.cycle_id', '=', 'c.id'))),
    )
    .execute();
  const done = await eachCycle(
    db,
    toActivate.map((r) => r.id),
    log,
    'activation steps',
    (tx, id) => activate(tx, id, now()),
  );

  await projectPlantingDates(db, log);

  const toCalendar = await db
    .selectFrom('crop_cycles as c')
    .select('c.id')
    .where('c.status', '=', 'ACTIVE')
    .where('c.clock_anchor', '=', 'planting_date')
    .where('c.planting_date_confirmed', 'is not', null)
    .where(({ not, exists, selectFrom }) =>
      not(exists(selectFrom('cycle_stages as s').select('s.id').whereRef('s.cycle_id', '=', 'c.id'))),
    )
    .execute();
  done.push(
    ...(await eachCycle(
      db,
      toCalendar.map((r) => r.id),
      log,
      'stage calendar',
      (tx, id) => calendar(tx, id, now()),
    )),
  );
  return done;
}
