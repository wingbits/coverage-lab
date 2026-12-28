// The polar grid coverage is counted on: 5° slices clockwise from north,
// 10 km distance rings, and three altitude bands.

export const SLICE_DEG = 5;
export const SLICES = 360 / SLICE_DEG; // 72
export const RING_KM = 10;

/** A far group of rings this far beyond the rest, with nothing heard in between in any direction... */
export const STRAY_GAP_KM = 50;
/** ...holding under this share of all positions, is stray: not counted in how far coverage reaches. */
export const STRAY_SHARE = 0.01;

/**
 * How far coverage really reaches, km, from the positions in each 10 km ring (all directions together),
 * and how many positions lie beyond that as stray: garbled positions, or a receiver set to accept any range.
 * Ducting and quiet hours fill the rings in between, or hold more of the positions, so they're kept.
 */
export function reachExtent(positionsByRing: ReadonlyMap<number, number>): { km: number; stray: number } {
  const rings = [...positionsByRing.entries()].filter(([, n]) => n > 0).sort((a, b) => a[0] - b[0]);
  if (!rings.length) return { km: 0, stray: 0 };
  const total = rings.reduce((t, [, n]) => t + n, 0);
  let within = 0;
  for (let i = 0; i < rings.length - 1; i++) {
    within += rings[i]![1];
    const gapKm = (rings[i + 1]![0] - rings[i]![0] - 1) * RING_KM;
    if (gapKm >= STRAY_GAP_KM && total - within < STRAY_SHARE * total) return { km: (rings[i]![0] + 1) * RING_KM, stray: total - within };
  }
  return { km: (rings[rings.length - 1]![0] + 1) * RING_KM, stray: 0 };
}

/** Positions in each ring, summed over directions, by a count taken from each row. */
export function positionsByRing<T extends { ring: number }>(rows: Iterable<T>, count: (row: T) => number): Map<number, number> {
  const m = new Map<number, number>();
  for (const r of rows) m.set(r.ring, (m.get(r.ring) ?? 0) + count(r));
  return m;
}

/** Reach histograms use 0.5 km bins out to 600 km; farther goes in the last bin. */
export const REACH_BIN_KM = 0.5;
export const REACH_BINS = 1200;

export const BANDS = 3;

/** Reach is the distance this share of positions are within, so a few freak ones don't count. */
export const REACH_PERCENTILE = 0.995;
/** Reach is kept per slice for all altitudes together (group 0) and each band (groups 1 to 3). */
export const REACH_GROUPS = 1 + BANDS;

/**
 * Walks one slice and group's reach histogram (REACH_BINS counts from `base`, `n` in all): the
 * bin the REACH_PERCENTILE falls in, and the farthest bin with anything in it.
 */
export function reachBins(hist: ArrayLike<number>, base: number, n: number): { p995Bin: number; maxBin: number } {
  const target = Math.ceil(REACH_PERCENTILE * n);
  let seen = 0;
  let p995Bin = -1;
  let maxBin = 0;
  for (let bin = 0; bin < REACH_BINS; bin++) {
    const k = hist[base + bin]!;
    if (k === 0) continue;
    seen += k;
    if (p995Bin < 0 && seen >= target) p995Bin = bin;
    maxBin = bin;
  }
  return { p995Bin, maxBin };
}
export const BAND_LABELS = ["below 10,000 ft", "10,000 to 30,000 ft", "above 30,000 ft"] as const;

export function sliceOf(bearing: number): number {
  return Math.floor(bearing / SLICE_DEG) % SLICES;
}

export function ringOf(distKm: number): number {
  return Math.floor(distKm / RING_KM);
}

/** 0, 1 or 2, or null when the altitude is unknown. */
export function bandOf(altFt: number | null): number | null {
  if (altFt === null) return null;
  if (altFt < 10_000) return 0;
  if (altFt < 30_000) return 1;
  return 2;
}

// Distance by altitude, for "how low it hears at each distance": 8 directions
// of 45° centred on the compass points (N is 337.5° to 22.5°), the same 10 km
// rings, and 1,000 ft altitude bins up to 50,000 ft (higher goes in the last).
export const DIRS = 8;
export const DIR_LABELS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;
export const ALT_BIN_FT = 1000;
export const ALT_BINS = 51;

/**
 * Low-altitude steps per cell, for the 3D view: airborne positions below 10,000 ft by
 * 1,000 ft (the altitude bins 0 to 9), so at 5° rather than the 8 directions above.
 */
export const LOW_STEPS = 10;

export function dirOf(bearing: number): number {
  return Math.floor((((bearing + 22.5) % 360) + 360) % 360 / 45) % DIRS;
}

/** Altitude bin, or null for positions that don't count: unknown altitude, or on the ground (reported as 0). */
export function altBinOf(altFt: number | null): number | null {
  if (altFt === null || altFt === 0) return null;
  return Math.min(Math.max(0, Math.floor(altFt / ALT_BIN_FT)), ALT_BINS - 1);
}
