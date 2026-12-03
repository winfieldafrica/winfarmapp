import { describe, expect, it } from 'vitest';
import { applyOverrides } from './overrides.js';
import { testProgram } from './test-fixture.js';
import type { ProgramContent } from './types.js';
import { type SemanticContext, validateProgram, validateSchema, validateSemantics } from './validate.js';

const PRODUCT = '11111111-1111-1111-1111-111111111111';
const ctx: SemanticContext = {
  cropName: 'TEST-Crop',
  cycleType: 'SHORT_CYCLE',
  approvedThreatKeys: new Set(['TEST-threat']),
  approvedProductIds: new Set([PRODUCT]),
};
const doc = (): ProgramContent => testProgram();
const issues = (d: unknown, c = ctx) => validateProgram(d, c).issues;

describe('the TEST fixture', () => {
  it('is valid (structure and semantics)', () => {
    expect(validateProgram(doc(), ctx)).toEqual({ ok: true, issues: [] });
  });
});

describe('schema (at save)', () => {
  it('rejects any field the schema does not define, naming it', () => {
    const d: any = doc();
    d.stages[0].targets[0].colour = 'red';
    d.surprise = true;
    expect(validateSchema(d)).toEqual(
      expect.arrayContaining([
        { path: 'surprise', message: 'unknown field "surprise" (not defined by the program schema)' },
        {
          path: 'stages[0].targets[0].colour',
          message: 'unknown field "colour" (not defined by the program schema)',
        },
      ]),
    );
  });
  it('names missing fields, wrong enums and wrong types precisely', () => {
    const d: any = doc();
    delete d.stages[1].scouting;
    d.stages[0].targets[0].metric = 'salinity';
    d.stages[0].duration_days.max = 'three';
    const r = validateSchema(d);
    expect(r).toContainEqual({ path: 'stages[1]', message: 'missing required field "scouting"' });
    expect(r).toContainEqual({
      path: 'stages[0].targets[0].metric',
      message: 'must be one of: ec, ph, soil_moisture, tension, npk_ratio',
    });
    expect(r).toContainEqual({ path: 'stages[0].duration_days.max', message: 'must be integer' });
  });
  it('requires schema_version 2 (with planting window and readings) and at least one stage', () => {
    expect(validateSchema({ ...doc(), schema_version: 1 })).toContainEqual({
      path: 'schema_version',
      message: 'must be 2',
    });
    const noWindow: Record<string, unknown> = { ...doc() };
    delete noWindow['planting_window_days'];
    expect(validateSchema(noWindow)).toContainEqual({
      path: '(document)',
      message: 'missing required field "planting_window_days"',
    });
    const noReadings: any = doc();
    delete noReadings.stages[0].readings;
    expect(validateSchema(noReadings)).toContainEqual({
      path: 'stages[0]',
      message: 'missing required field "readings"',
    });
    expect(validateSchema({ ...doc(), stages: [] })).toContainEqual({
      path: 'stages',
      message: 'must NOT have fewer than 1 items',
    });
  });
  it('does not run semantics on a structurally broken document', () => {
    expect(
      validateProgram({ schema_version: 2 }, ctx).issues.every((i) =>
        i.message.startsWith('missing required field'),
      ),
    ).toBe(true);
  });
});

describe('semantics (at submit and approval, addendum §D)', () => {
  it('stages must be ordered and contiguous, with unique keys', () => {
    const d = doc();
    d.stages[1]!.order = 3;
    d.stages[1]!.key = 'T1';
    expect(issues(d)).toEqual(
      expect.arrayContaining([
        {
          path: 'stages[1].order',
          message: 'stages must be listed in order and contiguous: expected 2, found 3',
        },
        { path: 'stages[1].key', message: 'duplicate stage key "T1"' },
      ]),
    );
  });
  it('min <= target <= max for durations', () => {
    const d = doc();
    d.stages[0]!.duration_days = { min: 3, target: 2, max: 4 };
    expect(issues(d)).toContainEqual({
      path: 'stages[0].duration_days',
      message: 'must satisfy min <= target <= max (found min 3, target 2, max 4)',
    });
  });
  it('every band has min < max and warn <= critical', () => {
    const d = doc();
    d.stages[0]!.targets[0] = { ...d.stages[0]!.targets[0]!, min: 2, max: 2, warn: 3, critical: 1 };
    d.stages[1]!.conditions[0] = { ...d.stages[1]!.conditions[0]!, min: 5, max: 4 };
    expect(issues(d)).toEqual(
      expect.arrayContaining([
        { path: 'stages[0].targets[0] (ec)', message: 'min (2) must be less than max (2)' },
        { path: 'stages[0].targets[0] (ec)', message: 'warn margin (3) must not exceed critical margin (1)' },
        { path: 'stages[1].conditions[0] (temperature)', message: 'min (5) must be less than max (4)' },
      ]),
    );
  });
  it('each reading needs a target band for its metric in the same stage, once', () => {
    const d = doc();
    d.stages[0]!.readings = [
      { metric: 'ph', every_days: 1 },
      { metric: 'ec', every_days: 1 },
      { metric: 'ec', every_days: 2 },
    ];
    expect(issues(d)).toEqual([
      {
        path: 'stages[0].readings[0] (ph)',
        message: 'a reading of "ph" needs a target band for "ph" in the same stage',
      },
      { path: 'stages[0].readings[2] (ec)', message: 'duplicate reading of "ec" in this stage' },
    ]);
  });
  it('each reading needs a target band for its metric in the same stage, once', () => {
    const d = doc();
    d.stages[0]!.readings = [
      { metric: 'ph', every_days: 1 },
      { metric: 'ec', every_days: 1 },
      { metric: 'ec', every_days: 2 },
    ];
    expect(issues(d)).toEqual([
      {
        path: 'stages[0].readings[0] (ph)',
        message: 'a reading of "ph" needs a target band for "ph" in the same stage',
      },
      { path: 'stages[0].readings[2] (ec)', message: 'duplicate reading of "ec" in this stage' },
    ]);
  });
  it('NPK ratio is indicative only (spec §10.6)', () => {
    const d = doc();
    d.stages[0]!.targets[1]!.indicative_only = false;
    expect(issues(d)).toContainEqual({
      path: 'stages[0].targets[1] (npk_ratio)',
      message: 'NPK ratio targets must be marked indicative_only: true (spec §10.6)',
    });
  });
  it('threats and products must exist and be APPROVED', () => {
    const d = testProgram('TEST-Crop', {
      threatKey: 'TEST-unknown',
      productId: '22222222-2222-2222-2222-222222222222',
    });
    const r = issues(d);
    expect(r).toContainEqual({
      path: 'stages[0].scouting.threat_keys[0]',
      message: 'threat "TEST-unknown" does not exist in the threat library or is not APPROVED',
    });
    expect(r).toContainEqual({
      path: 'stages[0].vulnerabilities[0].threat_key',
      message: 'threat "TEST-unknown" does not exist in the threat library or is not APPROVED',
    });
    expect(r).toContainEqual({
      path: 'stages[0].feeding_steps[0] (TF1).product_id',
      message: 'product 22222222-2222-2222-2222-222222222222 does not exist or is not APPROVED',
    });
    expect(issues(testProgram('TEST-Crop', { productId: PRODUCT }))).toEqual([]);
  });
  it('at least one critical control point', () => {
    const d = doc();
    d.stages[0]!.feeding_steps[0]!.critical = false;
    expect(issues(d)).toEqual([
      {
        path: 'stages',
        message:
          'at least one critical control point is required (a feeding step or health check with critical: true)',
      },
    ]);
  });
  it('no step window falls outside its stage', () => {
    const d = doc();
    d.stages[0]!.feeding_steps[0]!.window_days = [2, 9];
    d.stages[1]!.feeding_steps[0]!.window_days = [2, 1];
    d.stages[1]!.health_checks[0]!.at_day = 4;
    expect(issues(d)).toEqual(
      expect.arrayContaining([
        {
          path: 'stages[0].feeding_steps[0] (TF1).window_days',
          message: 'window ends on day 9, outside the stage (maximum 3 days)',
        },
        {
          path: 'stages[1].feeding_steps[0] (TF2).window_days',
          message: 'window start (2) must not be after its end (1)',
        },
        {
          path: 'stages[1].health_checks[0] (TH2).at_day',
          message: 'day 4 is outside the stage (maximum 3 days)',
        },
      ]),
    );
  });
  it('step ids are unique across the program; metrics unique within a stage', () => {
    const d = doc();
    d.stages[1]!.feeding_steps[0]!.id = 'TF1';
    d.stages[0]!.targets.push({ ...d.stages[0]!.targets[0]! });
    const r = issues(d);
    expect(r).toContainEqual({
      path: 'stages[1].feeding_steps[0] (TF1)',
      message: 'duplicate step id "TF1" (also used at stages[0].feeding_steps[0] (TF1))',
    });
    expect(r).toContainEqual({
      path: 'stages[0].targets[2] (ec)',
      message: 'duplicate metric "ec" in this stage',
    });
  });
  it('crop and cycle type must match the program', () => {
    expect(issues(testProgram('TEST-Other'))).toContainEqual({
      path: 'crop',
      message: 'must be "TEST-Crop" (the program\'s crop), found "TEST-Other"',
    });
    expect(issues(doc(), { ...ctx, cycleType: 'PERENNIAL' })).toContainEqual({
      path: 'cycle_type',
      message: "must be PERENNIAL (the crop's cycle type), found SHORT_CYCLE",
    });
  });
  it('is deterministic: the same document gives the same issues', () => {
    const d: any = doc();
    d.stages[0].order = 9;
    expect(validateSemantics(d, ctx)).toEqual(validateSemantics(structuredClone(d), ctx));
  });
});

describe('override layers (field by field)', () => {
  it('merges stages by key and steps by id, appends new items, removes with $remove, replaces scalars', () => {
    const base = doc();
    const merged = applyOverrides(base, {
      stages: [
        {
          key: 'T2',
          duration_days: { max: 5 },
          feeding_steps: [
            { id: 'TF2', rate: 7 },
            {
              id: 'TF9',
              product_id: null,
              spec: 'TEST',
              rate: 1,
              rate_unit: 'u',
              rate_tolerance_pct: 0,
              window_days: [0, 1],
              critical: false,
            },
          ],
        },
        { key: 'T1', health_checks: [{ id: 'TH1', $remove: true }] },
      ],
    });
    expect(merged.stages.map((s) => s.key)).toEqual(['T1', 'T2']);
    expect(merged.stages[1]!.duration_days).toEqual({ min: 1, target: 2, max: 5 });
    expect(merged.stages[1]!.feeding_steps.map((f) => [f.id, f.rate])).toEqual([
      ['TF2', 7],
      ['TF9', 1],
    ]);
    expect(merged.stages[0]!.health_checks).toEqual([]);
    expect(base.stages[1]!.duration_days.max).toBe(3); // inputs are not modified
    expect(validateProgram(merged, ctx).ok).toBe(true);
  });
  it('merges targets by metric without touching the others', () => {
    const merged = applyOverrides(doc(), { stages: [{ key: 'T1', targets: [{ metric: 'ec', max: 3 }] }] });
    expect(merged.stages[0]!.targets.map((t) => [t.metric, t.min, t.max])).toEqual([
      ['ec', 1, 3],
      ['npk_ratio', 1, 2],
    ]);
  });
  it('refuses removing an item that is not in the base, and items without identity', () => {
    expect(() => applyOverrides(doc(), { stages: [{ key: 'T7', $remove: true }] })).toThrow(
      /not in the base version/,
    );
    expect(() => applyOverrides(doc(), { stages: [{ name: 'x' }] })).toThrow(/must have "key"/);
  });
  it('an override that leaves an unknown field fails validation of the merged document', () => {
    const merged = applyOverrides(doc(), { stages: [{ key: 'T1', colour: 'red' }] });
    expect(validateSchema(merged)).toContainEqual({
      path: 'stages[0].colour',
      message: 'unknown field "colour" (not defined by the program schema)',
    });
  });
});
