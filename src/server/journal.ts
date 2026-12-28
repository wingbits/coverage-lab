// A short on-disk journal of what the Live windows hold, so a restart doesn't
// empty them, and so a crash loses only the last few seconds: positions and
// presence are appended every few seconds, kept for a while and replayed on
// startup (see the collector's checkpoint).
//
// Files are 10-minute segments named by their start time (epoch seconds), so
// old data goes by deleting whole files. Each starts with an 8-byte header
// ("WBLJ" and a format version). Version 2, little-endian:
//
//   poll    tag u8 = 3, t f64: the poll time, epoch seconds; the records after it are from this poll
//   position tag u8 = 1, addr u32, dist u16, bearing u16, alt i16, rssi i16
//   presence tag u8 = 2, addr u32, dist u16, bearing u16, seconds u16, messages u16
//
// Units: distance 20 m, bearing 0.01°, altitude 5 ft, RSSI 0.01 dB, seconds
// 1 ms; NONE (-32768) for an unknown altitude or RSSI. Distance, bearing and
// altitude are rounded down: every edge of the grid (5° slices, 10 km rings,
// 0.5 km reach steps, altitude bands and bins) is a whole number of steps, so a
// replayed position always lands in the same cell, band and bin as the
// original. Less than half the size of version 1, which repeated the time in
// every 29-byte record. Version 1 files are
// rewritten as version 2 when the journal is opened.
//
// A crash can leave part of a record at the end of a file; it's cut off when
// the journal is next loaded.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Position, Presence } from "../collector/positions.ts";

const MAGIC = 0x4a4c4257; // "WBLJ" read as little-endian u32
const VERSION = 2;
const HEADER = 8;
const TAG_POSITION = 1;
const TAG_PRESENCE = 2;
const TAG_POLL = 3;
const POLL = 9;
const RECORD = 13;
const NONE = -32768;
/** Steps per km and per degree: whole numbers, so the grid's edges convert exactly. */
const DIST_PER_KM = 50;
const BEARING_PER_DEG = 100;
const ALT_FT = 5;

const V1_RECORD = 29;
const V1_NO_ALT = -2147483648;

const u16 = (x: number) => Math.max(0, Math.min(65535, Math.round(x)));
const i16 = (x: number) => Math.max(-32767, Math.min(32767, Math.round(x)));
/** Rounded down, for the grid's sake (see above). */
const u16Down = (x: number) => Math.max(0, Math.min(65535, Math.floor(x)));
const i16Down = (x: number) => Math.max(-32767, Math.min(32767, Math.floor(x)));

/** One poll's records, version 2. */
function encode(t: number, positions: readonly Position[], presence: readonly Presence[]): Buffer {
  const buf = Buffer.alloc(POLL + (positions.length + presence.length) * RECORD);
  buf.writeUInt8(TAG_POLL, 0);
  buf.writeDoubleLE(t, 1);
  let o = POLL;
  const where = (addr: number, distKm: number, bearing: number) => {
    buf.writeUInt32LE(addr >>> 0, o + 1);
    buf.writeUInt16LE(u16Down(distKm * DIST_PER_KM), o + 5);
    buf.writeUInt16LE(u16Down(bearing * BEARING_PER_DEG) % 36000, o + 7);
  };
  for (const p of positions) {
    buf.writeUInt8(TAG_POSITION, o);
    where(p.addr, p.distKm, p.bearing);
    buf.writeInt16LE(p.altFt === null ? NONE : i16Down(p.altFt / ALT_FT), o + 9);
    buf.writeInt16LE(p.rssi === null ? NONE : i16(p.rssi * 100), o + 11);
    o += RECORD;
  }
  for (const p of presence) {
    buf.writeUInt8(TAG_PRESENCE, o);
    where(p.addr, p.distKm, p.bearing);
    buf.writeUInt16LE(u16(p.seconds * 1000), o + 9);
    buf.writeUInt16LE(u16(p.messages), o + 11);
    o += RECORD;
  }
  return buf;
}

/** Version 2 records from `data` (after the header). Returns how many bytes were whole records. */
function decode(data: Buffer, onBatch: (t: number) => JournalBatch | null): number {
  let o = HEADER;
  let cur: JournalBatch | null = null;
  while (o < data.length) {
    const tag = data.readUInt8(o);
    if (tag === TAG_POLL) {
      if (o + POLL > data.length) break;
      cur = onBatch(data.readDoubleLE(o + 1));
      o += POLL;
      continue;
    }
    if ((tag !== TAG_POSITION && tag !== TAG_PRESENCE) || o + RECORD > data.length) break;
    if (cur) {
      const addr = data.readUInt32LE(o + 1);
      const distKm = data.readUInt16LE(o + 5) / DIST_PER_KM;
      const bearing = data.readUInt16LE(o + 7) / BEARING_PER_DEG;
      if (tag === TAG_POSITION) {
        const alt = data.readInt16LE(o + 9);
        const rssi = data.readInt16LE(o + 11);
        cur.positions.push({ addr, time: cur.t, distKm, bearing, altFt: alt === NONE ? null : alt * ALT_FT, rssi: rssi === NONE ? null : rssi / 100 });
      } else {
        cur.presence.push({ addr, distKm, bearing, seconds: data.readUInt16LE(o + 9) / 1000, messages: data.readUInt16LE(o + 11) });
      }
    }
    o += RECORD;
  }
  return o;
}

/** Version 1 files, read once to rewrite them as version 2. */
function decodeV1(data: Buffer): JournalBatch[] {
  const out: JournalBatch[] = [];
  let cur: JournalBatch | null = null;
  const whole = HEADER + Math.floor((data.length - HEADER) / V1_RECORD) * V1_RECORD;
  for (let o = HEADER; o < whole; o += V1_RECORD) {
    const tag = data.readUInt8(o);
    const t = data.readDoubleLE(o + 1);
    if (!cur || cur.t !== t) out.push((cur = { t, positions: [], presence: [] }));
    const addr = data.readUInt32LE(o + 9);
    const distKm = data.readFloatLE(o + 13);
    const bearing = data.readFloatLE(o + 17);
    if (tag === TAG_POSITION) {
      const alt = data.readInt32LE(o + 21);
      const rssi = data.readFloatLE(o + 25);
      cur.positions.push({ addr, time: t, distKm, bearing, altFt: alt === V1_NO_ALT ? null : alt, rssi: Number.isNaN(rssi) ? null : rssi });
    } else if (tag === TAG_PRESENCE) {
      cur.presence.push({ addr, distKm, bearing, seconds: data.readFloatLE(o + 21), messages: data.readUInt32LE(o + 25) });
    }
  }
  return out;
}

export interface JournalBatch {
  t: number;
  positions: Position[];
  presence: Presence[];
}

export interface JournalOptions {
  /** How much to keep, seconds: the longest Live window. */
  keepSeconds: number;
  /** Length of one file, seconds. */
  segmentSeconds?: number;
}

export class LiveJournal {
  private dir: string;
  private keep: number;

  /** How much is kept, seconds. */
  get keepSeconds(): number {
    return this.keep;
  }
  private segment: number;
  private pending: { t: number; buf: Buffer }[] = [];

  constructor(dir: string, options: JournalOptions) {
    this.dir = dir;
    this.keep = options.keepSeconds;
    this.segment = options.segmentSeconds ?? 600;
    mkdirSync(dir, { recursive: true });
    this.upgrade();
  }

  /** Rewrite files from an older version in this one, so new records can be appended to them. */
  private upgrade(): void {
    for (const start of this.segments()) {
      const file = this.file(start);
      const data = readFileSync(file);
      if (data.length < HEADER || data.readUInt32LE(0) !== MAGIC) continue; // load() removes these
      if (data.readUInt32LE(4) !== 1) continue;
      const parts = decodeV1(data).map((b) => encode(b.t, b.positions, b.presence));
      writeFileSync(file, Buffer.concat([header(), ...parts]));
    }
  }

  /** Queue one poll's positions and presence; written by flush(). */
  append(t: number, positions: Position[], presence: Presence[]): void {
    if (positions.length + presence.length === 0) return;
    this.pending.push({ t, buf: encode(t, positions, presence) });
  }

  /** Write what's queued, then delete files older than the keep time. */
  flush(now: number): void {
    const bySegment = new Map<number, Buffer[]>();
    for (const { t, buf } of this.pending) {
      const start = Math.floor(t / this.segment) * this.segment;
      let list = bySegment.get(start);
      if (!list) bySegment.set(start, (list = []));
      list.push(buf);
    }
    this.pending = [];
    for (const [start, bufs] of bySegment) {
      const file = this.file(start);
      if (!existsSync(file)) appendFileSync(file, header());
      appendFileSync(file, Buffer.concat(bufs));
    }
    this.prune(now - this.keep);
  }

  /**
   * Everything recorded since `since` (default: now - keep), in time order, one
   * batch per poll. An earlier `since` reaches back further, e.g. to the last
   * checkpoint after a crash and a long stop; files that old are kept for it.
   */
  load(now: number, since = now - this.keep): JournalBatch[] {
    this.prune(Math.min(since, now - this.keep));
    const out: JournalBatch[] = [];
    for (const start of this.segments()) {
      const file = this.file(start);
      const data = readFileSync(file);
      if (data.length < HEADER || data.readUInt32LE(0) !== MAGIC || data.readUInt32LE(4) !== VERSION) {
        rmSync(file, { force: true });
        continue;
      }
      const whole = decode(data, (t) => {
        if (t < since || t > now) return null;
        const b: JournalBatch = { t, positions: [], presence: [] };
        out.push(b);
        return b;
      });
      if (whole < data.length) truncateSync(file, whole);
    }
    out.sort((a, b) => a.t - b.t);
    return out;
  }

  /** Delete files holding nothing at or after `cutoff`. */
  private prune(cutoff: number): void {
    for (const start of this.segments()) {
      if (start + this.segment < cutoff) rmSync(this.file(start), { force: true });
    }
  }

  private segments(): number[] {
    return readdirSync(this.dir)
      .map((f) => /^(\d+)\.bin$/.exec(f))
      .filter((m) => m !== null)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
  }

  private file(start: number): string {
    return join(this.dir, `${start}.bin`);
  }
}

function header(): Buffer {
  const b = Buffer.alloc(HEADER);
  b.writeUInt32LE(MAGIC, 0);
  b.writeUInt32LE(VERSION, 4);
  return b;
}
