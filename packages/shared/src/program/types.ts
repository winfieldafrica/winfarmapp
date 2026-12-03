/** TypeScript view of program.schema.json (schema_version 2). The schema is the authority. */
export interface Band {
  min: number;
  max: number;
  warn: number;
  critical: number;
}
export interface ProgramStage {
  key: string;
  name: string;
  order: number;
  duration_days: { min: number; target: number; max: number };
  entry_marker: { description: string; photo_required: boolean };
  conditions: (Band & { metric: 'temperature' | 'humidity' | 'rainfall' })[];
  targets: (Band & {
    metric: 'ec' | 'ph' | 'soil_moisture' | 'tension' | 'npk_ratio';
    persist_hours: number;
    indicative_only: boolean;
  })[];
  irrigation: { method: string; frequency_days: number; guidance: string };
  feeding_steps: {
    id: string;
    product_id: string | null;
    spec: string;
    rate: number;
    rate_unit: string;
    rate_tolerance_pct: number;
    window_days: [number, number];
    critical: boolean;
  }[];
  scouting: { every_days: number; sample_plan: string; threat_keys: string[]; photo_if_severity_gte: number };
  health_checks: { id: string; at_day: number; criteria: string; critical: boolean }[];
  readings: { metric: 'ec' | 'ph' | 'soil_moisture' | 'tension' | 'npk_ratio'; every_days: number }[];
  vulnerabilities: { threat_key: string; susceptibility: 'LOW' | 'MEDIUM' | 'HIGH'; rule_ref: string }[];
}
export interface ProgramContent {
  schema_version: 2;
  crop: string;
  cycle_type: 'SHORT_CYCLE' | 'CONTINUOUS_HARVEST' | 'PERENNIAL';
  provenance: { source: string; authored_by: string; notes?: string };
  planting_window_days: number;
  stages: ProgramStage[];
}
