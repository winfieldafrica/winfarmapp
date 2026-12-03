// Table and property tests for schedule-v2. Input is TEST-only placeholder content, not agronomy.
import { describe, expect, it } from 'vitest';
import { testProgram } from '../../shared/src/program/test-fixture.js';
import {
  addDays,
  buildActivationSteps,
  buildCalendar,
  localMidnight,
  type ScheduleContext,
  type ScheduleStage,
} from './schedule.js';

const UTC: ScheduleContext = { timeZone: 'UTC', generatedAt: '2026-01-01T00:00:00.000Z', graceHours: 0 };
const stages = (): ScheduleStage[] => testProgram().stages; // 2 TEST stages: min 1 / target 2 / max 3, every_days 1, ec reading daily
const cal = (over: Partial<{ anchorDate: string; ctx: ScheduleContext; stages: ScheduleStage[] }> = {}) =>
  buildCalendar({ stages: stages(), anchorDate: '2026-01-10', ctx: UTC, ...over });

describe('time zone arithmetic', () => {
  it('local midnight in a zone without daylight saving (Africa/Nairobi, UTC+3)', () => {
    expect(new Date(localMidnight('2026-01-10', 'Africa/Nairobi')).toISOString()).toBe(
      '2026-01-09T21:00:00.000Z',
    );
  });

  it('across a daylight-saving change (Europe/Berlin, spring forward on 2026-03-29)', () => {
    expect(new Date(localMidnight('2026-03-29', 'Europe/Berlin')).toISOString()).toBe(
      '2026-03-28T23:00:00.000Z',
    ); // UTC+1
    expect(new Date(localMidnight('2026-03-30', 'Europe/Berlin')).toISOString()).toBe(
      '2026-03-29T22:00:00.000Z',
    ); // UTC+2
    // That local day is 23 hours long.
    expect(localMidnight('2026-03-30', 'Europe/Berlin') - localMidnight('2026-03-29', 'Europe/Berlin')).toBe(
      23 * 3_600_000,
    );
    // And the autumn change (2026-10-25) gives a 25-hour day.
    expect(localMidnight('2026-10-26', 'Europe/Berlin') - localMidnight('2026-10-25', 'Europe/Berlin')).toBe(
      25 * 3_600_000,
    );
  });

  it('adds calendar days across month and year ends', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
  });

  it('refuses an unknown time zone and malformed dates', () => {
    expect(() => cal({ ctx: { ...UTC, timeZone: 'Mars/Olympus' } })).toThrow(/unknown time zone/);
    expect(() => cal({ anchorDate: '10/01/2026' })).toThrow(/YYYY-MM-DD/);
  });
});

describe('phase 1: at activation, only receipt and planting are expected', () => {
  const plan = buildActivationSteps({
    supplyDate: '2026-01-10',
    activatedAt: '2026-01-10T09:30:00.000Z',
    plantingWindowDays: 2,
    receiptDueHours: 48,
    ctx: UTC,
  });

  it('creates exactly RECEIPT and PLANTING, no stage calendar', () => {
    expect(plan.steps.map((s) => s.step_key)).toEqual(['PLANTING', 'RECEIPT']);
    expect(plan.stages).toEqual([]);
    expect(plan.projected_end).toBeNull();
  });

  it('planting is due by the end of the local day N days after supply (N from the program)', () => {
    expect(plan.steps.find((s) => s.step_key === 'PLANTING')).toMatchObject({
      earliest_at: '2026-01-10T00:00:00.000Z',
      due_at: '2026-01-12T23:59:59.000Z',
      prescription: { within_days: 2, supply_date: '2026-01-10' },
    });
  });

  it('receipt is due receiptDueHours after activation', () => {
    expect(plan.steps.find((s) => s.step_key === 'RECEIPT')).toMatchObject({
      earliest_at: '2026-01-10T09:30:00.000Z',
      due_at: '2026-01-12T09:30:00.000Z',
    });
  });

  it('a planting window already past at activation is flagged for review, not created', () => {
    const late = buildActivationSteps({
      supplyDate: '2026-01-01',
      activatedAt: '2026-02-01T00:00:00.000Z',
      plantingWindowDays: 2,
      receiptDueHours: 48,
      ctx: { ...UTC, generatedAt: '2026-02-01T00:00:30.000Z' },
    });
    expect(late.steps.map((s) => s.step_key)).toEqual(['RECEIPT']);
    expect(late.flagged.map((s) => [s.step_key, s.reason])).toEqual([
      [
        'PLANTING',
        'already overdue when the schedule was generated: flagged for review, not counted as missed',
      ],
    ]);
  });
});

describe('phase 2: calendar from the anchor date', () => {
  const s = cal();
  const step = (key: string) => s.steps.find((x) => x.step_key === key)!;

  it('lays stages end to end from the anchor', () => {
    expect(s.stages).toEqual([
      {
        stage_key: 'T1',
        name: 'TEST stage 1',
        ord: 1,
        planned_start: '2026-01-10',
        planned_end: '2026-01-11',
      },
      {
        stage_key: 'T2',
        name: 'TEST stage 2',
        ord: 2,
        planned_start: '2026-01-12',
        planned_end: '2026-01-13',
      },
    ]);
    expect(s.projected_end).toBe('2026-01-13');
    expect(s.formula).toBe('schedule-v2');
  });

  it('feeding, health checks and transitions follow the program', () => {
    expect(step('T1:feeding:TF1')).toMatchObject({
      earliest_at: '2026-01-10T00:00:00.000Z',
      due_at: '2026-01-11T23:59:59.000Z',
      critical: true,
    });
    expect(step('T2:health_check:TH2')).toMatchObject({
      earliest_at: '2026-01-13T00:00:00.000Z',
      due_at: '2026-01-13T23:59:59.000Z',
    });
    expect(step('T2:stage_transition')).toMatchObject({
      earliest_at: '2026-01-11T00:00:00.000Z',
      due_at: '2026-01-12T00:00:00.000Z',
      latest_at: '2026-01-13T23:59:59.000Z',
    });
  });

  it("schedules the program's readings, carrying the target band", () => {
    expect(s.steps.filter((x) => x.kind === 'reading').map((x) => x.step_key)).toEqual([
      'T1:reading:ec:1',
      'T1:reading:ec:2',
      'T2:reading:ec:1',
      'T2:reading:ec:2',
    ]);
    expect(step('T1:reading:ec:1')).toMatchObject({
      prescription: { metric: 'ec', target_min: 1, target_max: 2 },
      evidence_required: { metric: 'ec' },
    });
  });

  it('computes due times in farm-local days: Africa/Nairobi', () => {
    const n = cal({ ctx: { ...UTC, timeZone: 'Africa/Nairobi' } });
    expect(n.steps.find((x) => x.step_key === 'T1:feeding:TF1')).toMatchObject({
      earliest_at: '2026-01-09T21:00:00.000Z',
      due_at: '2026-01-11T20:59:59.000Z',
    });
  });

  it('computes due times correctly across a daylight-saving change (Europe/Berlin)', () => {
    const b = cal({ anchorDate: '2026-03-28', ctx: { ...UTC, timeZone: 'Europe/Berlin' } });
    // T1 = 28-29 March (the switch happens on the 29th), T2 = 30-31 March.
    expect(b.steps.find((x) => x.step_key === 'T1:feeding:TF1')).toMatchObject({
      earliest_at: '2026-03-27T23:00:00.000Z', // local midnight 28 March, UTC+1
      due_at: '2026-03-29T21:59:59.000Z', // local 23:59:59 on 29 March, now UTC+2
    });
    expect(b.steps.find((x) => x.step_key === 'T1:scouting:2')).toMatchObject({
      earliest_at: '2026-03-28T23:00:00.000Z',
      due_at: '2026-03-29T21:59:59.000Z',
    });
    expect(b.steps.find((x) => x.step_key === 'T2:stage_transition')!.due_at).toBe(
      '2026-03-29T22:00:00.000Z',
    );
  });

  it('a planting date in the past flags the already-overdue steps instead of creating them', () => {
    const late = cal({ ctx: { ...UTC, generatedAt: '2026-01-12T12:00:00.000Z' } });
    expect(late.flagged.map((x) => x.step_key)).toEqual(
      expect.arrayContaining(['T1:feeding:TF1', 'T1:scouting:1', 'T1:scouting:2']),
    );
    expect(late.steps.some((x) => x.step_key === 'T1:feeding:TF1')).toBe(false);
    expect(late.steps.map((x) => x.step_key)).toEqual(
      expect.arrayContaining(['T2:feeding:TF2', 'T2:health_check:TH2']),
    );
    for (const f of late.flagged)
      expect(Date.parse(f.latest_at)).toBeLessThan(Date.parse('2026-01-12T12:00:00.000Z'));
  });

  it('grace counts before a step is treated as already overdue', () => {
    const graced = cal({ ctx: { ...UTC, generatedAt: '2026-01-12T12:00:00.000Z', graceHours: 24 } });
    expect(graced.steps.some((x) => x.step_key === 'T1:feeding:TF1')).toBe(true); // due 11 Jan 23:59:59 + 24 h > now
  });
});

describe('properties', () => {
  const zones = ['UTC', 'Africa/Nairobi', 'Europe/Berlin', 'America/Santiago'];
  const variants = zones.flatMap((timeZone) =>
    [1, 0.5, 2, 7].flatMap((every) =>
      [0, 1, 5].map((target) => ({
        anchorDate: '2026-03-27',
        ctx: { timeZone, generatedAt: '2026-01-01T00:00:00.000Z', graceHours: 0 },
        stages: stages().map((st) => ({
          ...st,
          duration_days: { min: 0, target, max: target + 2 },
          scouting: { ...st.scouting, every_days: every },
          irrigation: { ...st.irrigation, frequency_days: every },
          readings: [{ metric: 'ec', every_days: every }],
          feeding_steps: st.feeding_steps.map((f) => ({
            ...f,
            window_days: [0, Math.max(target, 1) - 1] as [number, number],
          })),
          health_checks: st.health_checks.map((h) => ({ ...h, at_day: 0 })),
        })),
      })),
    ),
  );

  it('is deterministic: identical input gives identical output', () => {
    for (const v of variants) expect(buildCalendar(structuredClone(v))).toEqual(buildCalendar(v));
  });

  it('every step satisfies earliest <= due <= latest (the database constraint), in every zone', () => {
    for (const v of variants)
      for (const st of buildCalendar(v).steps)
        expect(
          st.earliest_at <= st.due_at && st.due_at <= st.latest_at,
          `${v.ctx.timeZone} ${st.step_key}`,
        ).toBe(true);
  });

  it('step keys are unique; nothing is both created and flagged', () => {
    for (const v of variants) {
      const p = buildCalendar(v);
      const keys = [...p.steps, ...p.flagged].map((x) => x.step_key);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  it('refuses runaway schedules instead of guessing', () => {
    const tiny = stages().map((st) => ({
      ...st,
      duration_days: { min: 1, target: 100, max: 100 },
      scouting: { ...st.scouting, every_days: 0.01 },
    }));
    expect(() => cal({ stages: tiny })).toThrow(/more than 5000 expected steps/);
    expect(() => cal({ stages: [] })).toThrow(/at least one stage/);
  });
});
