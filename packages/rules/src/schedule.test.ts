// Table and property tests for the step generator. Input is TEST-only placeholder content, not agronomy.
import { describe, expect, it } from 'vitest';
import { testProgram } from '../../shared/src/program/test-fixture.js';
import { buildSchedule, type ScheduleInput } from './schedule.js';

const input = (over: Partial<ScheduleInput> = {}): ScheduleInput => ({
  stages: testProgram().stages, // 2 TEST stages, durations min 1 / target 2 / max 3, every_days 1
  clockStart: '2026-01-10',
  activatedAt: '2026-01-12T09:30:00.000Z',
  receiptDueHours: 48,
  graceHours: 0,
  ...over,
});

describe('stage calendar', () => {
  it('lays stages end to end from the clock start using target durations', () => {
    const s = buildSchedule(input());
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
    expect(s.formula).toBe('schedule-v1');
  });
});

describe('expected steps', () => {
  const s = buildSchedule(input());
  const step = (key: string) => s.steps.find((x) => x.step_key === key)!;

  it('starts with receipt confirmation, due receiptDueHours after activation (activation is after the clock start)', () => {
    expect(step('RECEIPT')).toMatchObject({
      kind: 'cultural',
      stage_key: null,
      earliest_at: '2026-01-12T09:30:00.000Z',
      due_at: '2026-01-14T09:30:00.000Z',
    });
  });

  it('places feeding in its window (end of day b) and keeps the prescription and critical flag', () => {
    expect(step('T1:feeding:TF1')).toMatchObject({
      earliest_at: '2026-01-10T00:00:00.000Z',
      due_at: '2026-01-11T23:59:59.000Z',
      latest_at: '2026-01-11T23:59:59.000Z',
      critical: true,
      prescription: {
        product_id: null,
        spec: 'TEST placeholder',
        rate: 1,
        rate_unit: 'unit',
        rate_tolerance_pct: 1,
      },
    });
    expect(step('T2:feeding:TF2').critical).toBe(false);
  });

  it('places health checks on their day', () => {
    expect(step('T2:health_check:TH2')).toMatchObject({
      earliest_at: '2026-01-13T00:00:00.000Z',
      due_at: '2026-01-13T23:59:59.000Z',
    });
  });

  it('generates one scouting and one irrigation round per period through each stage', () => {
    expect(s.steps.filter((x) => x.kind === 'scouting').map((x) => x.step_key)).toEqual([
      'T1:scouting:1',
      'T1:scouting:2',
      'T2:scouting:1',
      'T2:scouting:2',
    ]);
    expect(s.steps.filter((x) => x.kind === 'irrigation_check')).toHaveLength(4);
    expect(step('T1:scouting:2')).toMatchObject({
      earliest_at: '2026-01-11T00:00:00.000Z',
      due_at: '2026-01-11T23:59:59.000Z',
      evidence_required: { photo_if_severity_gte: 2 },
    });
  });

  it('expects each stage transition at its planned start, allowed between the previous stage min and max', () => {
    expect(step('T2:stage_transition')).toMatchObject({
      earliest_at: '2026-01-11T00:00:00.000Z', // T1 start + min 1 day
      due_at: '2026-01-12T00:00:00.000Z', // T1 start + target 2 days
      latest_at: '2026-01-13T23:59:59.000Z', // end of T1 start + max 3 days
      evidence_required: { entry_marker: 'TEST placeholder', photo_required: false },
    });
    expect(s.steps.some((x) => x.step_key === 'T1:stage_transition')).toBe(false);
  });

  it('uses the configured grace for every step', () => {
    expect(new Set(buildSchedule(input({ graceHours: 6 })).steps.map((x) => x.grace_hours))).toEqual(
      new Set([6]),
    );
  });

  it('receipt is due from the clock start when activation came first', () => {
    const r = buildSchedule(input({ activatedAt: '2026-01-01T00:00:00.000Z' })).steps.find(
      (x) => x.step_key === 'RECEIPT',
    )!;
    expect(r).toMatchObject({ earliest_at: '2026-01-01T00:00:00.000Z', due_at: '2026-01-12T00:00:00.000Z' });
  });
});

describe('properties', () => {
  const variants = [1, 0.5, 2, 3, 7].flatMap((every) =>
    [0, 1, 5].map((target) => {
      const stages = testProgram().stages.map((st) => ({
        ...st,
        duration_days: { min: 0, target, max: target + 2 },
        scouting: { ...st.scouting, every_days: every },
        irrigation: { ...st.irrigation, frequency_days: every },
        feeding_steps: st.feeding_steps.map((f) => ({
          ...f,
          window_days: [0, Math.max(target, 1) - 1] as [number, number],
        })),
        health_checks: st.health_checks.map((h) => ({ ...h, at_day: 0 })),
      }));
      return input({ stages });
    }),
  );

  it('is deterministic: identical input gives identical output', () => {
    for (const v of variants) expect(buildSchedule(structuredClone(v))).toEqual(buildSchedule(v));
  });

  it('every step satisfies earliest <= due <= latest (the database constraint)', () => {
    for (const v of variants)
      for (const st of buildSchedule(v).steps) {
        expect(st.earliest_at <= st.due_at && st.due_at <= st.latest_at, `${st.step_key}`).toBe(true);
      }
  });

  it('step keys are unique within a cycle', () => {
    for (const v of variants) {
      const keys = buildSchedule(v).steps.map((x) => x.step_key);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  it('refuses runaway schedules and bad input instead of guessing', () => {
    const tiny = input({
      stages: testProgram().stages.map((st) => ({
        ...st,
        duration_days: { min: 1, target: 100, max: 100 },
        scouting: { ...st.scouting, every_days: 0.01 },
      })),
    });
    expect(() => buildSchedule(tiny)).toThrow(/more than 5000 expected steps/);
    expect(() => buildSchedule(input({ clockStart: '10/01/2026' }))).toThrow(/YYYY-MM-DD/);
    expect(() => buildSchedule(input({ stages: [] }))).toThrow(/at least one stage/);
  });
});
