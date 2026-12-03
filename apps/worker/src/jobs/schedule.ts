/**
 * Expected-step generation on activation (spec §5.1 step 2). Runs as app_engine, the only role allowed to write
 * cycle_stages and expected_steps. Finds ACTIVE cycles that have no calendar yet and builds it from the cycle's
 * effective program (frozen snapshot + latest supply-batch override) with the pure generator in @winfield/rules.
 * Deterministic: the activation time is the cycle's approved_at, not "now". Idempotent: a per-cycle lock and a
 * re-check inside the transaction mean a cycle is never scheduled twice, even with several workers.
 */
import { buildSchedule, type ScheduleStage } from '@winfield/rules';
import type { DB } from '@winfield/shared/db';
import { effectiveProgram } from '@winfield/shared/program';
import { type Kysely, sql } from 'kysely';

export interface ScheduledCycle {
  cycle_id: string;
  stages: number;
  steps: number;
}

const setting = async (db: Kysely<DB>, key: string, fallback: number) => {
  const r = await db.selectFrom('system_settings').select('value').where('key', '=', key).executeTakeFirst();
  const n = Number(r?.value);
  return Number.isFinite(n) ? n : fallback;
};

export async function generatePendingSchedules(
  db: Kysely<DB>,
  log: (m: string) => void = () => {},
): Promise<ScheduledCycle[]> {
  const pending = await db
    .selectFrom('crop_cycles as c')
    .select('c.id')
    .where('c.status', '=', 'ACTIVE')
    .where(({ not, exists, selectFrom }) =>
      not(exists(selectFrom('cycle_stages as s').select('s.id').whereRef('s.cycle_id', '=', 'c.id'))),
    )
    .execute();
  const done: ScheduledCycle[] = [];
  for (const { id } of pending) {
    try {
      const r = await scheduleCycle(db, id);
      if (r) {
        done.push(r);
        log(`scheduled cycle ${id}: ${r.stages} stages, ${r.steps} expected steps`);
      }
    } catch (e) {
      // Leave it unscheduled and visible; never write a partial calendar (the transaction rolls back).
      log(`could not schedule cycle ${id}: ${(e as Error).message}`);
    }
  }
  return done;
}

async function scheduleCycle(db: Kysely<DB>, cycleId: string): Promise<ScheduledCycle | null> {
  return db.transaction().execute(async (tx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${cycleId}, 1))`.execute(tx);
    const already = await tx
      .selectFrom('cycle_stages')
      .select('id')
      .where('cycle_id', '=', cycleId)
      .limit(1)
      .executeTakeFirst();
    if (already) return null;
    const c = await tx
      .selectFrom('crop_cycles')
      .select(['program_snapshot', 'clock_start_date', 'approved_at', 'status'])
      .where('id', '=', cycleId)
      .executeTakeFirstOrThrow();
    if (c.status !== 'ACTIVE' || !c.approved_at || !c.clock_start_date) return null;
    const override = await tx
      .selectFrom('cycle_overrides')
      .select('overrides')
      .where('cycle_id', '=', cycleId)
      .orderBy('version_no', 'desc')
      .limit(1)
      .executeTakeFirst();
    const program = effectiveProgram(
      c.program_snapshot as unknown as { stages: ScheduleStage[] },
      override?.overrides ?? null,
    );

    const schedule = buildSchedule({
      stages: program.stages,
      clockStart: toDate(c.clock_start_date),
      activatedAt: c.approved_at.toISOString(),
      receiptDueHours: await setting(tx, 'receipt_due_hours', 48),
      graceHours: await setting(tx, 'step_grace_hours', 0),
    });

    const stageIds = new Map<string, string>();
    for (const s of schedule.stages) {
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
    for (let i = 0; i < schedule.steps.length; i += 500) {
      await tx
        .insertInto('expected_steps')
        .values(
          schedule.steps.slice(i, i + 500).map((s) => ({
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
    await tx
      .updateTable('crop_cycles')
      .set({ projected_end_date: schedule.projected_end })
      .where('id', '=', cycleId)
      .execute();
    return { cycle_id: cycleId, stages: schedule.stages.length, steps: schedule.steps.length };
  });
}

/** pg returns DATE columns as local-midnight Date objects; format the calendar date without shifting it. */
function toDate(d: Date | string): string {
  if (typeof d === 'string') return d.slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
