// The Compare page's sums: where the Before and After windows go, the numbers
// compared, and whether a difference is bigger than the numbers move by
// themselves when nothing changed.
//
// "Nothing changed" is measured on a reference window: Before moved earlier by
// the same distance After is from Before. With Before the day before, that's the
// day before that; with Before just before the change, it's the window before
// it. How much Before differs from the reference is how much the numbers move
// on their own over that distance; a change no bigger than that (or than a small
// floor per measure, since one reference is only a rough guide) isn't called
// better or worse.

import type { CellRow, ReachRow, StatsPoint } from "./api.ts";
import type { Band } from "./PolarChart.tsx";
import { dirOfSlice } from "./sectors.ts";
import { BLOCK_S, DAY_S, type Span } from "./time.ts";

export type BeforeMode = "day" | "just" | "week" | "chosen";

export interface CompareSpec {
  /** When the change happened, epoch seconds. */
  at: number;
  /** Length of both windows, seconds. */
  len: number;
  /** Time skipped after the change before After starts, seconds. */
  gap: number;
  before: BeforeMode;
  /** Before's start, for "chosen". */
  beforeFrom?: number | null;
  /** After's start when moved by hand; otherwise the change plus the gap. */
  afterFrom?: number | null;
}

export interface CompareWindows {
  before: Span;
  after: Span;
  /** Before moved earlier by as much as After is from Before: the "nothing changed" reference. */
  reference: Span;
}

const up = (t: number) => Math.ceil(t / BLOCK_S) * BLOCK_S;
const down = (t: number) => Math.floor(t / BLOCK_S) * BLOCK_S;
const near = (t: number) => Math.round(t / BLOCK_S) * BLOCK_S;

/** Place the windows on 10-minute blocks (what's stored), After never starting before the change. */
export function placeWindows(s: CompareSpec): CompareWindows {
  const afterFrom = s.afterFrom != null ? near(s.afterFrom) : up(s.at + s.gap);
  const after = { from: afterFrom, to: afterFrom + s.len };
  let beforeFrom: number;
  if (s.before === "day") beforeFrom = afterFrom - DAY_S;
  else if (s.before === "week") beforeFrom = afterFrom - 7 * DAY_S;
  else if (s.before === "just") beforeFrom = down(s.at) - s.len;
  else beforeFrom = near(s.beforeFrom ?? afterFrom - DAY_S);
  const before = { from: beforeFrom, to: beforeFrom + s.len };
  // When Before is chosen after After, the reference goes earlier still, not between them.
  const shift = Math.max(s.len, Math.abs(after.from - before.from));
  const refFrom = Math.min(before.from, after.from) - shift;
  return { before, after, reference: { from: refFrom, to: refFrom + s.len } };
}

/** Problems with a placement worth saying. */
export function placementNotes(w: CompareWindows, at: number, now: number): string[] {
  const out: string[] = [];
  if (w.before.to > at && w.before.from < at + 1) out.push("Before includes the change itself.");
  if (w.after.from < at) out.push("After starts before the change.");
  if (w.before.from < w.after.to && w.after.from < w.before.to) out.push("Before and After overlap.");
  if (w.after.to > now) out.push("After runs past now: it's still filling.");
  if (w.before.to > now) out.push("Before runs past now.");
  return out;
}

// ---- The numbers compared ----

/** What one window adds up to, for the whole station or one direction or sector. */
export interface Totals {
  /** With the altitude filter applied. */
  positions: number;
  /** At all altitudes, for the position rate (aircraft-seconds aren't split by altitude). */
  allPositions: number;
  aircraftSeconds: number;
  messages: number;
  rssiSum: number;
  rssiCount: number;
  /** All positions in the window (same altitude filter), for share. */
  windowPositions: number;
  /** The middle of the 99.5% reach of the slices with enough data, km. */
  reachKm: number | null;
  farthestKm: number | null;
  /** Seconds of the window with data. */
  seconds: number;
}

/** A slice's reach counts once it has this many positions. */
const REACH_MIN_POSITIONS = 20;

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Add up cells and reach, for the slices `keep` accepts (all by default). */
export function totals(cells: CellRow[], reach: ReachRow[], band: Band, seconds: number, keep: (slice: number, ring: number) => boolean = () => true): Totals {
  let positions = 0;
  let allPositions = 0;
  let windowPositions = 0;
  let aircraftSeconds = 0;
  let messages = 0;
  let rssiSum = 0;
  let rssiCount = 0;
  for (const c of cells) {
    const n = band === -1 ? c.positions : c.bandPositions[band];
    windowPositions += n;
    if (!keep(c.slice, c.ring)) continue;
    positions += n;
    allPositions += c.positions;
    aircraftSeconds += c.aircraftSeconds;
    messages += c.messages;
    rssiSum += c.rssiSum;
    rssiCount += c.rssiCount;
  }
  const reaches: number[] = [];
  let farthestKm: number | null = null;
  for (const r of reach) {
    if (r.band !== band || !keep(r.slice, -1)) continue;
    if (r.positions >= REACH_MIN_POSITIONS) reaches.push(r.p995Km);
    if (r.positions > 0) farthestKm = Math.max(farthestKm ?? 0, r.maxKm);
  }
  return { positions, allPositions, aircraftSeconds, messages, rssiSum, rssiCount, windowPositions, reachKm: median(reaches), farthestKm, seconds };
}

/** Totals for each of the eight directions. */
export function byDirection(cells: CellRow[], reach: ReachRow[], band: Band, seconds: number): Totals[] {
  return Array.from({ length: 8 }, (_, d) => totals(cells, reach, band, seconds, (slice) => dirOfSlice(slice) === d));
}

/** Receiver stats over a window: averages, and the strong-signal share. */
export interface Receiver {
  gainDb: number | null;
  signalDbfs: number | null;
  noiseDbfs: number | null;
  strongShare: number | null;
}

export function receiver(stats: StatsPoint[], span: Span): Receiver {
  const inside = stats.filter((p) => p.time >= span.from && p.time < span.to);
  const avg = (f: (p: StatsPoint) => number | null) => {
    const v = inside.map(f).filter((x): x is number => x !== null);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };
  let strong = 0;
  let valid = 0;
  for (const p of inside) {
    if (p.strongSignals !== null && p.messagesValid) {
      strong += p.strongSignals;
      valid += p.messagesValid;
    }
  }
  return { gainDb: avg((p) => p.gainDb), signalDbfs: avg((p) => p.signalDbfs), noiseDbfs: avg((p) => p.noiseDbfs), strongShare: valid > 0 ? strong / valid : null };
}

// ---- Judging a difference ----

export interface Measure<T> {
  key: string;
  label: string;
  /** What the number is, from a window's totals. */
  value: (t: T) => number | null;
  /** Which way is better; null when neither is (gain, noise, signal): then it says higher or lower. */
  better: "up" | "down" | null;
  /** Compared as a ratio (positions, reach) rather than a difference (dB, percentage points). */
  relative: boolean;
  /** A change at most this big is never called a change: a share for relative measures, else in the value's own units. */
  floor: number;
  /** Enough data in this window to judge it. */
  enough: (t: T) => boolean;
}

export type Verdict =
  | { kind: "better" | "worse" | "higher" | "lower"; amount: number }
  | { kind: "same"; amount: number }
  | { kind: "thin" }
  | { kind: "none" };

/** The difference from a to b: a ratio less one when relative, else b − a. */
export function diff(a: number, b: number, relative: boolean): number | null {
  if (!relative) return b - a;
  if (a === 0) return null;
  return (b - a) / Math.abs(a);
}

/**
 * Before against After, with the reference window (when there's one with data)
 * for how much the number moves when nothing changed.
 */
export function judge<T>(m: Measure<T>, before: T, after: T, reference: T | null): Verdict {
  const b = m.value(before);
  const a = m.value(after);
  if (b === null || a === null) return { kind: "none" };
  if (!m.enough(before) || !m.enough(after)) return { kind: "thin" };
  const change = diff(b, a, m.relative);
  if (change === null) return { kind: "none" };
  let noise = 0;
  if (reference !== null && m.enough(reference)) {
    const r = m.value(reference);
    const d = r === null ? null : diff(r, b, m.relative);
    if (d !== null) noise = Math.abs(d);
  }
  if (Math.abs(change) <= Math.max(noise, m.floor)) return { kind: "same", amount: change };
  const up = change > 0;
  if (m.better === null) return { kind: up ? "higher" : "lower", amount: change };
  return { kind: up === (m.better === "up") ? "better" : "worse", amount: change };
}

/** Two-sided 95% Student's t, by degrees of freedom from 1. */
const T95 = [12.71, 4.3, 3.18, 2.78, 2.57, 2.45, 2.36, 2.31, 2.26, 2.23, 2.2, 2.18];

/**
 * Two stations over the same time (B against A). Traffic is the same for both,
 * so what wanders is the difference itself: it's worked out for each chunk of
 * the shared time, and the whole window's difference counts only when it's
 * clearly away from zero given how much those chunk differences spread (a t
 * test, 95%), and bigger than the measure's floor. With fewer than three
 * chunks, the floor alone.
 */
export function judgePair<T>(m: Measure<T>, a: T, b: T, chunks: readonly { a: T; b: T }[]): Verdict {
  const va = m.value(a);
  const vb = m.value(b);
  if (va === null || vb === null) return { kind: "none" };
  if (!m.enough(a) || !m.enough(b)) return { kind: "thin" };
  const change = diff(va, vb, m.relative);
  if (change === null) return { kind: "none" };
  const ds: number[] = [];
  for (const c of chunks) {
    const x = m.value(c.a);
    const y = m.value(c.b);
    const d = x === null || y === null ? null : diff(x, y, m.relative);
    if (d !== null && Number.isFinite(d)) ds.push(d);
  }
  let margin = 0;
  if (ds.length >= 3) {
    const mean = ds.reduce((s, d) => s + d, 0) / ds.length;
    const sd = Math.sqrt(ds.reduce((s, d) => s + (d - mean) ** 2, 0) / (ds.length - 1));
    margin = T95[Math.min(ds.length - 2, T95.length - 1)]! * (sd / Math.sqrt(ds.length));
  }
  if (Math.abs(change) <= Math.max(margin, m.floor)) return { kind: "same", amount: change };
  const up = change > 0;
  if (m.better === null) return { kind: up ? "higher" : "lower", amount: change };
  return { kind: up === (m.better === "up") ? "better" : "worse", amount: change };
}

/** Where the pair's window goes: ending at `end` (or the last whole block), `len` long. */
export function placePair(len: number, end: number | null, now: number): Span {
  const to = end !== null ? near(end) : down(now);
  return { from: to - len, to };
}

// The measures, for the whole station and for a direction or sector.

const ENOUGH_POSITIONS = 200;
const ENOUGH_AREA_POSITIONS = 100;
/** Five minutes of one aircraft in view. */
const ENOUGH_AIRCRAFT_SECONDS = 300;

const perMinute = (t: Totals) => (t.seconds > 0 ? (t.positions / t.seconds) * 60 : null);
const rate = (t: Totals) => (t.aircraftSeconds > 0 ? Math.min(1, t.allPositions / t.aircraftSeconds) : null);
const msgRate = (t: Totals) => (t.aircraftSeconds > 0 ? t.messages / t.aircraftSeconds : null);
const signal = (t: Totals) => (t.rssiCount > 0 ? t.rssiSum / t.rssiCount : null);
const share = (t: Totals) => (t.windowPositions > 0 ? t.positions / t.windowPositions : null);
const inRange = (t: Totals) => (t.seconds > 0 ? t.aircraftSeconds / t.seconds : null);

const bigEnough = (n: number) => (t: Totals) => t.positions >= n;
const timeEnough = (t: Totals) => t.aircraftSeconds >= ENOUGH_AIRCRAFT_SECONDS;

export const STATION_MEASURES: Measure<Totals>[] = [
  { key: "inRange", label: "Aircraft in range, on average", value: inRange, better: null, relative: true, floor: 0.1, enough: timeEnough },
  { key: "perMinute", label: "Positions per minute", value: perMinute, better: "up", relative: true, floor: 0.1, enough: bigEnough(ENOUGH_POSITIONS) },
  { key: "rate", label: "Position rate", value: rate, better: "up", relative: false, floor: 0.02, enough: timeEnough },
  { key: "messages", label: "Messages per aircraft per second", value: msgRate, better: "up", relative: true, floor: 0.05, enough: timeEnough },
  { key: "signal", label: "Signal of positions", value: signal, better: null, relative: false, floor: 0.5, enough: bigEnough(ENOUGH_POSITIONS) },
  { key: "reach", label: "99.5% reach, middle of all directions", value: (t) => t.reachKm, better: "up", relative: true, floor: 0.03, enough: bigEnough(ENOUGH_POSITIONS) },
  { key: "farthest", label: "Farthest", value: (t) => t.farthestKm, better: "up", relative: true, floor: 0.05, enough: bigEnough(ENOUGH_POSITIONS) },
];

export const AREA_MEASURES: Measure<Totals>[] = [
  { key: "share", label: "Share of all", value: share, better: "up", relative: false, floor: 0.01, enough: bigEnough(ENOUGH_AREA_POSITIONS) },
  { key: "rate", label: "Position rate", value: rate, better: "up", relative: false, floor: 0.02, enough: timeEnough },
  { key: "signal", label: "Avg signal", value: signal, better: null, relative: false, floor: 0.5, enough: bigEnough(ENOUGH_AREA_POSITIONS) },
  { key: "reach", label: "99.5% reach", value: (t) => t.reachKm, better: "up", relative: true, floor: 0.03, enough: bigEnough(ENOUGH_AREA_POSITIONS) },
];

const has = (v: number | null) => v !== null;
export const RECEIVER_MEASURES: Measure<Receiver>[] = [
  { key: "gain", label: "Gain", value: (r) => r.gainDb, better: null, relative: false, floor: 0.05, enough: (r) => has(r.gainDb) },
  { key: "noise", label: "Noise", value: (r) => r.noiseDbfs, better: null, relative: false, floor: 0.5, enough: (r) => has(r.noiseDbfs) },
  { key: "rsignal", label: "Signal, all messages", value: (r) => r.signalDbfs, better: null, relative: false, floor: 0.5, enough: (r) => has(r.signalDbfs) },
  { key: "strong", label: "Strong signals", value: (r) => r.strongShare, better: null, relative: false, floor: 0.005, enough: (r) => has(r.strongShare) },
];
