// "How low it hears at each distance": airborne positions by distance and
// altitude, and a line through the lowest altitude heard at each distance.
//
// A station that sees closer to the horizon (mounted higher, or with less in
// the way) hears aircraft lower down at the same distance, so the line moves
// down and the shading reaches further out near the bottom.
//
// Pure functions, shared by the server and the web page.

import { ALT_BIN_FT, ALT_BINS, RING_KM } from "../collector/grid.ts";

/** The line is the altitude that 1% of positions at that distance are below, so one bad altitude report doesn't drag it down. */
export const LOW_PERCENTILE = 0.01;

/** A distance needs at least this many positions before the line is drawn there. */
export const LOW_MIN_POSITIONS = 50;

export interface AltCell {
  dir: number;
  ring: number;
  altBin: number;
  positions: number;
}

/** Counts by ring and altitude bin for one direction, or all of them (dir null). */
export function altGrid(cells: AltCell[], dir: number | null): { rings: number; grid: number[][] } {
  let rings = 0;
  for (const c of cells) if (dir === null || c.dir === dir) rings = Math.max(rings, c.ring + 1);
  const grid = Array.from({ length: rings }, () => new Array<number>(ALT_BINS).fill(0));
  for (const c of cells) if (dir === null || c.dir === dir) grid[c.ring]![c.altBin]! += c.positions;
  return { rings, grid };
}

export interface LowPoint {
  /** Middle of the ring, km. */
  distKm: number;
  altFt: number;
  positions: number;
}

/**
 * The LOW_PERCENTILE altitude at each ring with enough positions,
 * interpolated inside the 1,000 ft bin where it falls.
 */
export function lowestLine(grid: number[][]): LowPoint[] {
  const out: LowPoint[] = [];
  grid.forEach((col, ring) => {
    const total = col.reduce((a, b) => a + b, 0);
    if (total < LOW_MIN_POSITIONS) return;
    const target = LOW_PERCENTILE * total;
    let seen = 0;
    for (let bin = 0; bin < col.length; bin++) {
      const n = col[bin]!;
      if (n === 0) continue;
      if (seen + n >= target) {
        out.push({ distKm: (ring + 0.5) * RING_KM, altFt: Math.round((bin + (target - seen) / n) * ALT_BIN_FT), positions: total });
        return;
      }
      seen += n;
    }
  });
  return out;
}
