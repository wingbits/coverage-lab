// One closed period (a block, an hour or a day) as one compressed record:
// its cells, reach and altitude counts as columns of numbers, deflated with
// Node's zlib. About a quarter of the size of one row per cell, and quicker to
// read back, since a long window reads a few dozen records instead of tens of
// thousands of rows. Lossless: every value comes back exactly as it went in.
//
// Layout before compression, little-endian, each column contiguous and the
// widest first so every column is aligned for a typed-array view:
//
//   header   u32 × 4: format (FORMAT), cells n, reach m, altitude k
//   f64      cells rssiSum, aircraftSeconds; reach maxKm, p995Km
//   u32/i32  cells positions, uniqueAircraft, minAltFt (i32, NO_ALT = none),
//            rssiCount, band0, band1, band2, messages; reach positions; alt positions
//   u16      cells ring; alt ring
//   u8/i8    cells slice; reach slice, band (i8); alt dir, altBin
//
// Cells are sorted by slice then ring, reach by slice then band, altitude by
// dir, ring, bin: neighbouring values are alike, which compresses well.

import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { AltRow, CellRow, LowRow, ReachRow } from "../collector/accumulator.ts";
import { LOW_STEPS } from "../collector/grid.ts";

const FORMAT = 1;
const HEADER = 16;
const NO_ALT = -2147483648;
const LEVEL = 6;

/** What's stored for a period: its rows, in the same shapes the collector makes them. */
export interface PeriodData {
  cells: CellRow[];
  reach: ReachRow[];
  alt: AltRow[];
}

/** A stored period as columns: for adding many periods up without making a row object each. */
export interface PeriodColumns {
  n: number;
  m: number;
  k: number;
  rssiSum: Float64Array;
  aircraftSeconds: Float64Array;
  reachMax: Float64Array;
  reachP995: Float64Array;
  positions: Uint32Array;
  uniqueAircraft: Uint32Array;
  minAltFt: Int32Array;
  rssiCount: Uint32Array;
  band0: Uint32Array;
  band1: Uint32Array;
  band2: Uint32Array;
  messages: Uint32Array;
  reachPositions: Uint32Array;
  altPositions: Uint32Array;
  ring: Uint16Array;
  altRing: Uint16Array;
  slice: Uint8Array;
  reachSlice: Uint8Array;
  reachBand: Int8Array;
  altDir: Uint8Array;
  altBin: Uint8Array;
}

/** Byte length of each column group, in layout order. */
function sizes(n: number, m: number, k: number) {
  return { f64: (2 * n + 2 * m) * 8, u32: (8 * n + m + k) * 4, u16: (n + k) * 2, u8: n + 2 * m + 2 * k };
}

export function encodePeriod(p: PeriodData): Buffer {
  const cells = [...p.cells].sort((a, b) => a.slice - b.slice || a.ring - b.ring);
  const reach = [...p.reach].sort((a, b) => a.slice - b.slice || a.band - b.band);
  const alt = [...p.alt].sort((a, b) => a.dir - b.dir || a.ring - b.ring || a.altBin - b.altBin);
  const n = cells.length;
  const m = reach.length;
  const k = alt.length;
  const z = sizes(n, m, k);
  const buf = new ArrayBuffer(HEADER + z.f64 + z.u32 + z.u16 + z.u8);
  new Uint32Array(buf, 0, 4).set([FORMAT, n, m, k]);
  const c = views(buf, n, m, k);
  cells.forEach((x, i) => {
    c.rssiSum[i] = x.rssiSum;
    c.aircraftSeconds[i] = x.aircraftSeconds;
    c.positions[i] = x.positions;
    c.uniqueAircraft[i] = x.uniqueAircraft;
    c.minAltFt[i] = x.minAltFt === null ? NO_ALT : x.minAltFt;
    c.rssiCount[i] = x.rssiCount;
    c.band0[i] = x.bandPositions[0];
    c.band1[i] = x.bandPositions[1];
    c.band2[i] = x.bandPositions[2];
    c.messages[i] = x.messages;
    c.ring[i] = x.ring;
    c.slice[i] = x.slice;
  });
  reach.forEach((r, i) => {
    c.reachMax[i] = r.maxKm;
    c.reachP995[i] = r.p995Km;
    c.reachPositions[i] = r.positions;
    c.reachSlice[i] = r.slice;
    c.reachBand[i] = r.band;
  });
  alt.forEach((a, i) => {
    c.altPositions[i] = a.positions;
    c.altRing[i] = a.ring;
    c.altDir[i] = a.dir;
    c.altBin[i] = a.altBin;
  });
  return deflateRawSync(new Uint8Array(buf), { level: LEVEL });
}

export function decodeColumns(blob: Uint8Array): PeriodColumns {
  const raw = inflateRawSync(blob);
  // Typed-array views need their alignment: copy unless the buffer already starts on 8 bytes.
  const buf = raw.byteOffset % 8 === 0 ? raw.buffer : new Uint8Array(raw).buffer;
  const off = raw.byteOffset % 8 === 0 ? raw.byteOffset : 0;
  const [format, n, m, k] = new Uint32Array(buf, off, 4);
  if (format !== FORMAT) throw new Error(`unknown period format ${String(format)}`);
  const z = sizes(n!, m!, k!);
  if (raw.byteLength !== HEADER + z.f64 + z.u32 + z.u16 + z.u8) throw new Error("period record has the wrong length");
  return views(buf, n!, m!, k!, off);
}

function views(buf: ArrayBufferLike, n: number, m: number, k: number, base = 0): PeriodColumns {
  let o = base + HEADER;
  const f64 = (len: number) => {
    const a = new Float64Array(buf, o, len);
    o += len * 8;
    return a;
  };
  const u32 = (len: number) => {
    const a = new Uint32Array(buf, o, len);
    o += len * 4;
    return a;
  };
  const i32 = (len: number) => {
    const a = new Int32Array(buf, o, len);
    o += len * 4;
    return a;
  };
  const u16 = (len: number) => {
    const a = new Uint16Array(buf, o, len);
    o += len * 2;
    return a;
  };
  const u8 = (len: number) => {
    const a = new Uint8Array(buf, o, len);
    o += len;
    return a;
  };
  const i8 = (len: number) => {
    const a = new Int8Array(buf, o, len);
    o += len;
    return a;
  };
  // Order matters: it's the layout.
  const rssiSum = f64(n);
  const aircraftSeconds = f64(n);
  const reachMax = f64(m);
  const reachP995 = f64(m);
  const positions = u32(n);
  const uniqueAircraft = u32(n);
  const minAltFt = i32(n);
  const rssiCount = u32(n);
  const band0 = u32(n);
  const band1 = u32(n);
  const band2 = u32(n);
  const messages = u32(n);
  const reachPositions = u32(m);
  const altPositions = u32(k);
  const ring = u16(n);
  const altRing = u16(k);
  const slice = u8(n);
  const reachSlice = u8(m);
  const reachBand = i8(m);
  const altDir = u8(k);
  const altBin = u8(k);
  return {
    n,
    m,
    k,
    rssiSum,
    aircraftSeconds,
    reachMax,
    reachP995,
    positions,
    uniqueAircraft,
    minAltFt,
    rssiCount,
    band0,
    band1,
    band2,
    messages,
    reachPositions,
    altPositions,
    ring,
    altRing,
    slice,
    reachSlice,
    reachBand,
    altDir,
    altBin,
  };
}

/** A stored period as rows again. */
export function decodePeriod(blob: Uint8Array): PeriodData {
  const c = decodeColumns(blob);
  const cells: CellRow[] = [];
  for (let i = 0; i < c.n; i++) {
    cells.push({
      slice: c.slice[i]!,
      ring: c.ring[i]!,
      positions: c.positions[i]!,
      uniqueAircraft: c.uniqueAircraft[i]!,
      minAltFt: c.minAltFt[i] === NO_ALT ? null : c.minAltFt[i]!,
      rssiSum: c.rssiSum[i]!,
      rssiCount: c.rssiCount[i]!,
      bandPositions: [c.band0[i]!, c.band1[i]!, c.band2[i]!],
      aircraftSeconds: c.aircraftSeconds[i]!,
      messages: c.messages[i]!,
    });
  }
  return { cells, reach: reachRows(c), alt: altRows(c) };
}

export function reachRows(c: PeriodColumns): ReachRow[] {
  const out: ReachRow[] = [];
  for (let i = 0; i < c.m; i++) {
    out.push({ slice: c.reachSlice[i]!, band: c.reachBand[i]!, positions: c.reachPositions[i]!, maxKm: c.reachMax[i]!, p995Km: c.reachP995[i]! });
  }
  return out;
}

export function altRows(c: PeriodColumns): AltRow[] {
  const out: AltRow[] = [];
  for (let i = 0; i < c.k; i++) out.push({ dir: c.altDir[i]!, ring: c.altRing[i]!, altBin: c.altBin[i]!, positions: c.altPositions[i]! });
  return out;
}

/** True when the cell's lowest altitude is unknown, in columns. */
export const noAlt = (v: number) => v === NO_ALT;

/**
 * A period written twice (a restart part-way through it, in older versions):
 * counts add up; unique aircraft and reach can't be merged exactly, so the
 * larger is kept, a lower bound. The same rules the row tables used.
 */
export function mergePeriods(a: PeriodData, b: PeriodData): PeriodData {
  const cells = new Map<number, CellRow>();
  for (const x of [...a.cells, ...b.cells]) {
    const key = x.slice * 100_000 + x.ring;
    const c = cells.get(key);
    if (!c) {
      cells.set(key, { ...x, bandPositions: [...x.bandPositions] });
      continue;
    }
    c.positions += x.positions;
    c.uniqueAircraft = Math.max(c.uniqueAircraft, x.uniqueAircraft);
    if (x.minAltFt !== null && (c.minAltFt === null || x.minAltFt < c.minAltFt)) c.minAltFt = x.minAltFt;
    c.rssiSum += x.rssiSum;
    c.rssiCount += x.rssiCount;
    for (let i = 0; i < 3; i++) c.bandPositions[i] = c.bandPositions[i]! + x.bandPositions[i]!;
    c.aircraftSeconds += x.aircraftSeconds;
    c.messages += x.messages;
  }
  const reach = new Map<number, ReachRow>();
  for (const r of [...a.reach, ...b.reach]) {
    const key = r.slice * 10 + (r.band + 1);
    const m = reach.get(key);
    if (!m) reach.set(key, { ...r });
    else {
      m.positions += r.positions;
      m.maxKm = Math.max(m.maxKm, r.maxKm);
      m.p995Km = Math.max(m.p995Km, r.p995Km);
    }
  }
  const alt = new Map<number, AltRow>();
  for (const x of [...a.alt, ...b.alt]) {
    const key = (x.dir * 100_000 + x.ring) * 100 + x.altBin;
    const m = alt.get(key);
    if (!m) alt.set(key, { ...x });
    else m.positions += x.positions;
  }
  return { cells: [...cells.values()], reach: [...reach.values()], alt: [...alt.values()] };
}

// --- Low-altitude steps -------------------------------------------------------
//
// A period's low-altitude steps (LowRow: a cell's airborne positions below 10,000 ft by 1,000 ft)
// are a record of their own, in their own table, so the pages that don't use them never read or
// unpack them. Only cells with any are kept. Layout before compression, little-endian:
//
//   header   u32 × 2: format (LOW_FORMAT), cells n
//   u32      step 0 of every cell, then step 1, ..., step 9 (LOW_STEPS columns of n)
//   u16      ring
//   u8       slice
//
// Cells sorted by slice then ring, as in the period's record.

const LOW_FORMAT = 1;
const LOW_HEADER = 8;

/** A period's steps as columns: step s of cell i is steps[s * n + i]. */
export interface LowColumns {
  n: number;
  steps: Uint32Array;
  ring: Uint16Array;
  slice: Uint8Array;
}

export function encodeLow(rows: readonly LowRow[]): Buffer {
  const cells = [...rows].sort((a, b) => a.slice - b.slice || a.ring - b.ring);
  const n = cells.length;
  const buf = new ArrayBuffer(LOW_HEADER + LOW_STEPS * n * 4 + n * 2 + n);
  new Uint32Array(buf, 0, 2).set([LOW_FORMAT, n]);
  const c = lowViews(buf, n);
  cells.forEach((x, i) => {
    if (x.steps.length !== LOW_STEPS) throw new Error(`a cell has ${x.steps.length} low-altitude steps, not ${LOW_STEPS}`);
    for (let s = 0; s < LOW_STEPS; s++) c.steps[s * n + i] = x.steps[s]!;
    c.ring[i] = x.ring;
    c.slice[i] = x.slice;
  });
  return deflateRawSync(new Uint8Array(buf), { level: LEVEL });
}

export function decodeLowColumns(blob: Uint8Array): LowColumns {
  const raw = inflateRawSync(blob);
  if (raw.length < LOW_HEADER) throw new Error("low-altitude record is the wrong length");
  // Copied into a fresh buffer: inflate's may not start on a 4-byte boundary.
  const buf = new ArrayBuffer(raw.length);
  new Uint8Array(buf).set(raw);
  const [format, n] = new Uint32Array(buf, 0, 2) as unknown as [number, number];
  if (format !== LOW_FORMAT) throw new Error(`unknown low-altitude record format ${format}`);
  if (buf.byteLength !== LOW_HEADER + LOW_STEPS * n * 4 + n * 2 + n) throw new Error("low-altitude record is the wrong length");
  return lowViews(buf, n);
}

function lowViews(buf: ArrayBufferLike, n: number): LowColumns {
  let at = LOW_HEADER;
  const steps = new Uint32Array(buf, at, LOW_STEPS * n);
  at += LOW_STEPS * n * 4;
  const ring = new Uint16Array(buf, at, n);
  at += n * 2;
  const slice = new Uint8Array(buf, at, n);
  return { n, steps, ring, slice };
}

export function decodeLow(blob: Uint8Array): LowRow[] {
  const c = decodeLowColumns(blob);
  const out: LowRow[] = [];
  for (let i = 0; i < c.n; i++) out.push({ slice: c.slice[i]!, ring: c.ring[i]!, steps: Array.from({ length: LOW_STEPS }, (_, s) => c.steps[s * c.n + i]!) });
  return out;
}

/** Steps of the same period written twice: they add up. */
export function mergeLow(a: readonly LowRow[], b: readonly LowRow[]): LowRow[] {
  const out = new Map<number, LowRow>();
  for (const x of [...a, ...b]) {
    const key = x.slice * 100_000 + x.ring;
    const m = out.get(key);
    if (!m) out.set(key, { ...x, steps: [...x.steps] });
    else x.steps.forEach((v, s) => (m.steps[s] = m.steps[s]! + v));
  }
  return [...out.values()].sort((p, q) => p.slice - q.slice || p.ring - q.ring);
}
