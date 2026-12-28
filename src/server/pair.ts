// Two stations over the same span, for the Compare page's "Two stations" mode:
// hardware tests with two receivers side by side. Only the time both were
// recording counts, for both, so one being down or paused never shows as the
// other being better. The shared time is also split into a few chunks, so the
// page can tell a steady difference from one that wanders back and forth.

import type { CellRow, ReachRow } from "../collector/accumulator.ts";
import { distanceBearing, type LatLon } from "../collector/geo.ts";
import { reachFromCells, type History } from "./history.ts";

/** Chunks the shared time is split into, at most (fewer when there are fewer blocks). */
export const PAIR_CHUNKS = 8;
const BLOCK_S = 600;
const HOUR_S = 3600;

export interface PairSide {
  positions: number;
  cells: CellRow[];
  reach: ReachRow[];
}

export interface PairChunk {
  from: number;
  to: number;
  /** Seconds of shared recording in the chunk. */
  seconds: number;
  a: PairSide;
  b: PairSide;
}

export interface PairResult {
  from: number;
  to: number;
  blocksInWindow: number;
  /** 10-minute blocks both stations recorded (an hour kept without its blocks counts as six). */
  sharedBlocks: number;
  /** Blocks only one of them recorded: left out for both. */
  onlyA: number;
  onlyB: number;
  a: PairSide;
  b: PairSide;
  chunks: PairChunk[];
  /** How far apart the two receivers say they are, metres; null when either position isn't known. Never the positions themselves. */
  apartM: number | null;
}

/** A unit of shared time: one block, or one hour whose blocks are no longer kept. */
interface Unit {
  start: number;
  kind: "block" | "hour";
}

const unitSeconds = (u: Unit) => (u.kind === "block" ? BLOCK_S : HOUR_S);

/** Add parts together: counts add, the farthest is the larger. */
function merge(parts: { positions: number; cells: CellRow[]; maxKm: Map<number, number> }[]): PairSide {
  const acc = new Map<number, CellRow>();
  const maxKm = new Map<number, number>();
  let positions = 0;
  for (const p of parts) {
    positions += p.positions;
    for (const [k, v] of p.maxKm) maxKm.set(k, Math.max(maxKm.get(k) ?? 0, v));
    for (const c of p.cells) {
      const key = c.slice * 10_000 + c.ring;
      const m = acc.get(key);
      if (!m) {
        acc.set(key, { ...c, bandPositions: [...c.bandPositions] });
        continue;
      }
      m.positions += c.positions;
      m.uniqueAircraft = Math.max(m.uniqueAircraft, c.uniqueAircraft);
      if (c.minAltFt !== null && (m.minAltFt === null || c.minAltFt < m.minAltFt)) m.minAltFt = c.minAltFt;
      m.rssiSum += c.rssiSum;
      m.rssiCount += c.rssiCount;
      for (let i = 0; i < 3; i++) m.bandPositions[i] = m.bandPositions[i]! + c.bandPositions[i]!;
      m.aircraftSeconds += c.aircraftSeconds;
      m.messages += c.messages;
    }
  }
  const cells = [...acc.values()].sort((x, y) => x.slice - y.slice || x.ring - y.ring);
  return { positions, cells, reach: reachFromCells(cells, maxKm) };
}

/** Split units, in time order, into at most n runs of about equal time. */
export function splitEvenly(units: readonly Unit[], n: number): Unit[][] {
  const total = units.reduce((s, u) => s + unitSeconds(u), 0);
  const k = Math.min(n, units.length);
  const out: Unit[][] = [];
  if (k === 0) return out;
  let cur: Unit[] = [];
  let done = 0;
  for (let i = 0; i < units.length; i++) {
    const u = units[i]!;
    cur.push(u);
    done += unitSeconds(u);
    // Close a chunk once it reaches its share, keeping a unit for each chunk still to come.
    const left = units.length - i - 1;
    if (out.length < k - 1 && done >= (total * (out.length + 1)) / k && left >= k - 1 - out.length) {
      out.push(cur);
      cur = [];
    }
  }
  if (cur.length) out.push(cur);
  return out;
}

export function pair(a: History, b: History, from: number, to: number, positions: { a: LatLon | null; b: LatLon | null }): PairResult {
  const ra = a.recorded(from, to);
  const rb = b.recorded(from, to);
  const setA = new Set(ra.blocks);
  const setB = new Set(rb.blocks);
  const sharedBlocks = ra.blocks.filter((t) => setB.has(t));
  // Hours whose blocks are gone at both (older than the blocks are kept): compared hour by hour.
  const hasBlocks = (h: number, set: Set<number>) => {
    for (let t = h; t < h + HOUR_S; t += BLOCK_S) if (set.has(t)) return true;
    return false;
  };
  const hoursB = new Set(rb.hours);
  const sharedHours = ra.hours.filter((h) => hoursB.has(h) && !hasBlocks(h, setA) && !hasBlocks(h, setB));

  const units: Unit[] = [...sharedBlocks.map((start) => ({ start, kind: "block" as const })), ...sharedHours.map((start) => ({ start, kind: "hour" as const }))].sort(
    (x, y) => x.start - y.start,
  );

  const chunks: PairChunk[] = [];
  const partsA: ReturnType<History["over"]>[] = [];
  const partsB: ReturnType<History["over"]>[] = [];
  for (const run of splitEvenly(units, PAIR_CHUNKS)) {
    const blocks = run.filter((u) => u.kind === "block").map((u) => u.start);
    const hours = run.filter((u) => u.kind === "hour").map((u) => u.start);
    const pa = a.over(blocks, hours);
    const pb = b.over(blocks, hours);
    partsA.push(pa);
    partsB.push(pb);
    const last = run[run.length - 1]!;
    chunks.push({
      from: run[0]!.start,
      to: last.start + unitSeconds(last),
      seconds: run.reduce((s, u) => s + unitSeconds(u), 0),
      a: merge([pa]),
      b: merge([pb]),
    });
  }

  const apart = positions.a && positions.b ? distanceBearing(positions.a, positions.b).km * 1000 : null;
  return {
    from,
    to,
    blocksInWindow: Math.max(1, Math.round((to - from) / BLOCK_S)),
    sharedBlocks: sharedBlocks.length + sharedHours.length * 6,
    onlyA: ra.blocks.filter((t) => !setB.has(t)).length,
    onlyB: rb.blocks.filter((t) => !setA.has(t)).length,
    a: merge(partsA),
    b: merge(partsB),
    chunks,
    // To the nearest 10 m: enough to say "side by side" or not, and no more.
    apartM: apart === null ? null : Math.round(apart / 10) * 10,
  };
}
