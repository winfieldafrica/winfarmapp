import { describe, expect, it } from 'vitest';
import { validateBoundary } from './geo.js';

// About 100 m x 100 m near Nairobi (0.0009° ≈ 100 m at the equator).
const square = (d = 0.0009, lon = 36.8, lat = -1.3) => ({
  type: 'Polygon',
  coordinates: [
    [
      [lon, lat],
      [lon + d, lat],
      [lon + d, lat + d],
      [lon, lat + d],
      [lon, lat],
    ],
  ],
});

describe('block boundary', () => {
  it('accepts a valid polygon and computes its area in hectares', () => {
    const r = validateBoundary(square());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.area_ha).toBeCloseTo(1.0, 1); // ~100 m x ~100 m
  });

  it('subtracts holes', () => {
    const outer = square(0.0018).coordinates[0]!;
    const hole = square(0.0009, 36.80045, -1.29955).coordinates[0]!.slice().reverse();
    const r = validateBoundary({ type: 'Polygon', coordinates: [outer, hole] });
    expect(r.ok && r.area_ha).toBeCloseTo(3.0, 0);
  });

  it('area does not depend on ring direction', () => {
    const cw = { type: 'Polygon', coordinates: [square().coordinates[0]!.slice().reverse()] };
    const a = validateBoundary(cw);
    const b = validateBoundary(square());
    expect(a.ok && b.ok && a.area_ha === b.area_ha).toBe(true);
  });

  it.each([
    ['not a polygon', { type: 'Point', coordinates: [36.8, -1.3] }, /GeoJSON Polygon/],
    ['no rings', { type: 'Polygon', coordinates: [] }, /outer ring/],
    [
      'too few positions',
      {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [0, 0],
          ],
        ],
      },
      /at least 4/,
    ],
    [
      'not closed',
      {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [0.001, 0],
            [0.001, 0.001],
            [0, 0.001],
          ],
        ],
      },
      /closed ring/,
    ],
    [
      'latitude out of range',
      {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 95],
            [0, 0],
          ],
        ],
      },
      /latitude 95/,
    ],
    [
      'lat/lon swapped past 180',
      {
        type: 'Polygon',
        coordinates: [
          [
            [200, 0],
            [1, 0],
            [1, 1],
            [200, 0],
          ],
        ],
      },
      /longitude 200/,
    ],
    [
      'strings',
      {
        type: 'Polygon',
        coordinates: [
          [
            ['0', 0],
            [1, 0],
            [1, 1],
            ['0', 0],
          ],
        ],
      },
      /\[longitude, latitude\]/,
    ],
    [
      'bow tie',
      {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [0.001, 0.001],
            [0.001, 0],
            [0, 0.001],
            [0, 0],
          ],
        ],
      },
      /cross/,
    ],
    [
      'zero area',
      {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [0.001, 0],
            [0.002, 0],
            [0, 0],
          ],
        ],
      },
      /cross|no area/,
    ],
    ['too large', square(5), /more than 100000 ha/],
  ])('refuses %s', (_name, input, msg) => {
    const r = validateBoundary(input);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('; ')).toMatch(msg);
  });

  it('normalises positions to [lon, lat] (drops altitude)', () => {
    const r = validateBoundary({
      type: 'Polygon',
      coordinates: [square().coordinates[0]!.map(([x, y]) => [x!, y!, 1500])],
    });
    expect(r.ok && r.polygon.coordinates[0]![0]).toEqual([36.8, -1.3]);
  });
});
