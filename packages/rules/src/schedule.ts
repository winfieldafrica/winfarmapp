/**
 * Stage calendar and Expected Steps for a newly activated cycle (spec §5.1 step 2, §6.1).
 * Pure: no clock (the activation time is passed in), no I/O, no randomness. Same input, same output.
 * Every number comes from the program content or from settings; nothing agronomic lives here.
 *
 * Calendar (UTC days; farm-local time zones are a later refinement, see docs/assumptions.md):
 *  - stage 1 starts on the cycle's clock start date; each next stage starts `duration_days.target` days later;
 *  - a stage runs from its start for max(target, 1) days.
 * Steps (each with earliest <= due <= latest, as the database requires):
 *  - RECEIPT: confirm receipt, from activation until `receiptDueHours` after max(activation, clock start);
 *  - feeding: window_days [a, b] of its stage, due at the end of day b;
 *  - health check: the whole of day at_day;
 *  - scouting and irrigation checks: one round every `every_days` / `frequency_days` through the stage;
 *  - stage transition into stage i+1: expected at its planned start; allowed between stage i's min and max duration.
 */
export const SCHEDULE_FORMULA = 'schedule-v1';

const DAY = 86_400_000;
const MAX_STEPS = 5000;

export interface ScheduleStage {
  key: string;
  name: string;
  order: number;
  duration_days: { min: number; target: number; max: number };
  entry_marker: { description: string; photo_required: boolean };
  irrigation: { method: string; frequency_days: number; guidance: string };
  feeding_steps: {
    id: string;
    product_id: string | null;
    spec: string;
    rate: number;
    rate_unit: string;
    rate_tolerance_pct: number;
    window_days: [number, number] | number[];
    critical: boolean;
  }[];
  scouting: { every_days: number; sample_plan: string; threat_keys: string[]; photo_if_severity_gte: number };
  health_checks: { id: string; at_day: number; criteria: string; critical: boolean }[];
}

export interface ScheduleInput {
  stages: ScheduleStage[];
  /** YYYY-MM-DD: the cycle's clock start (supply date by default, spec §5.2). */
  clockStart: string;
  /** ISO timestamp of activation. */
  activatedAt: string;
  receiptDueHours: number;
  graceHours: number;
}

export interface PlannedStage {
  stage_key: string;
  name: string;
  ord: number;
  planned_start: string;
  planned_end: string;
}

export type StepKind =
  'feeding' | 'irrigation_check' | 'scouting' | 'health_check' | 'cultural' | 'stage_transition';

export interface PlannedStep {
  step_key: string;
  stage_key: string | null;
  kind: StepKind;
  title: string;
  earliest_at: string;
  due_at: string;
  latest_at: string;
  grace_hours: number;
  critical: boolean;
  prescription: Record<string, unknown> | null;
  evidence_required: Record<string, unknown> | null;
}

export interface Schedule {
  formula: string;
  stages: PlannedStage[];
  steps: PlannedStep[];
  projected_end: string;
}

function dayStart(isoDate: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) throw new Error(`clockStart must be YYYY-MM-DD, got "${isoDate}"`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}
const iso = (ms: number) => new Date(ms).toISOString();
const date = (ms: number) => iso(ms).slice(0, 10);
const endOfDay = (ms: number) => ms + DAY - 1000; // last second of that UTC day

export function buildSchedule(input: ScheduleInput): Schedule {
  const activated = Date.parse(input.activatedAt);
  if (Number.isNaN(activated))
    throw new Error(`activatedAt must be an ISO timestamp, got "${input.activatedAt}"`);
  if (!(input.receiptDueHours >= 0) || !(input.graceHours >= 0))
    throw new Error('receiptDueHours and graceHours must be >= 0');
  const ordered = [...input.stages].sort((a, b) => a.order - b.order);
  if (ordered.length === 0) throw new Error('a program needs at least one stage');

  const stages: PlannedStage[] = [];
  const steps: PlannedStep[] = [];
  const push = (s: PlannedStep) => {
    if (steps.length >= MAX_STEPS)
      throw new Error(`more than ${MAX_STEPS} expected steps: check the program's frequencies`);
    steps.push(s);
  };
  const base = { grace_hours: input.graceHours };
  const clock = dayStart(input.clockStart);

  const receiptFrom = Math.max(activated, clock);
  push({
    ...base,
    step_key: 'RECEIPT',
    stage_key: null,
    kind: 'cultural',
    title: 'Confirm receipt of the supplied plants (quantity, condition, planting date)',
    earliest_at: iso(activated),
    due_at: iso(receiptFrom + input.receiptDueHours * 3_600_000),
    latest_at: iso(receiptFrom + input.receiptDueHours * 3_600_000),
    critical: false,
    prescription: null,
    evidence_required: { quantity_received: true, planting_date: true },
  });

  let start = clock;
  ordered.forEach((st, i) => {
    const length = Math.max(st.duration_days.target, 1);
    const stageEnd = start + length * DAY; // exclusive
    stages.push({
      stage_key: st.key,
      name: st.name,
      ord: i + 1,
      planned_start: date(start),
      planned_end: date(stageEnd - DAY),
    });

    const prev = i > 0 ? ordered[i - 1] : undefined;
    if (prev) {
      const prevStart = start - Math.max(prev.duration_days.target, 0) * DAY;
      push({
        ...base,
        step_key: `${st.key}:stage_transition`,
        stage_key: st.key,
        kind: 'stage_transition',
        title: `Confirm entry to stage: ${st.name}`,
        earliest_at: iso(prevStart + prev.duration_days.min * DAY),
        due_at: iso(start),
        latest_at: iso(endOfDay(prevStart + prev.duration_days.max * DAY)),
        critical: false,
        prescription: null,
        evidence_required: {
          entry_marker: st.entry_marker.description,
          photo_required: st.entry_marker.photo_required,
        },
      });
    }

    for (const f of st.feeding_steps) {
      const [a = 0, b = 0] = f.window_days;
      push({
        ...base,
        step_key: `${st.key}:feeding:${f.id}`,
        stage_key: st.key,
        kind: 'feeding',
        title: `Feeding ${f.id}: ${f.spec}`,
        earliest_at: iso(start + a * DAY),
        due_at: iso(endOfDay(start + b * DAY)),
        latest_at: iso(endOfDay(start + b * DAY)),
        critical: f.critical,
        prescription: {
          product_id: f.product_id,
          spec: f.spec,
          rate: f.rate,
          rate_unit: f.rate_unit,
          rate_tolerance_pct: f.rate_tolerance_pct,
        },
        evidence_required: null,
      });
    }

    for (const h of st.health_checks) {
      push({
        ...base,
        step_key: `${st.key}:health_check:${h.id}`,
        stage_key: st.key,
        kind: 'health_check',
        title: `Health check ${h.id}: ${h.criteria}`,
        earliest_at: iso(start + h.at_day * DAY),
        due_at: iso(endOfDay(start + h.at_day * DAY)),
        latest_at: iso(endOfDay(start + h.at_day * DAY)),
        critical: h.critical,
        prescription: { criteria: h.criteria },
        evidence_required: null,
      });
    }

    const rounds = (
      kind: 'scouting' | 'irrigation_check',
      every: number,
      extra: Pick<PlannedStep, 'title' | 'prescription' | 'evidence_required'>,
    ) => {
      const period = every * DAY;
      for (let k = 0, t = start; t < stageEnd; k += 1, t = start + k * period) {
        const end = Math.min(t + period, stageEnd) - 1000;
        push({
          ...base,
          ...extra,
          step_key: `${st.key}:${kind}:${k + 1}`,
          stage_key: st.key,
          kind,
          earliest_at: iso(t),
          due_at: iso(end),
          latest_at: iso(end),
          critical: false,
        });
      }
    };
    rounds('scouting', st.scouting.every_days, {
      title: `Scouting round (${st.name})`,
      prescription: { sample_plan: st.scouting.sample_plan, threat_keys: st.scouting.threat_keys },
      evidence_required: { photo_if_severity_gte: st.scouting.photo_if_severity_gte },
    });
    rounds('irrigation_check', st.irrigation.frequency_days, {
      title: `Irrigation check (${st.name})`,
      prescription: { method: st.irrigation.method, guidance: st.irrigation.guidance },
      evidence_required: null,
    });

    start += st.duration_days.target * DAY;
  });

  steps.sort((x, y) =>
    x.earliest_at === y.earliest_at
      ? x.step_key.localeCompare(y.step_key)
      : x.earliest_at.localeCompare(y.earliest_at),
  );
  const last = stages[stages.length - 1];
  if (!last) throw new Error('a program needs at least one stage');
  return { formula: SCHEDULE_FORMULA, stages, steps, projected_end: last.planned_end };
}
