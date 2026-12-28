// Running totals for one period (a 10-minute block, an hour or a day).
//
// Raw positions are never kept. Reach uses a distance histogram per slice,
// so the 99.5% reach can be read off at the end; hourly and daily reach and
// unique aircraft come from their own accumulators rather than being added
// up from blocks, because neither can be summed.

import { LOW_STEPS, REACH_BIN_KM, REACH_BINS, REACH_GROUPS as GROUPS, SLICES, altBinOf, bandOf, dirOf, reachBins, ringOf, sliceOf } from "./grid.ts";
import type { Position, Presence } from "./positions.ts";


/** Reach group: 0 = all altitudes, 1..3 = altitude band 0..2. */

interface Cell {
  positions: number;
  aircraft: Set<number>;
  minAltFt: number | null;
  rssiSum: number;
  rssiCount: number;
  bandPositions: [number, number, number];
  aircraftSeconds: number;
  messages: number;
}

export interface CellRow {
  slice: number;
  ring: number;
  positions: number;
  uniqueAircraft: number;
  minAltFt: number | null;
  rssiSum: number;
  rssiCount: number;
  bandPositions: [number, number, number];
  /** Seconds aircraft spent in this cell (by last known position), for position and message rates. */
  aircraftSeconds: number;
  /** Messages decoded from those aircraft meanwhile. */
  messages: number;
}

export interface ReachRow {
  slice: number;
  /** -1 = all altitudes, 0..2 = altitude band. */
  band: number;
  positions: number;
  maxKm: number;
  p995Km: number;
}

/** Airborne positions by direction, distance ring and 1,000 ft altitude bin. */
export interface AltRow {
  dir: number;
  ring: number;
  altBin: number;
  positions: number;
}

/** One cell's airborne positions below 10,000 ft, by 1,000 ft step (LOW_STEPS of them). Only cells that have any. */
export interface LowRow {
  slice: number;
  ring: number;
  steps: number[];
}

export interface PeriodSnapshot {
  start: number;
  end: number;
  positions: number;
  uniqueAircraft: number;
  cells: CellRow[];
  reach: ReachRow[];
  altHist?: AltRow[];
  /** Absent when the steps weren't counted for all of the period. */
  low?: LowRow[];
}

const altKey = (dir: number, ring: number, altBin: number) => (dir * 100_000 + ring) * 100 + altBin;

/**
 * Everything an Accumulator holds, as plain data, so an unfinished period can
 * be saved and carried on with after a restart. Sparse arrays are flat
 * [index, value, index, value, ...] lists.
 */
export interface AccumulatorState {
  start: number;
  end: number;
  positions: number;
  aircraft: number[];
  /** [key, positions, aircraft[], minAltFt, rssiSum, rssiCount, band0, band1, band2, aircraftSeconds, messages] */
  cells: [number, number, number[], number | null, number, number, number, number, number, number, number][];
  hist: number[];
  reachCount: number[];
  reachMax: number[];
  alt: number[];
  /** [cell key, step 0, ..., step 9, cell key, ...]; absent in checkpoints from before the steps. */
  low?: number[];
  /** False when the steps don't cover the whole period (it was under way when they started being counted). */
  lowComplete?: boolean;
}

function sparse(a: ArrayLike<number>): number[] {
  const out: number[] = [];
  for (let i = 0; i < a.length; i++) if (a[i] !== 0) out.push(i, a[i]!);
  return out;
}

function unsparse(flat: number[], into: Uint32Array | Float64Array): void {
  for (let i = 0; i + 1 < flat.length; i += 2) into[flat[i]!] = flat[i + 1]!;
}

export class Accumulator {
  private cells = new Map<number, Cell>();
  private aircraft = new Set<number>();
  private positions = 0;
  private hist = new Uint32Array(SLICES * GROUPS * REACH_BINS);
  private reachCount = new Uint32Array(SLICES * GROUPS);
  private reachMax = new Float64Array(SLICES * GROUPS);
  private alt = new Map<number, number>();
  /** By cell key (as cells). */
  private low = new Map<number, Uint32Array>();
  /** False when carried on from a checkpoint saved before steps were counted: they'd cover only part of the period. */
  private lowComplete = true;

  readonly start: number;
  readonly end: number;

  constructor(start: number, end: number) {
    this.start = start;
    this.end = end;
  }

  add(p: Position): void {
    const slice = sliceOf(p.bearing);
    const ring = ringOf(p.distKm);
    const band = bandOf(p.altFt);

    this.positions++;
    this.aircraft.add(p.addr);

    const cell = this.cell(slice, ring);
    cell.positions++;
    cell.aircraft.add(p.addr);
    if (p.altFt !== null && (cell.minAltFt === null || p.altFt < cell.minAltFt)) cell.minAltFt = p.altFt;
    if (p.rssi !== null) {
      cell.rssiSum += p.rssi;
      cell.rssiCount++;
    }
    if (band !== null) cell.bandPositions[band]!++;

    const bin = Math.min(Math.floor(p.distKm / REACH_BIN_KM), REACH_BINS - 1);
    this.addReach(slice, 0, bin, p.distKm);
    if (band !== null) this.addReach(slice, 1 + band, bin, p.distKm);

    const altBin = altBinOf(p.altFt);
    if (altBin !== null) {
      const k = altKey(dirOf(p.bearing), ring, altBin);
      this.alt.set(k, (this.alt.get(k) ?? 0) + 1);
      if (altBin < LOW_STEPS) {
        const ck = slice * 10_000 + ring;
        let steps = this.low.get(ck);
        if (!steps) this.low.set(ck, (steps = new Uint32Array(LOW_STEPS)));
        steps[altBin]!++;
      }
    }
  }

  /** An aircraft's time in a cell since the previous poll, and the messages decoded meanwhile. */
  addPresence(p: Presence): void {
    const cell = this.cell(sliceOf(p.bearing), ringOf(p.distKm));
    cell.aircraftSeconds += p.seconds;
    cell.messages += p.messages;
  }

  private cell(slice: number, ring: number): Cell {
    const key = slice * 10_000 + ring;
    let cell = this.cells.get(key);
    if (!cell) {
      cell = { positions: 0, aircraft: new Set(), minAltFt: null, rssiSum: 0, rssiCount: 0, bandPositions: [0, 0, 0], aircraftSeconds: 0, messages: 0 };
      this.cells.set(key, cell);
    }
    return cell;
  }

  private addReach(slice: number, group: number, bin: number, distKm: number): void {
    const g = slice * GROUPS + group;
    this.hist[g * REACH_BINS + bin]!++;
    this.reachCount[g]!++;
    if (distKm > this.reachMax[g]!) this.reachMax[g] = distKm;
  }

  /** The distance that REACH_PERCENTILE of positions in this slice and group are within. */
  private percentile(g: number): number {
    const { p995Bin } = reachBins(this.hist, g * REACH_BINS, this.reachCount[g]!);
    return p995Bin < 0 ? this.reachMax[g]! : Math.min((p995Bin + 1) * REACH_BIN_KM, this.reachMax[g]!);
  }

  toState(): AccumulatorState {
    return {
      start: this.start,
      end: this.end,
      positions: this.positions,
      aircraft: [...this.aircraft],
      cells: [...this.cells].map(([k, c]) => [
        k,
        c.positions,
        [...c.aircraft],
        c.minAltFt,
        c.rssiSum,
        c.rssiCount,
        c.bandPositions[0],
        c.bandPositions[1],
        c.bandPositions[2],
        c.aircraftSeconds,
        c.messages,
      ]),
      hist: sparse(this.hist),
      reachCount: sparse(this.reachCount),
      reachMax: sparse(this.reachMax),
      alt: [...this.alt].flat(),
      low: [...this.low].flatMap(([k, s]) => [k, ...s]),
      lowComplete: this.lowComplete,
    };
  }

  static fromState(s: AccumulatorState): Accumulator {
    const acc = new Accumulator(s.start, s.end);
    acc.positions = s.positions;
    acc.aircraft = new Set(s.aircraft);
    for (const [k, positions, aircraft, minAltFt, rssiSum, rssiCount, b0, b1, b2, aircraftSeconds, messages] of s.cells) {
      acc.cells.set(k, { positions, aircraft: new Set(aircraft), minAltFt, rssiSum, rssiCount, bandPositions: [b0, b1, b2], aircraftSeconds, messages });
    }
    unsparse(s.hist, acc.hist);
    unsparse(s.reachCount, acc.reachCount);
    unsparse(s.reachMax, acc.reachMax);
    for (let i = 0; i + 1 < s.alt.length; i += 2) acc.alt.set(s.alt[i]!, s.alt[i + 1]!);
    acc.lowComplete = s.low !== undefined && s.lowComplete !== false;
    const low = s.low ?? [];
    for (let i = 0; i + LOW_STEPS < low.length; i += LOW_STEPS + 1) acc.low.set(low[i]!, Uint32Array.from(low.slice(i + 1, i + 1 + LOW_STEPS)));
    return acc;
  }

  snapshot(): PeriodSnapshot {
    const cells: CellRow[] = [];
    for (const [key, c] of this.cells) {
      cells.push({
        slice: Math.floor(key / 10_000),
        ring: key % 10_000,
        positions: c.positions,
        uniqueAircraft: c.aircraft.size,
        minAltFt: c.minAltFt,
        rssiSum: c.rssiSum,
        rssiCount: c.rssiCount,
        bandPositions: [...c.bandPositions],
        aircraftSeconds: c.aircraftSeconds,
        messages: c.messages,
      });
    }
    cells.sort((a, b) => a.slice - b.slice || a.ring - b.ring);

    const reach: ReachRow[] = [];
    for (let slice = 0; slice < SLICES; slice++) {
      for (let group = 0; group < GROUPS; group++) {
        const g = slice * GROUPS + group;
        if (this.reachCount[g] === 0) continue;
        reach.push({
          slice,
          band: group - 1,
          positions: this.reachCount[g]!,
          maxKm: this.reachMax[g]!,
          p995Km: this.percentile(g),
        });
      }
    }

    return {
      start: this.start,
      end: this.end,
      positions: this.positions,
      uniqueAircraft: this.aircraft.size,
      cells,
      reach,
      altHist: this.altRows(),
      // Left out when they don't cover the whole period, so they're never taken for all of it.
      low: this.lowComplete ? this.lowRows() : undefined,
    };
  }

  /** Low-altitude steps of the cells that have any, sorted as cells. */
  lowRows(): LowRow[] {
    return [...this.low]
      .map(([k, s]) => ({ slice: Math.floor(k / 10_000), ring: k % 10_000, steps: [...s] }))
      .sort((a, b) => a.slice - b.slice || a.ring - b.ring);
  }

  /** Airborne positions by direction, ring and altitude bin, so far. */
  altRows(): AltRow[] {
    return [...this.alt]
      .map(([k, positions]) => ({ dir: Math.floor(k / 10_000_000), ring: Math.floor(k / 100) % 100_000, altBin: k % 100, positions }))
      .sort((a, b) => a.dir - b.dir || a.ring - b.ring || a.altBin - b.altBin);
  }
}
