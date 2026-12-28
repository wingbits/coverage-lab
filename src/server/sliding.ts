// Rolling windows for the Live page (10, 30 and 60 minutes), kept up to date
// as positions arrive and age out, so reading one costs the same however long
// it is. Positions are held compactly (about 28 bytes each) rather than as
// objects, which matters for an hour of a busy station on a Pi.
//
// Everything here can be subtracted again: counts, histograms, and reference
// counts for unique aircraft and lowest altitude. The farthest position comes
// from the highest non-empty 0.5 km histogram bin (its bottom edge), so it's
// exact to 0.5 km and never more than was seen.

import type { CellRow, ReachRow } from "../collector/accumulator.ts";
import { REACH_BIN_KM, REACH_BINS, REACH_GROUPS as GROUPS, SLICES, bandOf, reachBins, ringOf, sliceOf } from "../collector/grid.ts";
import type { Position, Presence } from "../collector/positions.ts";

const NO_ALT = -2147483648;
/** Lowest altitude is kept to the nearest 100 ft. */
const ALT_BIN_FT = 100;

/** A growable ring of fixed-size records, addressed by an ever-increasing sequence number. */
class Ring<F extends string> {
  private cap = 4096;
  private start = 0; // sequence number of the oldest record kept
  private end = 0; // one past the newest
  private head = 0; // where `start` sits in the arrays
  readonly cols: Record<F, Float64Array | Float32Array | Uint32Array | Int32Array>;
  private readonly make: (cap: number) => Record<F, Float64Array | Float32Array | Uint32Array | Int32Array>;

  constructor(make: (cap: number) => Record<F, Float64Array | Float32Array | Uint32Array | Int32Array>) {
    this.make = make;
    this.cols = make(this.cap);
  }

  get first(): number {
    return this.start;
  }
  get next(): number {
    return this.end;
  }

  /** Array index of a sequence number. */
  at(seq: number): number {
    return (this.head + (seq - this.start)) % this.cap;
  }

  /** Makes room for one more record and returns its array index. */
  push(): number {
    if (this.end - this.start === this.cap) this.grow();
    const i = this.at(this.end);
    this.end++;
    return i;
  }

  /** Forget records before `seq`. */
  dropBefore(seq: number): void {
    const n = Math.min(seq, this.end) - this.start;
    if (n <= 0) return;
    this.head = (this.head + n) % this.cap;
    this.start += n;
  }

  private grow(): void {
    const cap = this.cap * 2;
    const next = this.make(cap);
    for (const k of Object.keys(this.cols) as F[]) {
      const from = this.cols[k];
      const to = next[k];
      for (let s = this.start, j = 0; s < this.end; s++, j++) to[j] = from[this.at(s)]!;
      (this.cols as Record<F, unknown>)[k] = to;
    }
    this.cap = cap;
    this.head = 0;
  }
}

interface SCell {
  positions: number;
  aircraft: Map<number, number>;
  alts: Map<number, number>;
  /** RSSI in tenths of a dB, so adding and subtracting stays exact. */
  rssiTenths: number;
  rssiCount: number;
  bands: [number, number, number];
  /** Aircraft time in milliseconds, kept as an integer for the same reason. */
  presenceMs: number;
  presenceCount: number;
  messages: number;
}

function cellKey(slice: number, ring: number): number {
  return slice * 10_000 + ring;
}

/** Running totals for one window length. */
class WindowTotals {
  readonly seconds: number;
  /** Next position / presence record still inside this window. */
  posTail = 0;
  presTail = 0;
  private cells = new Map<number, SCell>();
  private aircraft = new Map<number, number>();
  private positions = 0;
  private hist = new Uint32Array(SLICES * GROUPS * REACH_BINS);
  private reachCount = new Uint32Array(SLICES * GROUPS);

  constructor(seconds: number) {
    this.seconds = seconds;
  }

  private cell(key: number): SCell {
    let c = this.cells.get(key);
    if (!c) {
      c = { positions: 0, aircraft: new Map(), alts: new Map(), rssiTenths: 0, rssiCount: 0, bands: [0, 0, 0], presenceMs: 0, presenceCount: 0, messages: 0 };
      this.cells.set(key, c);
    }
    return c;
  }

  private maybeDelete(key: number, c: SCell): void {
    if (c.positions === 0 && c.presenceCount === 0) this.cells.delete(key);
  }

  position(addr: number, distKm: number, bearing: number, alt: number, rssi: number, sign: 1 | -1): void {
    const slice = sliceOf(bearing);
    const ring = ringOf(distKm);
    const altFt = alt === NO_ALT ? null : alt;
    const band = bandOf(altFt);
    const key = cellKey(slice, ring);
    const c = this.cell(key);

    this.positions += sign;
    bump(this.aircraft, addr, sign);
    c.positions += sign;
    bump(c.aircraft, addr, sign);
    if (altFt !== null) bump(c.alts, Math.floor(altFt / ALT_BIN_FT), sign);
    if (!Number.isNaN(rssi)) {
      c.rssiTenths += sign * Math.round(rssi * 10);
      c.rssiCount += sign;
    }
    if (band !== null) c.bands[band] = c.bands[band]! + sign;

    const bin = Math.min(Math.floor(distKm / REACH_BIN_KM), REACH_BINS - 1);
    this.reach(slice, 0, bin, sign);
    if (band !== null) this.reach(slice, 1 + band, bin, sign);
    if (sign < 0) this.maybeDelete(key, c);
  }

  presence(key: number, ms: number, messages: number, sign: 1 | -1): void {
    const c = this.cell(key);
    c.presenceMs += sign * ms;
    c.presenceCount += sign;
    c.messages += sign * messages;
    if (sign < 0) this.maybeDelete(key, c);
  }

  private reach(slice: number, group: number, bin: number, sign: 1 | -1): void {
    const g = slice * GROUPS + group;
    this.hist[g * REACH_BINS + bin]! += sign;
    this.reachCount[g]! += sign;
  }

  snapshot(): { positions: number; uniqueAircraft: number; cells: CellRow[]; reach: ReachRow[] } {
    const cells: CellRow[] = [];
    for (const [key, c] of this.cells) {
      let minBin: number | null = null;
      for (const [b, n] of c.alts) if (n > 0 && (minBin === null || b < minBin)) minBin = b;
      cells.push({
        slice: Math.floor(key / 10_000),
        ring: key % 10_000,
        positions: c.positions,
        uniqueAircraft: c.aircraft.size,
        minAltFt: minBin === null ? null : Math.max(0, minBin * ALT_BIN_FT),
        rssiSum: c.rssiTenths / 10,
        rssiCount: c.rssiCount,
        bandPositions: [...c.bands],
        aircraftSeconds: c.presenceMs / 1000,
        messages: c.messages,
      });
    }
    cells.sort((a, b) => a.slice - b.slice || a.ring - b.ring);

    const reach: ReachRow[] = [];
    for (let slice = 0; slice < SLICES; slice++) {
      for (let group = 0; group < GROUPS; group++) {
        const g = slice * GROUPS + group;
        const n = this.reachCount[g]!;
        if (n === 0) continue;
        const { p995Bin, maxBin } = reachBins(this.hist, g * REACH_BINS, n);
        // Bottom edge of the farthest bin, so it never claims more than was seen; reach can't exceed it.
        const maxKm = maxBin * REACH_BIN_KM;
        reach.push({ slice, band: group - 1, positions: n, maxKm, p995Km: Math.min((p995Bin + 1) * REACH_BIN_KM, maxKm) });
      }
    }
    return { positions: this.positions, uniqueAircraft: this.aircraft.size, cells, reach };
  }
}

function bump(m: Map<number, number>, k: number, sign: 1 | -1): void {
  const n = (m.get(k) ?? 0) + sign;
  if (n <= 0) m.delete(k);
  else m.set(k, n);
}

export class SlidingWindows {
  readonly lengths: number[];
  private windows: WindowTotals[];
  private pos = new Ring<"t" | "addr" | "dist" | "bearing" | "alt" | "rssi">((cap) => ({
    t: new Float64Array(cap),
    addr: new Uint32Array(cap),
    dist: new Float32Array(cap),
    bearing: new Float32Array(cap),
    alt: new Int32Array(cap),
    rssi: new Float32Array(cap),
  }));
  private pres = new Ring<"t" | "key" | "ms" | "messages">((cap) => ({
    t: new Float64Array(cap),
    key: new Uint32Array(cap),
    ms: new Uint32Array(cap),
    messages: new Uint32Array(cap),
  }));

  /** @param lengths window lengths in seconds */
  constructor(lengths: number[]) {
    this.lengths = [...lengths].sort((a, b) => a - b);
    this.windows = this.lengths.map((s) => new WindowTotals(s));
  }

  add(t: number, positions: Position[], presence: Presence[]): void {
    const P = this.pos.cols;
    for (const p of positions) {
      const i = this.pos.push();
      P.t[i] = t;
      P.addr[i] = p.addr;
      P.dist[i] = p.distKm;
      P.bearing[i] = p.bearing;
      P.alt[i] = p.altFt === null ? NO_ALT : Math.round(p.altFt);
      P.rssi[i] = p.rssi === null ? Number.NaN : p.rssi;
      // Read back what was stored (Float32), so adding and later subtracting see the same values.
      for (const w of this.windows) w.position(P.addr[i]!, P.dist[i]!, P.bearing[i]!, P.alt[i]!, P.rssi[i]!, 1);
    }
    const Q = this.pres.cols;
    for (const p of presence) {
      const i = this.pres.push();
      Q.t[i] = t;
      Q.key[i] = cellKey(sliceOf(p.bearing), ringOf(p.distKm));
      Q.ms[i] = Math.round(p.seconds * 1000);
      Q.messages[i] = p.messages;
      for (const w of this.windows) w.presence(Q.key[i]!, Q.ms[i]!, Q.messages[i]!, 1);
    }
    this.expire(t);
  }

  /** Take out what has aged out of each window, and forget what's older than the longest. */
  expire(t: number): void {
    const P = this.pos.cols;
    const Q = this.pres.cols;
    for (const w of this.windows) {
      const cutoff = t - w.seconds;
      w.posTail = Math.max(w.posTail, this.pos.first);
      while (w.posTail < this.pos.next) {
        const i = this.pos.at(w.posTail);
        if (P.t[i]! >= cutoff) break;
        w.position(P.addr[i]!, P.dist[i]!, P.bearing[i]!, P.alt[i]!, P.rssi[i]!, -1);
        w.posTail++;
      }
      w.presTail = Math.max(w.presTail, this.pres.first);
      while (w.presTail < this.pres.next) {
        const i = this.pres.at(w.presTail);
        if (Q.t[i]! >= cutoff) break;
        w.presence(Q.key[i]!, Q.ms[i]!, Q.messages[i]!, -1);
        w.presTail++;
      }
    }
    const longest = this.windows[this.windows.length - 1]!;
    this.pos.dropBefore(longest.posTail);
    this.pres.dropBefore(longest.presTail);
  }

  /** Positions received since `since`, counted back from the newest. */
  countSince(since: number): number {
    const P = this.pos.cols;
    let n = 0;
    for (let s = this.pos.next - 1; s >= this.pos.first; s--) {
      if (P.t[this.pos.at(s)]! < since) break;
      n++;
    }
    return n;
  }

  snapshot(t: number, seconds: number) {
    this.expire(t);
    const w = this.windows.find((x) => x.seconds === seconds);
    if (!w) throw new Error(`no ${seconds} s window`);
    return w.snapshot();
  }
}
