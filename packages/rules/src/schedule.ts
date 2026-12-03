/**
 * Expected Steps for a cycle (spec §5.1 step 2, §6.1), `schedule-v2` (owner decisions of 2026-12-03).
 * Pure: no clock (activation and generation times are passed in), no I/O, no randomness. Same input, same output.
 * Every number comes from the program content or from settings; nothing agronomic lives here.
 *
 * Two phases:
 *  1. At activation (`buildActivationSteps`): confirm receipt, and plant within the program's
 *     `planting_window_days` of supply. Nothing else is expected before planting.
 *  2. From the clock anchor (`buildCalendar`): the stage calendar and every stage step. The anchor is the
 *     confirmed planting date by default (setting `cycle_clock_anchor`), or the supply date.
 *
 * Days are the farm's local calendar days in its IANA time zone; every instant is returned in UTC.
 *  - stages run end to end from the anchor date, each lasting its target duration (at least one day);
 *  - feeding: window_days [a, b] of its stage, due at the end of local day b;
 *  - health check: the whole of local day at_day;
 *  - scouting, irrigation checks and readings: one round per period through the stage (whole local days when the
 *    period is a whole number of days, elapsed time otherwise);
 *  - stage transition into stage i+1: expected at its planned start, allowed between stage i's min and max duration.
 * A step whose deadline (latest + grace) has already passed when it is generated is never created as an expected
 * step: it is returned in `flagged` for review, so it can never count as missed.
 */
export const SCHEDULE_FORMULA = 'schedule-v2';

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
  readings?: { metric: string; every_days: number }[];
  targets?: { metric: string; min: number; max: number }[];
}

export interface ScheduleContext {
  /** IANA time zone of the farm, e.g. "Africa/Nairobi". */
  timeZone: string;
  /** ISO timestamp at which the schedule is being generated ("now", passed in). */
  generatedAt: string;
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
  'feeding' | 'irrigation_check' | 'scouting' | 'health_check' | 'cultural' | 'stage_transition' | 'reading';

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

export interface FlaggedStep extends PlannedStep {
  reason: string;
}

export interface Plan {
  formula: string;
  stages: PlannedStage[];
  steps: PlannedStep[];
  flagged: FlaggedStep[];
  projected_end: string | null;
}

// ───────── Calendar arithmetic in a time zone (Intl only; deterministic for a given time-zone database) ─────────
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      throw new Error(`unknown time zone "${timeZone}"`);
    }
    formatters.set(timeZone, f);
  }
  return f;
}

/** Offset of local time from UTC at an instant, in ms (e.g. +3h for Africa/Nairobi). */
function offsetAt(ms: number, timeZone: string): number {
  const parts = Object.fromEntries(
    formatter(timeZone)
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  );
  const local = Date.UTC(
    Number(parts['year']),
    Number(parts['month']) - 1,
    Number(parts['day']),
    Number(parts['hour']),
    Number(parts['minute']),
    Number(parts['second']),
  );
  return local - Math.floor(ms / 1000) * 1000;
}

function parseDate(d: string): [number, number, number] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  if (!m) throw new Error(`dates must be YYYY-MM-DD, got "${d}"`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function addDays(d: string, n: number): string {
  const [y, m, day] = parseDate(d);
  return new Date(Date.UTC(y, m - 1, day + n)).toISOString().slice(0, 10);
}

/** The UTC instant of local midnight at the start of `date` in `timeZone` (handles daylight-saving changes). */
export function localMidnight(date: string, timeZone: string): number {
  const [y, m, d] = parseDate(date);
  const guess = Date.UTC(y, m - 1, d);
  let t = guess - offsetAt(guess, timeZone);
  const second = offsetAt(t, timeZone);
  if (guess - second !== t) t = guess - second;
  return t;
}

/** Last second of local `date`. */
const endOfLocalDay = (date: string, tz: string) => localMidnight(addDays(date, 1), tz) - 1000;
const iso = (ms: number) => new Date(ms).toISOString();

function checkContext(ctx: ScheduleContext) {
  formatter(ctx.timeZone);
  if (Number.isNaN(Date.parse(ctx.generatedAt)))
    throw new Error(`generatedAt must be an ISO timestamp, got "${ctx.generatedAt}"`);
  if (!(ctx.graceHours >= 0)) throw new Error('graceHours must be >= 0');
}

/** Splits steps into those still achievable and those already past their deadline at generation. */
function partition(
  steps: PlannedStep[],
  ctx: ScheduleContext,
): { steps: PlannedStep[]; flagged: FlaggedStep[] } {
  const now = Date.parse(ctx.generatedAt);
  const live: PlannedStep[] = [];
  const flagged: FlaggedStep[] = [];
  for (const s of steps) {
    if (Date.parse(s.latest_at) + s.grace_hours * 3_600_000 < now) {
      flagged.push({
        ...s,
        reason: 'already overdue when the schedule was generated: flagged for review, not counted as missed',
      });
    } else {
      live.push(s);
    }
  }
  const byTime = (a: PlannedStep, b: PlannedStep) =>
    a.earliest_at === b.earliest_at
      ? a.step_key.localeCompare(b.step_key)
      : a.earliest_at.localeCompare(b.earliest_at);
  return { steps: live.sort(byTime), flagged: flagged.sort(byTime) };
}

// ───────── Phase 1: at activation ─────────
export function buildActivationSteps(input: {
  supplyDate: string;
  activatedAt: string;
  plantingWindowDays: number;
  receiptDueHours: number;
  ctx: ScheduleContext;
}): Plan {
  const { ctx } = input;
  checkContext(ctx);
  const activated = Date.parse(input.activatedAt);
  if (Number.isNaN(activated))
    throw new Error(`activatedAt must be an ISO timestamp, got "${input.activatedAt}"`);
  if (!(input.receiptDueHours >= 0) || !(input.plantingWindowDays >= 0))
    throw new Error('receiptDueHours and plantingWindowDays must be >= 0');
  const supplyStart = localMidnight(input.supplyDate, ctx.timeZone);
  const receiptDue = Math.max(activated, supplyStart) + input.receiptDueHours * 3_600_000;
  const steps: PlannedStep[] = [
    {
      step_key: 'RECEIPT',
      stage_key: null,
      kind: 'cultural',
      title: 'Confirm receipt of the supplied plants (quantity, condition, planting date)',
      earliest_at: iso(activated),
      due_at: iso(receiptDue),
      latest_at: iso(receiptDue),
      grace_hours: ctx.graceHours,
      critical: false,
      prescription: null,
      evidence_required: { quantity_received: true, planting_date: true },
    },
    {
      step_key: 'PLANTING',
      stage_key: null,
      kind: 'cultural',
      title: `Plant within ${input.plantingWindowDays} days of supply`,
      earliest_at: iso(supplyStart),
      due_at: iso(endOfLocalDay(addDays(input.supplyDate, input.plantingWindowDays), ctx.timeZone)),
      latest_at: iso(endOfLocalDay(addDays(input.supplyDate, input.plantingWindowDays), ctx.timeZone)),
      grace_hours: ctx.graceHours,
      critical: false,
      prescription: { within_days: input.plantingWindowDays, supply_date: input.supplyDate },
      evidence_required: { planting_date: true },
    },
  ];
  return { formula: SCHEDULE_FORMULA, stages: [], ...partition(steps, ctx), projected_end: null };
}

// ───────── Phase 2: the stage calendar from the clock anchor ─────────
export function buildCalendar(input: {
  stages: ScheduleStage[];
  anchorDate: string;
  ctx: ScheduleContext;
}): Plan {
  const { ctx } = input;
  checkContext(ctx);
  const tz = ctx.timeZone;
  const ordered = [...input.stages].sort((a, b) => a.order - b.order);
  if (ordered.length === 0) throw new Error('a program needs at least one stage');
  parseDate(input.anchorDate);

  const stages: PlannedStage[] = [];
  const steps: PlannedStep[] = [];
  const push = (s: Omit<PlannedStep, 'grace_hours'>) => {
    if (steps.length >= MAX_STEPS)
      throw new Error(`more than ${MAX_STEPS} expected steps: check the program's frequencies`);
    steps.push({ ...s, grace_hours: ctx.graceHours });
  };

  let startDate = input.anchorDate;
  let prev: { stage: ScheduleStage; startDate: string } | undefined;
  ordered.forEach((st, i) => {
    const length = Math.max(st.duration_days.target, 1);
    const start = localMidnight(startDate, tz);
    const stageEnd = localMidnight(addDays(startDate, length), tz); // exclusive
    stages.push({
      stage_key: st.key,
      name: st.name,
      ord: i + 1,
      planned_start: startDate,
      planned_end: addDays(startDate, length - 1),
    });

    if (prev) {
      push({
        step_key: `${st.key}:stage_transition`,
        stage_key: st.key,
        kind: 'stage_transition',
        title: `Confirm entry to stage: ${st.name}`,
        earliest_at: iso(localMidnight(addDays(prev.startDate, prev.stage.duration_days.min), tz)),
        due_at: iso(start),
        latest_at: iso(endOfLocalDay(addDays(prev.startDate, prev.stage.duration_days.max), tz)),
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
        step_key: `${st.key}:feeding:${f.id}`,
        stage_key: st.key,
        kind: 'feeding',
        title: `Feeding ${f.id}: ${f.spec}`,
        earliest_at: iso(localMidnight(addDays(startDate, a), tz)),
        due_at: iso(endOfLocalDay(addDays(startDate, b), tz)),
        latest_at: iso(endOfLocalDay(addDays(startDate, b), tz)),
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
        step_key: `${st.key}:health_check:${h.id}`,
        stage_key: st.key,
        kind: 'health_check',
        title: `Health check ${h.id}: ${h.criteria}`,
        earliest_at: iso(localMidnight(addDays(startDate, h.at_day), tz)),
        due_at: iso(endOfLocalDay(addDays(startDate, h.at_day), tz)),
        latest_at: iso(endOfLocalDay(addDays(startDate, h.at_day), tz)),
        critical: h.critical,
        prescription: { criteria: h.criteria },
        evidence_required: null,
      });
    }

    const rounds = (
      keyPart: string,
      kind: StepKind,
      every: number,
      extra: Pick<PlannedStep, 'title' | 'prescription' | 'evidence_required'>,
    ) => {
      for (let k = 0; ; k += 1) {
        let from: number;
        let to: number;
        if (Number.isInteger(every)) {
          if (k * every >= length) break;
          from = localMidnight(addDays(startDate, k * every), tz);
          to = Math.min(localMidnight(addDays(startDate, (k + 1) * every), tz), stageEnd) - 1000;
        } else {
          from = start + k * every * DAY;
          if (from >= stageEnd) break;
          to = Math.min(from + every * DAY, stageEnd) - 1000;
        }
        push({
          ...extra,
          step_key: `${st.key}:${keyPart}:${k + 1}`,
          stage_key: st.key,
          kind,
          earliest_at: iso(from),
          due_at: iso(to),
          latest_at: iso(to),
          critical: false,
        });
      }
    };
    rounds('scouting', 'scouting', st.scouting.every_days, {
      title: `Scouting round (${st.name})`,
      prescription: { sample_plan: st.scouting.sample_plan, threat_keys: st.scouting.threat_keys },
      evidence_required: { photo_if_severity_gte: st.scouting.photo_if_severity_gte },
    });
    rounds('irrigation_check', 'irrigation_check', st.irrigation.frequency_days, {
      title: `Irrigation check (${st.name})`,
      prescription: { method: st.irrigation.method, guidance: st.irrigation.guidance },
      evidence_required: null,
    });
    for (const r of st.readings ?? []) {
      const band = (st.targets ?? []).find((t) => t.metric === r.metric);
      rounds(`reading:${r.metric}`, 'reading', r.every_days, {
        title: `Reading: ${r.metric} (${st.name})`,
        prescription: { metric: r.metric, ...(band ? { target_min: band.min, target_max: band.max } : {}) },
        evidence_required: { metric: r.metric },
      });
    }

    prev = { stage: st, startDate };
    startDate = addDays(startDate, st.duration_days.target);
  });

  const last = stages[stages.length - 1];
  if (!last) throw new Error('a program needs at least one stage');
  return { formula: SCHEDULE_FORMULA, stages, ...partition(steps, ctx), projected_end: last.planned_end };
}
