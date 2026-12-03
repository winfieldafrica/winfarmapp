/**
 * Program content validation (addendum §D): JSON Schema at save, plus semantic checks at submit and approval.
 * Pure: everything it needs from the database (crop, approved threats and products) is passed in.
 * Messages name the exact location, so an agronomist can fix the document without reading the schema.
 */
import ajvImport, { type ErrorObject } from 'ajv/dist/2020.js';
import schema from './program.schema.json' with { type: 'json' };
import type { ProgramContent } from './types.js';

export interface Issue {
  path: string;
  message: string;
}

// ajv ships CommonJS; under NodeNext the default import is the module object, whose `default` is the class.
type AjvModule = typeof ajvImport;
type Ajv2020Ctor = AjvModule extends { default: infer D } ? D : AjvModule;
const Ajv2020 = ((ajvImport as unknown as { default?: Ajv2020Ctor }).default ??
  (ajvImport as unknown as Ajv2020Ctor)) as Ajv2020Ctor;
const ajv = new Ajv2020({ allErrors: true, strict: true });
const compiled = ajv.compile(schema);

export { schema as programSchema };

/** "/stages/0/targets/1/min" -> "stages[0].targets[1].min" */
const toPath = (pointer: string) =>
  pointer
    .split('/')
    .slice(1)
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce((acc, part) => (/^\d+$/.test(part) ? `${acc}[${part}]` : acc ? `${acc}.${part}` : part), '');

function describe(e: ErrorObject): Issue {
  const at = toPath(e.instancePath) || '(document)';
  const p = e.params as Record<string, unknown>;
  switch (e.keyword) {
    case 'additionalProperties':
    case 'unevaluatedProperties': {
      const field = String(p['additionalProperty'] ?? p['unevaluatedProperty']);
      return {
        path: at === '(document)' ? field : `${at}.${field}`,
        message: `unknown field "${field}" (not defined by the program schema)`,
      };
    }
    case 'required':
      return { path: at, message: `missing required field "${String(p['missingProperty'])}"` };
    case 'enum':
      return { path: at, message: `must be one of: ${(p['allowedValues'] as unknown[]).join(', ')}` };
    case 'const':
      return { path: at, message: `must be ${JSON.stringify(p['allowedValue'])}` };
    default:
      return { path: at, message: e.message ?? 'is invalid' };
  }
}

/** Structure only (run on every save of a draft). */
export function validateSchema(doc: unknown): Issue[] {
  if (compiled(doc)) return [];
  const seen = new Set<string>();
  return (compiled.errors ?? [])
    .filter((e) => e.keyword !== 'oneOf' && e.keyword !== 'allOf') // their branch errors already say what is wrong
    .map(describe)
    .filter((i) => {
      const k = `${i.path}|${i.message}`;
      return seen.has(k) ? false : (seen.add(k), true);
    });
}

export interface SemanticContext {
  cropName: string;
  cycleType: string;
  /** Keys of threats with status APPROVED. */
  approvedThreatKeys: ReadonlySet<string>;
  /** Ids of products with status APPROVED. */
  approvedProductIds: ReadonlySet<string>;
}

/** Semantic rules from addendum §D, run at submission and again at approval. Assumes the schema already passed. */
export function validateSemantics(doc: ProgramContent, ctx: SemanticContext): Issue[] {
  const issues: Issue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });

  if (doc.crop !== ctx.cropName)
    add('crop', `must be "${ctx.cropName}" (the program's crop), found "${doc.crop}"`);
  if (doc.cycle_type !== ctx.cycleType)
    add('cycle_type', `must be ${ctx.cycleType} (the crop's cycle type), found ${doc.cycle_type}`);

  const stageKeys = new Set<string>();
  const stepIds = new Map<string, string>();
  let criticalPoints = 0;

  doc.stages.forEach((st, i) => {
    const sp = `stages[${i}]`;
    if (st.order !== i + 1)
      add(
        `${sp}.order`,
        `stages must be listed in order and contiguous: expected ${i + 1}, found ${st.order}`,
      );
    if (stageKeys.has(st.key)) add(`${sp}.key`, `duplicate stage key "${st.key}"`);
    stageKeys.add(st.key);

    const d = st.duration_days;
    if (!(d.min <= d.target && d.target <= d.max)) {
      add(
        `${sp}.duration_days`,
        `must satisfy min <= target <= max (found min ${d.min}, target ${d.target}, max ${d.max})`,
      );
    }

    const bands = (kind: 'conditions' | 'targets') => {
      const metrics = new Set<string>();
      st[kind].forEach((b, j) => {
        const bp = `${sp}.${kind}[${j}] (${b.metric})`;
        if (metrics.has(b.metric)) add(bp, `duplicate metric "${b.metric}" in this stage`);
        metrics.add(b.metric);
        if (!(b.min < b.max)) add(bp, `min (${b.min}) must be less than max (${b.max})`);
        if (!(b.warn <= b.critical))
          add(bp, `warn margin (${b.warn}) must not exceed critical margin (${b.critical})`);
      });
    };
    bands('conditions');
    bands('targets');
    st.targets.forEach((t, j) => {
      // Spec §10.6: in-soil NPK readings are indicative, never lab-accurate.
      if (t.metric === 'npk_ratio' && !t.indicative_only)
        add(
          `${sp}.targets[${j}] (npk_ratio)`,
          'NPK ratio targets must be marked indicative_only: true (spec §10.6)',
        );
    });

    st.feeding_steps.forEach((f, j) => {
      const fp = `${sp}.feeding_steps[${j}] (${f.id})`;
      if (stepIds.has(f.id)) add(fp, `duplicate step id "${f.id}" (also used at ${stepIds.get(f.id)})`);
      stepIds.set(f.id, fp);
      const [from, to] = f.window_days;
      if (from > to) add(`${fp}.window_days`, `window start (${from}) must not be after its end (${to})`);
      if (to > d.max)
        add(`${fp}.window_days`, `window ends on day ${to}, outside the stage (maximum ${d.max} days)`);
      if (f.product_id !== null && !ctx.approvedProductIds.has(f.product_id))
        add(`${fp}.product_id`, `product ${f.product_id} does not exist or is not APPROVED`);
      if (f.critical) criticalPoints += 1;
    });

    st.health_checks.forEach((h, j) => {
      const hp = `${sp}.health_checks[${j}] (${h.id})`;
      if (stepIds.has(h.id)) add(hp, `duplicate step id "${h.id}" (also used at ${stepIds.get(h.id)})`);
      stepIds.set(h.id, hp);
      if (h.at_day > d.max)
        add(`${hp}.at_day`, `day ${h.at_day} is outside the stage (maximum ${d.max} days)`);
      if (h.critical) criticalPoints += 1;
    });

    const targetMetrics = new Set(st.targets.map((t) => t.metric));
    const readingMetrics = new Set<string>();
    st.readings.forEach((r, j) => {
      const rp = `${sp}.readings[${j}] (${r.metric})`;
      if (!targetMetrics.has(r.metric))
        add(rp, `a reading of "${r.metric}" needs a target band for "${r.metric}" in the same stage`);
      if (readingMetrics.has(r.metric)) add(rp, `duplicate reading of "${r.metric}" in this stage`);
      readingMetrics.add(r.metric);
    });

    st.scouting.threat_keys.forEach((k, j) => {
      if (!ctx.approvedThreatKeys.has(k))
        add(
          `${sp}.scouting.threat_keys[${j}]`,
          `threat "${k}" does not exist in the threat library or is not APPROVED`,
        );
    });
    const vuln = new Set<string>();
    st.vulnerabilities.forEach((v, j) => {
      const vp = `${sp}.vulnerabilities[${j}]`;
      if (!ctx.approvedThreatKeys.has(v.threat_key))
        add(
          `${vp}.threat_key`,
          `threat "${v.threat_key}" does not exist in the threat library or is not APPROVED`,
        );
      if (vuln.has(v.threat_key))
        add(`${vp}.threat_key`, `duplicate vulnerability for "${v.threat_key}" in this stage`);
      vuln.add(v.threat_key);
    });
  });

  if (criticalPoints === 0)
    add(
      'stages',
      'at least one critical control point is required (a feeding step or health check with critical: true)',
    );
  return issues;
}

/** Full check used at submission and approval: schema first, then semantics if the structure is sound. */
export function validateProgram(doc: unknown, ctx: SemanticContext): { ok: boolean; issues: Issue[] } {
  const structural = validateSchema(doc);
  if (structural.length) return { ok: false, issues: structural };
  const semantic = validateSemantics(doc as ProgramContent, ctx);
  return { ok: semantic.length === 0, issues: semantic };
}
