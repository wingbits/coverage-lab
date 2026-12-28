// Sectors: the polar chart's cells grouped into a few large areas worth
// watching, eight compass directions by fixed distance bands, with their stats
// added up from the cells.
//
// Each direction is nine whole 5° slices, picked by where the slice's middle
// falls, so "N" covers 335° to 20°: 2.5° off true centre, because a slice
// can't be split. Bands are fixed in km, so a sector means the same area in
// any window and at any scale. Bands are the chart's range rings, at a fixed
// round step per unit (100 km, 50 NM, 50 mi), so the space between two drawn
// rings is one sector. A 10 km cell goes in the band its middle falls in (in
// NM and mi a ring can cross a cell, so totals near a ring are approximate).

import { RING_KM, SLICE_DEG } from "../../src/collector/grid.ts";
import type { CellRow, ReachRow } from "./api.ts";
import type { Band } from "./PolarChart.tsx";
import type { Metric } from "./scales.ts";
import { fromKm, type Unit } from "./units.ts";
import { MIN_AIRCRAFT_SECONDS } from "./scales.ts";

export const SECTOR_DIRS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;
/** Ring step in the unit, and km per unit. Bands run out to MAX_BANDS steps; the last is open-ended. */
const STEP: Record<Unit, { step: number; kmPer: number }> = {
  km: { step: 100, kmPer: 1 },
  nm: { step: 50, kmPer: 1.852 },
  mi: { step: 50, kmPer: 1.609344 },
};

/** The chart's range-ring step in the unit (100 km, 50 NM, 50 mi). */
export function ringStepOf(unit: Unit): number {
  return STEP[unit].step;
}
export const MAX_BANDS = 8;
export const SLICES_PER_DIR = 9;

/** "dir:band", e.g. "1:2" is NE, 200 to 300 km. */
export type SectorKey = `${number}:${number}`;

export const sectorKey = (dir: number, band: number): SectorKey => `${dir}:${band}`;
export function parseSector(k: SectorKey): { dir: number; band: number } {
  const [d, b] = k.split(":").map(Number);
  return { dir: d!, band: b! };
}

/** The direction a 5° slice belongs to. */
export function dirOfSlice(slice: number): number {
  return Math.floor((((slice * SLICE_DEG + SLICE_DEG / 2 + 22.5) % 360) + 360) % 360 / 45) % 8;
}

/** First slice of a direction: N starts at slice 67 (335°). */
export function firstSliceOf(dir: number): number {
  return (67 + dir * SLICES_PER_DIR) % 72;
}

export function bandCount(_unit: Unit): number {
  return MAX_BANDS;
}

export function bandOfKm(km: number, unit: Unit): number {
  const st = STEP[unit];
  return Math.min(MAX_BANDS - 1, Math.max(0, Math.floor(km / st.kmPer / st.step)));
}

/** Inner and outer edge, km; the outer one is null for the last band. */
export function bandEdges(band: number, unit: Unit): [number, number | null] {
  const st = STEP[unit];
  return [band * st.step * st.kmPer, band + 1 < MAX_BANDS ? (band + 1) * st.step * st.kmPer : null];
}

/** The band edges in the unit (round numbers): [inner, outer or null]. */
export function bandEdgesInUnit(band: number, unit: Unit): [number, number | null] {
  const st = STEP[unit];
  return [band * st.step, band + 1 < MAX_BANDS ? (band + 1) * st.step : null];
}

/** The band a 10 km cell is in: by its middle. */
export const bandOfRing = (ring: number, unit: Unit) => bandOfKm(ring * RING_KM + RING_KM / 2, unit);

export interface SectorStats {
  /** With the altitude filter applied. */
  positions: number;
  /** At all altitudes, for the position rate (aircraft-seconds aren't split by altitude). */
  allPositions: number;
  /** Share of every position in the window (with the same altitude filter), 0..1. */
  share: number;
  rssiSum: number;
  rssiCount: number;
  aircraftSeconds: number;
  messages: number;
  minAltFt: number | null;
  /** 10 km cells in the sector, counting only rings out to the farthest one with data in that band. */
  cellCount: number;
  /** Outer edge of the area with data, km: the band's edge, or for the last band the farthest ring heard. */
  outerKm: number;
  /** The middle of the 99.5% reach of the direction's nine slices, km; null without enough data. */
  reachKm: number | null;
}

export interface SectorSummary {
  total: number;
  sectors: Map<SectorKey, SectorStats>;
}

/** Add the cells (and reach) of a window up by sector. */
export function summarize(cells: CellRow[], reach: ReachRow[], band: Band, unit: Unit): SectorSummary {
  const sectors = new Map<SectorKey, SectorStats>();
  const maxRing = new Map<SectorKey, number>();
  let total = 0;
  for (const c of cells) {
    const k = sectorKey(dirOfSlice(c.slice), bandOfRing(c.ring, unit));
    let s = sectors.get(k);
    if (!s) {
      s = { positions: 0, allPositions: 0, outerKm: 0, share: 0, rssiSum: 0, rssiCount: 0, aircraftSeconds: 0, messages: 0, minAltFt: null, cellCount: 0, reachKm: null };
      sectors.set(k, s);
    }
    const n = band === -1 ? c.positions : c.bandPositions[band];
    s.positions += n;
    s.allPositions += c.positions;
    total += n;
    s.rssiSum += c.rssiSum;
    s.rssiCount += c.rssiCount;
    s.aircraftSeconds += c.aircraftSeconds;
    s.messages += c.messages;
    if (c.minAltFt !== null && (s.minAltFt === null || c.minAltFt < s.minAltFt)) s.minAltFt = c.minAltFt;
    maxRing.set(k, Math.max(maxRing.get(k) ?? 0, c.ring));
  }

  const reachByDir: number[][] = Array.from({ length: 8 }, () => []);
  for (const r of reach) if (r.band === band && r.positions > 0) reachByDir[dirOfSlice(r.slice)]!.push(r.p995Km);
  const dirReach = reachByDir.map((list) => (list.length >= 5 ? median(list) : null));

  for (const [k, s] of sectors) {
    const { dir, band: b } = parseSector(k);
    const [inner, outer] = bandEdges(b, unit);
    // Rings whose middle falls in the band.
    const firstRing = Math.ceil((inner - RING_KM / 2) / RING_KM);
    const lastRing = outer === null ? maxRing.get(k)! : Math.ceil((outer - RING_KM / 2) / RING_KM) - 1;
    s.cellCount = SLICES_PER_DIR * Math.max(1, lastRing - firstRing + 1);
    s.outerKm = (lastRing + 1) * RING_KM;
    s.share = total > 0 ? s.positions / total : 0;
    s.reachKm = dirReach[dir]!;
  }
  return { total, sectors };
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** The value a sector is colored by, on the same scale as one cell: positions are averaged per cell. */
export function sectorValue(s: SectorStats, metric: Metric): number | null {
  if (metric === "signal") return s.rssiCount > 0 ? s.rssiSum / s.rssiCount : null;
  if (metric === "rate") return s.aircraftSeconds >= MIN_AIRCRAFT_SECONDS ? Math.min(1, s.allPositions / s.aircraftSeconds) : null;
  if (metric === "messages") return s.aircraftSeconds >= MIN_AIRCRAFT_SECONDS ? s.messages / s.aircraftSeconds : null;
  if (metric === "lowest") return s.minAltFt === null ? null : -s.minAltFt;
  return s.positions > 0 ? s.positions / s.cellCount : null;
}
