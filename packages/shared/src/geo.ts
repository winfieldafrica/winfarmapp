/**
 * Block boundaries (owner decision 2026-12-03): a GeoJSON Polygon in WGS84 longitude/latitude, validated, with its
 * area computed. Boundaries are location data (see docs/privacy-data-inventory.md).
 * Area uses the spherical-excess ring formula (as in the widely used GeoJSON area algorithm) on a sphere of radius
 * 6 378 137 m: accurate to well under 1% at block scale, which is ample for recording a block's size.
 */
export interface Polygon {
  type: 'Polygon';
  coordinates: number[][][];
}

export type GeoResult = { ok: true; polygon: Polygon; area_ha: number } | { ok: false; errors: string[] };

const R = 6_378_137;
const MAX_VERTICES = 5000;
const MAX_AREA_HA = 100_000; // the blocks.area_ha API bound
const rad = (d: number) => (d * Math.PI) / 180;

interface Pt {
  x: number;
  y: number;
}
/** Index into a ring that the caller has already checked; never undefined after validation. */
function at(ring: Pt[], i: number): Pt {
  const p = ring[i];
  if (!p) throw new Error('internal: position out of range');
  return p;
}

function ringArea(ring: Pt[]): number {
  let sum = 0;
  const n = ring.length - 1; // closed ring: last point repeats the first
  for (let i = 0; i < n; i += 1) {
    const p1 = at(ring, i);
    const p2 = at(ring, (i + 1) % n);
    const p3 = at(ring, (i + 2) % n);
    sum += (rad(p3.x) - rad(p1.x)) * Math.sin(rad(p2.y));
  }
  return Math.abs((sum * R * R) / 2);
}

const orient = (a: Pt, b: Pt, c: Pt) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
const within = (p: Pt, q: Pt, r: Pt) =>
  Math.min(p.x, q.x) <= r.x &&
  r.x <= Math.max(p.x, q.x) &&
  Math.min(p.y, q.y) <= r.y &&
  r.y <= Math.max(p.y, q.y);
function segmentsCross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const d1 = orient(c, d, a);
  const d2 = orient(c, d, b);
  const d3 = orient(a, b, c);
  const d4 = orient(a, b, d);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  return (
    (d1 === 0 && within(c, d, a)) ||
    (d2 === 0 && within(c, d, b)) ||
    (d3 === 0 && within(a, b, c)) ||
    (d4 === 0 && within(a, b, d))
  );
}

/** True if two non-adjacent edges of the ring touch or cross (O(n²); rings are capped at MAX_VERTICES). */
function selfIntersects(ring: Pt[]): boolean {
  const n = ring.length - 1;
  for (let i = 0; i < n; i += 1)
    for (let j = i + 1; j < n; j += 1) {
      if (j === i + 1 || (i === 0 && j === n - 1)) continue; // adjacent edges share a vertex
      if (segmentsCross(at(ring, i), at(ring, i + 1), at(ring, j), at(ring, j + 1))) return true;
    }
  return false;
}

const toPts = (ring: unknown[]): Pt[] => (ring as number[][]).map(([x = NaN, y = NaN]) => ({ x, y }));

export function validateBoundary(input: unknown): GeoResult {
  const errors: string[] = [];
  const g = input as { type?: unknown; coordinates?: unknown };
  if (!g || typeof g !== 'object' || g.type !== 'Polygon' || !Array.isArray(g.coordinates))
    return {
      ok: false,
      errors: ['the boundary must be a GeoJSON Polygon: {"type":"Polygon","coordinates":[[[lon,lat],…]]}'],
    };
  const rings = g.coordinates as unknown[];
  if (rings.length === 0) return { ok: false, errors: ['the polygon needs an outer ring'] };
  let vertices = 0;
  rings.forEach((ring, r) => {
    const name = r === 0 ? 'outer ring' : `hole ${r}`;
    if (!Array.isArray(ring)) return errors.push(`${name}: must be an array of positions`);
    vertices += ring.length;
    if (ring.length < 4)
      errors.push(`${name}: needs at least 4 positions (3 corners plus the closing point)`);
    ring.forEach((p: unknown, i: number) => {
      if (
        !Array.isArray(p) ||
        p.length < 2 ||
        p.length > 3 ||
        !p.every((x) => typeof x === 'number' && Number.isFinite(x))
      )
        return errors.push(`${name}, position ${i}: must be [longitude, latitude]`);
      if (p[0] < -180 || p[0] > 180)
        errors.push(`${name}, position ${i}: longitude ${p[0]} is outside -180…180`);
      if (p[1] < -90 || p[1] > 90) errors.push(`${name}, position ${i}: latitude ${p[1]} is outside -90…90`);
    });
    if (errors.length) return;
    const first = ring[0] as number[];
    const last = ring[ring.length - 1] as number[];
    if (first[0] !== last[0] || first[1] !== last[1])
      errors.push(`${name}: the last position must repeat the first (a closed ring)`);
    else if (selfIntersects(toPts(ring))) errors.push(`${name}: edges cross or touch each other`);
  });
  if (vertices > MAX_VERTICES) errors.push(`at most ${MAX_VERTICES} positions in total`);
  if (errors.length) return { ok: false, errors };
  const pts = (rings as unknown[][]).map(toPts);
  const coords = pts.map((ring) => ring.map((p) => [p.x, p.y]));
  const m2 = pts.reduce((sum, ring, i) => (i === 0 ? sum + ringArea(ring) : sum - ringArea(ring)), 0);
  const area_ha = Math.round((m2 / 10_000) * 100) / 100;
  if (!(area_ha > 0)) return { ok: false, errors: ['the boundary encloses no area'] };
  if (area_ha > MAX_AREA_HA)
    return { ok: false, errors: [`the boundary encloses ${area_ha} ha, more than ${MAX_AREA_HA} ha`] };
  return { ok: true, polygon: { type: 'Polygon', coordinates: coords }, area_ha };
}
