/**
 * TEST-ONLY FIXTURE. NOT AGRONOMY.
 * A structurally complete program for a demo crop named "TEST-…" (is_demo = true). Every number is an arbitrary
 * placeholder chosen only to satisfy the schema; none is a crop threshold, rate, schedule or duration recommendation.
 * Excluded from the published build (tests import it by path).
 */
import type { ProgramContent } from './types.js';

export const TEST_AUTHOR = '00000000-0000-0000-0000-000000000000';

export function testProgram(
  cropName = 'TEST-Crop',
  opts: { threatKey?: string; productId?: string | null } = {},
): ProgramContent {
  const threat = opts.threatKey ?? 'TEST-threat';
  return {
    schema_version: 2,
    crop: cropName,
    cycle_type: 'SHORT_CYCLE',
    provenance: { source: 'TEST fixture: placeholder values only, not agronomy', authored_by: TEST_AUTHOR },
    planting_window_days: 2,
    stages: [1, 2].map((n) => ({
      key: `T${n}`,
      name: `TEST stage ${n}`,
      order: n,
      duration_days: { min: 1, target: 2, max: 3 },
      entry_marker: { description: 'TEST placeholder', photo_required: false },
      conditions: [{ metric: 'temperature' as const, min: 1, max: 2, warn: 0, critical: 1 }],
      targets: [
        {
          metric: 'ec' as const,
          min: 1,
          max: 2,
          warn: 0,
          critical: 1,
          persist_hours: 1,
          indicative_only: false,
        },
        {
          metric: 'npk_ratio' as const,
          min: 1,
          max: 2,
          warn: 0,
          critical: 1,
          persist_hours: 1,
          indicative_only: true,
        },
      ],
      irrigation: { method: 'TEST', frequency_days: 1, guidance: 'TEST placeholder' },
      feeding_steps: [
        {
          id: `TF${n}`,
          product_id: opts.productId ?? null,
          spec: 'TEST placeholder',
          rate: 1,
          rate_unit: 'unit',
          rate_tolerance_pct: 1,
          window_days: [0, 1] as [number, number],
          critical: n === 1,
        },
      ],
      scouting: {
        every_days: 1,
        sample_plan: 'TEST placeholder',
        threat_keys: [threat],
        photo_if_severity_gte: 2,
      },
      health_checks: [{ id: `TH${n}`, at_day: 1, criteria: 'TEST placeholder', critical: false }],
      readings: [{ metric: 'ec' as const, every_days: 1 }],
      vulnerabilities: [{ threat_key: threat, susceptibility: 'LOW' as const, rule_ref: '' }],
    })),
  };
}
