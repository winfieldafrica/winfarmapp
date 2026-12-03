/**
 * Override layers (spec §4.1: crop default -> variety -> region; later layers override earlier ones field by field).
 * An override program version stores a partial document (the overlay) against an APPROVED base version; the
 * full content is materialised with applyOverrides() and then validated like any other program. Pure function.
 *
 * Merge rules:
 *  - objects merge recursively, field by field;
 *  - lists of identified items merge by identity (stages by key, steps and checks by id, targets and conditions by
 *    metric, vulnerabilities by threat_key): a matching item is merged, a new one is appended at the end;
 *    an item { <identity>, "$remove": true } removes it;
 *  - anything else (numbers, strings, plain lists such as threat_keys or window_days) is replaced.
 */
const IDENTITY: Record<string, string> = {
  stages: 'key',
  feeding_steps: 'id',
  health_checks: 'id',
  targets: 'metric',
  conditions: 'metric',
  vulnerabilities: 'threat_key',
};

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
const isObject = (v: unknown): v is Record<string, Json> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function mergeList(base: Json[], overlay: Json[], id: string): Json[] {
  const out = base.map((x) => structuredClone(x));
  for (const item of overlay) {
    if (!isObject(item) || !(id in item))
      throw new Error(`each override item in this list must have "${id}"`);
    const at = out.findIndex((x) => isObject(x) && x[id] === item[id]);
    if (item['$remove'] === true) {
      if (at < 0) throw new Error(`cannot remove "${String(item[id])}": not in the base version`);
      out.splice(at, 1);
    } else if (at >= 0) {
      out[at] = merge(out[at] ?? null, item);
    } else {
      out.push(structuredClone(item));
    }
  }
  return out;
}

function merge(base: Json, overlay: Json, field?: string): Json {
  if (isObject(base) && isObject(overlay)) {
    const out: Record<string, Json> = structuredClone(base);
    for (const [k, v] of Object.entries(overlay))
      out[k] = k in out ? merge(out[k] ?? null, v, k) : structuredClone(v);
    return out;
  }
  if (field && IDENTITY[field] && Array.isArray(base) && Array.isArray(overlay))
    return mergeList(base, overlay, IDENTITY[field]);
  return structuredClone(overlay);
}

/** Returns a new document; neither input is modified. */
export function applyOverrides<T>(base: T, overlay: unknown): T {
  if (!isObject(overlay)) throw new Error('overrides must be an object');
  return merge(base as Json, overlay as Json) as T;
}

/**
 * The program a cycle actually runs: the frozen snapshot plus the latest supply-batch override (spec §4.1 #4).
 * Each override version is a complete overlay against the snapshot (the latest one is in force; not cumulative).
 */
export function effectiveProgram<T>(snapshot: T, latestOverride: unknown | null | undefined): T {
  return latestOverride === null || latestOverride === undefined
    ? structuredClone(snapshot)
    : applyOverrides(snapshot, latestOverride);
}
