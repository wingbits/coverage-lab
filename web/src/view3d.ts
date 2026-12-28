// The 3D view's arithmetic, apart from the drawing: which blocks to draw, each cell's floor,
// the color bins and the clear-view altitude.

import type { AltitudeResult, CellRow, LowResult } from "./api.ts";
import { ALT_BIN_FT } from "../../src/collector/grid.ts";

/**
 * floor: each 5° cell at its floor. layers: each 5° cell's 1,000 ft steps below 10,000 ft.
 * dirs: the altitude chart's counts, the 8 directions as 45° wedges by 10 km and 1,000 ft all the way up.
 */
export type Mode3D = "floor" | "layers" | "dirs";
export const MODES_3D: readonly Mode3D[] = ["floor", "layers", "dirs"];
/** The modes drawn from the 8 directions. */
export const byDirection = (m: Mode3D) => m === "dirs";
/** 5° cells in one of the 8 directions. */
const CELLS_PER_DIR = 9;

export const STEP_FT = 1000;
export const LOW_TOP_FT = 10_000;
/** The floor is the lowest step holding this share of a cell's positions below 10,000 ft. */
export const FLOOR_SHARE = 0.01;

/** Color bins, positions per hour: per hour so a 10-minute window and a week read alike. */
export const RATE_EDGES = [0, 0.5, 1, 2, 5, 10, 30];
export const RATE_LABELS = ["0", "0.5", "1", "2", "5", "10", "30+"];
export const rateBin = (perHour: number) => {
  let b = 0;
  for (let i = 0; i < RATE_EDGES.length; i++) if (perHour >= RATE_EDGES[i]!) b = i;
  return b;
};

/**
 * The lowest altitude, in feet, an aircraft can be at a distance and still be in line of sight of an
 * antenna this high, over smooth ground: the radio horizon (4/3 Earth), d = 4.12 (√h₁ + √h₂), km and m.
 * Coverage well above it in a direction means something there is in the way.
 */
export function clearViewFt(distKm: number, antennaM: number): number {
  const x = distKm / 4.12 - Math.sqrt(Math.max(0, antennaM));
  return x <= 0 ? 0 : (x * x) / 0.3048;
}

export interface Block {
  /** Bearings, degrees: a 5° slice, or one of the 8 directions (which starts before north for N). */
  a0: number;
  a1: number;
  /** One of the 8 directions, for dirs. */
  dir?: number;
  ring: number;
  /** Feet. */
  lo: number;
  hi: number;
  /** Positions in it. */
  n: number;
  /**
   * What it's colored by is n over this: 1 for one 5° cell (and 1,000 ft, in layers); for the taller and wider
   * blocks, how many 5° cells by 1,000 ft it stands for, so a big block isn't brighter for being big.
   */
  per: number;
  steps: number[] | undefined;
}

const slice5 = (slice: number) => ({ a0: slice * 5, a1: slice * 5 + 5 });

/** The lowest step holding FLOOR_SHARE of the steps' positions; null when there are none. */
export function floorStep(steps: readonly number[]): number | null {
  const total = steps.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const need = Math.max(1, total * FLOOR_SHARE);
  let sum = 0;
  for (let s = 0; s < steps.length; s++) {
    sum += steps[s]!;
    if (sum >= need) return s;
  }
  return steps.length - 1;
}

/** The blocks to draw: by cell for the floor, by cell and step for layers and all, by direction and 1,000 ft for dirs. */
export function blocksOf(cells: readonly CellRow[], low: LowResult | null, mode: Mode3D, alt?: AltitudeResult | null): Block[] {
  if (byDirection(mode)) {
    const out: Block[] = [];
    for (const c of alt?.cells ?? []) {
      if (c.positions <= 0) continue;
      const lo = c.altBin * ALT_BIN_FT;
      out.push({ a0: c.dir * 45 - 22.5, a1: c.dir * 45 + 22.5, dir: c.dir, ring: c.ring, lo, hi: lo + ALT_BIN_FT, n: c.positions, per: CELLS_PER_DIR, steps: undefined });
    }
    return out;
  }
  const steps = new Map<number, number[]>();
  for (const c of low?.cells ?? []) steps.set(c.slice * 100_000 + c.ring, c.steps);
  const out: Block[] = [];
  if (mode === "layers") {
    for (const c of low?.cells ?? []) {
      c.steps.forEach((n, s) => {
        if (n > 0) out.push({ ...slice5(c.slice), ring: c.ring, lo: s * STEP_FT, hi: (s + 1) * STEP_FT, n, per: 1, steps: c.steps });
      });
    }
    return out;
  }
  for (const c of cells) {
    const st = steps.get(c.slice * 100_000 + c.ring);
    const f = st ? floorStep(st) : null;
    // Without steps (nothing below 10,000 ft, or a period from before they were kept): the lowest heard.
    const lo = f !== null ? f * STEP_FT : c.minAltFt;
    if (lo === null || lo < 0) continue;
    out.push({ ...slice5(c.slice), ring: c.ring, lo, hi: lo + STEP_FT, n: c.positions, per: 1, steps: st });
  }
  return out;
}
