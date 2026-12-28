// Read-only queries for the Timeline page: what history exists, per-block
// series for the timeline and line charts, and any window added together.

import type { OpenHourAltitude } from "../collector/collector.ts";
import type Database from "better-sqlite3";
import type { CellRow, LowRow, ReachRow } from "../collector/accumulator.ts";
import { ALT_BIN_FT, LOW_STEPS, REACH_PERCENTILE, RING_KM, SLICES } from "../collector/grid.ts";
import type { AltCell } from "./altitude.ts";
import type { StatsRow } from "../store/db.ts";
import type { Tier } from "../collector/periods.ts";
import { decodeColumns, decodeLowColumns, noAlt, reachRows, type PeriodColumns } from "../store/period-codec.ts";

const BLOCK = 0;
const HOUR = 1;
const DAY = 2;

export interface HistoryRange {
  /** Start of the first stored block, epoch seconds; null when nothing is stored yet. */
  first: number | null;
  /** End of the last stored block. */
  last: number | null;
}

export interface BlockSummary {
  start: number;
  end: number;
  positions: number;
  uniqueAircraft: number;
  pollsOk: number | null;
  pollsFailed: number | null;
  /** Farthest position in the block, any altitude; null when it had none. */
  maxKm: number | null;
}

export interface StatsPoint {
  time: number;
  gainDb: number | null;
  signalDbfs: number | null;
  noiseDbfs: number | null;
  /** The receiver's loudest message each minute, averaged over the bucket. */
  peakDbfs: number | null;
  strongSignals: number | null;
  messagesValid: number | null;
  /** Minutes with a message count: messagesValid / (minutes × 60) is messages a second. */
  messageMinutes: number;
  /** Aircraft with a position, averaged over the bucket. */
  aircraft: number | null;
  /** Aircraft with a position at this time of day over the 7 days before, averaged; null when there's none, or buckets are over an hour. */
  typicalAircraft: number | null;
}

/**
 * How far aircraft were in one stored period: the median and quartiles, km, of where aircraft spent
 * their time in view (aircraft-seconds), like a count of the aircraft in view at each moment. Not by
 * positions: nearby aircraft send many more of those, which pulls the median in.
 */
export interface DistancePoint {
  time: number;
  /** The period's length, seconds. */
  seconds: number;
  positions: number;
  p25: number;
  p50: number;
  p75: number;
}

export interface MarkerRow {
  id: number;
  time: number;
  source: "auto" | "manual";
  kind: string;
  label: string;
  notes: string | null;
}

/** Low-altitude steps over a window (History.low). */
export interface LowResult {
  from: number;
  to: number;
  /** Seconds of stored periods in the window, and how many of them had their steps counted throughout. */
  seconds: number;
  secondsWithSteps: number;
  /** Height of one step, feet: step s is s × stepFt up to (s + 1) × stepFt. */
  stepFt: number;
  /** Cells with any positions below 10,000 ft, sorted by slice then ring. */
  cells: LowRow[];
}

export interface Series {
  from: number;
  to: number;
  blocks: BlockSummary[];
  /** Per-minute stats, averaged into buckets of bucketSeconds when the range is long. */
  stats: StatsPoint[];
  bucketSeconds: number;
  markers: MarkerRow[];
}

export interface WindowResult {
  from: number;
  to: number;
  positions: number;
  /** Exact when the window is one stored period; otherwise the largest single period's count, a lower bound. */
  uniqueAircraft: number;
  uniqueExact: boolean;
  /** How many 10-minute blocks with data the window covers, and how many it could have. */
  blocksWithData: number;
  blocksInWindow: number;
  cells: CellRow[];
  reach: ReachRow[];
  /** Where the reach came from: a stored period (0.5 km precision) or the window's cells (to within one ring). */
  reachSource: "stored" | "cells";
}

export interface AltitudeResult {
  from: number;
  to: number;
  /** Seconds covered by the hours (or days) used: each hour more than half inside the window, and the hour in progress so far. */
  coveredSeconds: number;
  /** The span those periods cover, or null when there are none. */
  coveredFrom: number | null;
  coveredTo: number | null;
  /** True when the hour in progress (not stored yet) is included. */
  inProgress: boolean;
  /** Airborne positions by direction, 10 km ring and 1,000 ft bin, summed over the window. */
  cells: AltCell[];
}

/** Stats are shown at most this many points across a range. */
const MAX_STATS_POINTS = 1500;
/** Days before each time that its typical aircraft count is taken from. */
const TYPICAL_DAYS = 7;
const TIER_NAMES: Record<number, Tier> = { [BLOCK]: "block", [HOUR]: "hour", [DAY]: "day" };

type StatsBucket = {
  time: number;
  gS: number | null;
  gN: number;
  sS: number | null;
  sN: number;
  nS: number | null;
  nN: number;
  pS: number | null;
  pN: number;
  strong: number | null;
  msgs: number | null;
  mN: number;
  acS: number | null;
  acN: number;
};

/**
 * Distances (km) below which the given shares of positions fall, from positions per 10 km ring,
 * taking each ring's positions as spread evenly across it.
 */
export function quantilesKm(byRing: readonly (number | undefined)[], total: number, shares: readonly number[]): number[] {
  return shares.map((share) => {
    const target = share * total;
    let below = 0;
    for (let ring = 0; ring < byRing.length; ring++) {
      const n = byRing[ring] ?? 0;
      if (n > 0 && below + n >= target) return (ring + (target - below) / n) * RING_KM;
      below += n;
    }
    return byRing.length * RING_KM;
  });
}

export class History {
  private db: Database.Database;
  private now: () => number;

  private openHour?: () => OpenHourAltitude | null;
  private heldStats?: () => readonly StatsRow[];
  private dataStmt?: Database.Statement;
  private lowStmt?: Database.Statement;
  /** Statements by their SQL, prepared once: preparing costs about as much as running these small queries. */
  private readonly stmts = new Map<string, Database.Statement>();
  private sql(text: string): Database.Statement {
    let s = this.stmts.get(text);
    if (!s) this.stmts.set(text, (s = this.db.prepare(text)));
    return s;
  }

  constructor(
    db: Database.Database,
    options: {
      /** The hour being counted now, not stored yet. */
      openHour?: () => OpenHourAltitude | null;
      /** Stats received but not written yet (they're written with each block). */
      heldStats?: () => readonly StatsRow[];
      /** The clock, for tests. */
      now?: () => number;
    } = {},
  ) {
    this.db = db;
    this.now = options.now ?? (() => Date.now() / 1000);
    this.openHour = options.openHour;
    this.heldStats = options.heldStats;
  }

  range(): HistoryRange {
    const r = this.sql("SELECT min(start) AS first, max(end) AS last FROM periods WHERE tier = ?").get(BLOCK) as {
      first: number | null;
      last: number | null;
    };
    // A block saved part-way through (on shutdown) still has its normal end time, which may be in the future.
    const last = r.last === null ? null : Math.min(r.last, Math.floor(this.now()));
    return { first: r.first, last };
  }

  series(from: number, to: number): Series {
    const blocks = this
      .sql(
        `SELECT p.start, p.end, p.positions, p.unique_aircraft AS uniqueAircraft, p.polls_ok AS pollsOk, p.polls_failed AS pollsFailed,
                p.max_km AS maxKm
         FROM periods p WHERE p.tier = ? AND p.start >= ? AND p.start < ? ORDER BY p.start`,
      )
      .all(BLOCK, from, to) as BlockSummary[];

    const span = to - from;
    const bucket = Math.max(60, Math.ceil(span / MAX_STATS_POINTS / 60) * 60);
    // With buckets up to an hour, a week before is read too, for the typical aircraft count at each time of day.
    const typical = bucket <= 3600;
    const readFrom = typical ? from - TYPICAL_DAYS * 86400 : from;
    const buckets = this.statsBuckets(bucket, readFrom, to);
    const avg = (sum: number | null, n: number) => (n > 0 && sum !== null ? sum / n : null);
    const aircraftAt = new Map<number, number>();
    if (typical) for (const b of buckets) if (b.acN > 0 && b.acS !== null) aircraftAt.set(b.time, b.acS / b.acN);
    const typicalAt = (t: number): number | null => {
      let sum = 0;
      let n = 0;
      for (let d = 1; d <= TYPICAL_DAYS; d++) {
        const v = aircraftAt.get(Math.floor((t - d * 86400) / bucket) * bucket);
        if (v !== undefined) {
          sum += v;
          n++;
        }
      }
      // At least 3 days, so one odd day isn't "typical".
      return n >= 3 ? sum / n : null;
    };
    const stats: StatsPoint[] = buckets
      .filter((b) => b.time >= from)
      .map((b) => ({
        time: b.time,
        gainDb: avg(b.gS, b.gN),
        signalDbfs: avg(b.sS, b.sN),
        noiseDbfs: avg(b.nS, b.nN),
        peakDbfs: avg(b.pS, b.pN),
        strongSignals: b.strong,
        messagesValid: b.msgs,
        messageMinutes: b.mN,
        aircraft: avg(b.acS, b.acN),
        typicalAircraft: typical ? typicalAt(b.time) : null,
      }));

    const markers = this
      .sql("SELECT id, time, source, kind, label, notes FROM markers WHERE time >= ? AND time < ? ORDER BY time")
      .all(from, to) as MarkerRow[];

    return { from, to, blocks, stats, bucketSeconds: bucket, markers };
  }

  /** Per-minute stats summed into buckets, with the rows not written yet added in. */
  private statsBuckets(bucket: number, from: number, to: number): StatsBucket[] {
    const buckets = this
      .sql(
        // Whole-number division: better-sqlite3 passes numbers as REAL, which would divide exactly and never group.
        `SELECT (time / CAST(@bucket AS INTEGER)) * CAST(@bucket AS INTEGER) AS time,
                sum(gain_db) AS gS, count(gain_db) AS gN, sum(signal_dbfs) AS sS, count(signal_dbfs) AS sN,
                sum(noise_dbfs) AS nS, count(noise_dbfs) AS nN, sum(peak_signal_dbfs) AS pS, count(peak_signal_dbfs) AS pN,
                sum(strong_signals) AS strong, sum(messages_valid) AS msgs, count(messages_valid) AS mN,
                sum(aircraft_with_pos) AS acS, count(aircraft_with_pos) AS acN
         FROM stats WHERE time >= @from AND time < @to GROUP BY 1 ORDER BY 1`,
      )
      .all({ bucket, from, to }) as StatsBucket[];
    const held = (this.heldStats?.() ?? []).filter((r) => r.time >= from && r.time < to);
    if (!held.length) return buckets;
    const byTime = new Map(buckets.map((b) => [b.time, b]));
    const add = (sum: number | null, v: number | null) => (v === null ? sum : (sum ?? 0) + v);
    for (const r of held) {
      const time = Math.floor(r.time / bucket) * bucket;
      let b = byTime.get(time);
      if (!b) {
        b = { time, gS: null, gN: 0, sS: null, sN: 0, nS: null, nN: 0, pS: null, pN: 0, strong: null, msgs: null, mN: 0, acS: null, acN: 0 };
        byTime.set(time, b);
      }
      b.gS = add(b.gS, r.gainDb);
      b.gN += r.gainDb === null ? 0 : 1;
      b.sS = add(b.sS, r.signalDbfs);
      b.sN += r.signalDbfs === null ? 0 : 1;
      b.nS = add(b.nS, r.noiseDbfs);
      b.nN += r.noiseDbfs === null ? 0 : 1;
      b.pS = add(b.pS, r.peakSignalDbfs);
      b.pN += r.peakSignalDbfs === null ? 0 : 1;
      b.strong = add(b.strong, r.strongSignals);
      b.msgs = add(b.msgs, r.messagesValid);
      b.mN += r.messagesValid === null ? 0 : 1;
      b.acS = add(b.acS, r.aircraftWithPos);
      b.acN += r.aircraftWithPos === null ? 0 : 1;
    }
    return [...byTime.values()].sort((x, y) => x.time - y.time);
  }

  /**
   * How far aircraft were over time: the median and quartiles of each stored period, from its cells.
   * Blocks for spans up to 4 days, hours up to 60, days beyond (or the next tier up where the finer
   * one isn't kept), so a span reads at most about 1,500 records.
   */
  distance(from: number, to: number): { tier: Tier; points: DistancePoint[] } {
    const span = to - from;
    const tiers = span <= 4 * 86400 ? [BLOCK, HOUR, DAY] : span <= 60 * 86400 ? [HOUR, DAY] : [DAY];
    for (const tier of tiers) {
      const rows = this
        .sql("SELECT start, end, positions FROM periods WHERE tier = ? AND start >= ? AND start < ? ORDER BY start")
        .all(tier, from, to) as { start: number; end: number; positions: number }[];
      if (!rows.length && tier !== DAY) continue;
      const points: DistancePoint[] = [];
      const byRing: number[] = [];
      for (const r of rows) {
        const c = this.columns(tier, r.start);
        if (!c || c.n === 0) continue;
        byRing.length = 0;
        let total = 0;
        for (let i = 0; i < c.n; i++) {
          const ring = c.ring[i]!;
          byRing[ring] = (byRing[ring] ?? 0) + c.aircraftSeconds[i]!;
          total += c.aircraftSeconds[i]!;
        }
        if (total === 0) continue;
        const q = quantilesKm(byRing, total, [0.25, 0.5, 0.75]);
        points.push({ time: r.start, seconds: r.end - r.start, positions: r.positions, p25: q[0]!, p50: q[1]!, p75: q[2]! });
      }
      return { tier: TIER_NAMES[tier]!, points };
    }
    return { tier: "day", points: [] };
  }

  /**
   * The stored periods a window is made of: whole days inside it, then whole hours outside those
   * days, then blocks for the rest, so wide windows read far fewer rows. Blocks are kept for less
   * time than hours and days, so a window from months ago may have none.
   */
  private windowParts(from: number, to: number) {
    type Row = { start: number; end: number; positions: number; ua: number };
    const rows = (tier: number, sql: string) =>
      this
        .sql(`SELECT start, end, positions, unique_aircraft AS ua FROM periods WHERE tier = ? AND ${sql} ORDER BY start`)
        .all(tier, from, to) as Row[];
    const days = rows(DAY, "start >= ? AND end <= ?");
    const inDay = covers(days);
    const hours = rows(HOUR, "start >= ? AND end <= ?").filter((h) => !inDay(h.start));
    const inHour = covers(hours);
    const blocks = rows(BLOCK, "start >= ? AND start < ?");
    const edgeBlocks = blocks.filter((b) => !inDay(b.start) && !inHour(b.start));
    const parts: { tier: number; start: number }[] = [
      ...days.map((d) => ({ tier: DAY, start: d.start })),
      ...hours.map((h) => ({ tier: HOUR, start: h.start })),
      ...edgeBlocks.map((b) => ({ tier: BLOCK, start: b.start })),
    ];
    return { days, hours, blocks, edgeBlocks, parts };
  }

  window(from: number, to: number): WindowResult {
    // The counts come from the same rows as the cells.
    const { days, hours, blocks, edgeBlocks, parts } = this.windowParts(from, to);
    const used = [...days, ...hours, ...edgeBlocks];
    const positions = used.reduce((n, r) => n + r.positions, 0);
    const blocksInWindow = Math.max(1, Math.round((to - from) / 600));
    // Blocks with data: counted where blocks are still kept; a day or hour whose
    // blocks are gone counts as full, since it was stored at all.
    const blockStarts = blocks.map((b) => b.start);
    const blocksWithData =
      edgeBlocks.length +
      [...days, ...hours].reduce((n, r) => n + (countIn(blockStarts, r.start, r.end) || Math.round((r.end - r.start) / 600)), 0);

    // A window that is exactly one stored period gets that period's exact numbers.
    const exact = this.exactPeriod(from, to);

    const cells = this.sumCells(parts);
    let reach: ReachRow[];
    let reachSource: WindowResult["reachSource"];
    if (exact) {
      const c = this.columns(exact.tier, exact.start);
      reach = c ? reachRows(c) : [];
      reachSource = "stored";
    } else {
      const maxRows = this.maxReach(parts);
      reach = reachFromCells(cells, maxRows);
      reachSource = "cells";
    }

    return {
      from,
      to,
      positions,
      uniqueAircraft: exact ? exact.uniqueAircraft : used.reduce((m, r) => Math.max(m, r.ua), 0),
      uniqueExact: exact !== null,
      blocksWithData: Math.min(blocksWithData, blocksInWindow),
      blocksInWindow,
      cells,
      reach,
      reachSource,
    };
  }

  /**
   * Each cell's low-altitude steps over a window, from the same periods as window(): airborne
   * positions below 10,000 ft by 1,000 ft. Only from periods whose steps were counted throughout
   * (not before v6, nor one under way at the upgrade); `secondsWithSteps` against `seconds` says how
   * much of the window that is, so a view can fall back to the lowest altitude heard elsewhere.
   */
  low(from: number, to: number): LowResult {
    const { parts } = this.windowParts(from, to);
    this.lowStmt ??= this.db.prepare(
      "SELECT p.end - p.start AS seconds, p.has_low AS hasLow, l.data AS data FROM periods p LEFT JOIN period_low l USING (tier, start) WHERE p.tier = ? AND p.start = ?",
    );
    const acc = new Map<number, LowRow>();
    let seconds = 0;
    let withSteps = 0;
    for (const p of parts) {
      const row = this.lowStmt.get(p.tier, p.start) as { seconds: number; hasLow: number; data: Buffer | null } | undefined;
      if (!row) continue;
      seconds += row.seconds;
      if (!row.hasLow) continue;
      let c;
      try {
        c = row.data ? decodeLowColumns(row.data) : null;
      } catch {
        // A damaged record: that period counts as without steps rather than failing the window.
        continue;
      }
      withSteps += row.seconds;
      if (!c) continue;
      for (let i = 0; i < c.n; i++) {
        const key = c.slice[i]! * 100_000 + c.ring[i]!;
        let x = acc.get(key);
        if (!x) acc.set(key, (x = { slice: c.slice[i]!, ring: c.ring[i]!, steps: new Array(LOW_STEPS).fill(0) }));
        for (let s = 0; s < LOW_STEPS; s++) x.steps[s] = x.steps[s]! + c.steps[s * c.n + i]!;
      }
    }
    const cells = [...acc.values()].sort((a, b) => a.slice - b.slice || a.ring - b.ring);
    return { from, to, seconds, secondsWithSteps: withSteps, stepFt: ALT_BIN_FT, cells };
  }

  /** Distance by altitude over the stored hours mostly inside the window, using whole days where it can. */
  altitude(from: number, to: number): AltitudeResult {
    // An hour counts when more than half of it is in the window (exactly half: the later one),
    // so a 1-hour window that doesn't line up with the clock still gets its nearest hour.
    const counts = (start: number, end: number) => {
      const overlap = Math.min(end, to) - Math.max(start, from);
      return overlap * 2 > end - start || (overlap * 2 === end - start && start >= from);
    };
    // Periods with altitude counts, from the flag on the period: no record is unpacked to find them.
    const withAlt = (tier: number, where: string) =>
      this
        .sql(`SELECT p.start, p.end FROM periods p WHERE p.tier = ? AND ${where} AND p.has_alt = 1 ORDER BY p.start`)
        .all(tier, from, to) as { start: number; end: number }[];

    // Whole days inside the window: a day's counts are the same positions as its hours, in far
    // fewer rows. Hours are kept for less time than days, so older days may have none.
    const days = withAlt(DAY, "p.start >= ? AND p.end <= ?");
    const inDay = covers(days);
    const allHours = withAlt(HOUR, "p.end > ? AND p.start < ?").filter((h) => counts(h.start, h.end));
    const usedHours = allHours.filter((h) => !inDay(h.start));

    // The hour in progress isn't stored yet: take it from the collector.
    const open = this.openHour?.() ?? null;
    const useOpen = open !== null && open.cells.length > 0 && counts(open.start, open.end) && !usedHours.some((h) => h.start === open.start) && !inDay(open.start);

    // A day covers the hours recorded in it (all of it when its hours are gone).
    const dayCovered = (d: { start: number; end: number }) => {
      const n = allHours.filter((h) => h.start >= d.start && h.start < d.end).length;
      return n > 0 ? n * 3600 : d.end - d.start;
    };
    const spans = [...usedHours, ...days, ...(useOpen ? [{ start: open.start, end: open.until }] : [])];
    const merged = new Map<number, AltCell>();
    const add = (dir: number, ring: number, altBin: number, positions: number) => {
      const k = (dir * 100_000 + ring) * 100 + altBin;
      const m = merged.get(k);
      if (m) m.positions += positions;
      else merged.set(k, { dir, ring, altBin, positions });
    };
    for (const part of [...usedHours.map((h) => ({ tier: HOUR, start: h.start })), ...days.map((d) => ({ tier: DAY, start: d.start }))]) {
      const c = this.columns(part.tier, part.start);
      if (c) for (let i = 0; i < c.k; i++) add(c.altDir[i]!, c.altRing[i]!, c.altBin[i]!, c.altPositions[i]!);
    }
    if (useOpen) for (const c of open.cells) add(c.dir, c.ring, c.altBin, c.positions);
    const cells = [...merged.values()].sort((a, b) => a.dir - b.dir || a.ring - b.ring || a.altBin - b.altBin);

    return {
      from,
      to,
      coveredSeconds:
        usedHours.reduce((n, h) => n + (h.end - h.start), 0) + days.reduce((n, d) => n + dayCovered(d), 0) + (useOpen ? open.until - open.start : 0),
      coveredFrom: spans.length ? Math.min(...spans.map((p) => p.start)) : null,
      coveredTo: spans.length ? Math.max(...spans.map((p) => p.end)) : null,
      inProgress: useOpen,
      cells,
    };
  }

  /**
   * What's stored in a span: the 10-minute blocks, and the hours fully inside
   * it (which outlive the blocks). For lining two stations up block by block.
   */
  recorded(from: number, to: number): { blocks: number[]; hours: number[] } {
    const starts = (tier: number, sql: string) =>
      (this.sql(`SELECT start FROM periods WHERE tier = ? AND ${sql} ORDER BY start`).all(tier, from, to) as { start: number }[]).map((r) => r.start);
    return { blocks: starts(BLOCK, "start >= ? AND start < ?"), hours: starts(HOUR, "start >= ? AND end <= ?") };
  }

  /**
   * Cells and farthest positions over exactly the blocks and hours given: an
   * hour stands in for its six blocks when all six are given and it's stored,
   * so long spans read fewer rows. The 99.5% reach is left to the caller
   * (reachFromCells), so several of these can be added together first.
   */
  over(blocks: readonly number[], hours: readonly number[]): { positions: number; cells: CellRow[]; maxKm: Map<number, number> } {
    const storedHours = new Set(this.recordedHours(blocks));
    const byHour = new Map<number, number[]>();
    for (const b of blocks) {
      const h = Math.floor(b / 3600) * 3600;
      let list = byHour.get(h);
      if (!list) byHour.set(h, (list = []));
      list.push(b);
    }
    const parts: { tier: number; start: number }[] = hours.map((h) => ({ tier: HOUR, start: h }));
    for (const [h, list] of byHour) {
      if (list.length === 6 && storedHours.has(h)) parts.push({ tier: HOUR, start: h });
      else for (const b of list) parts.push({ tier: BLOCK, start: b });
    }
    const posStmt = this.sql("SELECT positions FROM periods WHERE tier = ? AND start = ?");
    let positions = 0;
    for (const p of parts) positions += (posStmt.get(p.tier, p.start) as { positions: number } | undefined)?.positions ?? 0;
    return { positions, cells: this.sumCells(parts), maxKm: this.maxReach(parts) };
  }

  /** The stored hours that hold any of these blocks. */
  private recordedHours(blocks: readonly number[]): number[] {
    if (blocks.length === 0) return [];
    const from = Math.floor(blocks[0]! / 3600) * 3600;
    const to = blocks[blocks.length - 1]! + 3600;
    return (this.sql("SELECT start FROM periods WHERE tier = ? AND start >= ? AND start < ?").all(HOUR, from, to) as { start: number }[]).map((r) => r.start);
  }

  private exactPeriod(from: number, to: number): { tier: number; start: number; uniqueAircraft: number } | null {
    const row = this
      .sql("SELECT tier, start, unique_aircraft AS uniqueAircraft FROM periods WHERE tier IN (2, 1, 0) AND start = ? AND end = ? ORDER BY tier DESC LIMIT 1")
      .get(from, to) as { tier: number; start: number; uniqueAircraft: number } | undefined;
    return row ?? null;
  }

  /** A stored period's record, unpacked; null when it isn't stored. */
  private columns(tier: number, start: number): PeriodColumns | null {
    this.dataStmt ??= this.db.prepare("SELECT data FROM period_data WHERE tier = ? AND start = ?").pluck();
    const blob = this.dataStmt.get(tier, start) as Buffer | undefined;
    return blob ? decodeColumns(blob) : null;
  }

  private sumCells(parts: { tier: number; start: number }[]): CellRow[] {
    if (parts.length === 0) return [];
    const acc = new Map<number, CellRow>();
    for (const p of parts) {
      const c = this.columns(p.tier, p.start);
      if (!c) continue;
      for (let i = 0; i < c.n; i++) {
        const slice = c.slice[i]!;
        const ring = c.ring[i]!;
        const minAlt = noAlt(c.minAltFt[i]!) ? null : c.minAltFt[i]!;
        const key = slice * 100_000 + ring;
        const x = acc.get(key);
        if (!x) {
          acc.set(key, {
            slice,
            ring,
            positions: c.positions[i]!,
            uniqueAircraft: c.uniqueAircraft[i]!,
            minAltFt: minAlt,
            rssiSum: c.rssiSum[i]!,
            rssiCount: c.rssiCount[i]!,
            bandPositions: [c.band0[i]!, c.band1[i]!, c.band2[i]!],
            aircraftSeconds: c.aircraftSeconds[i]!,
            messages: c.messages[i]!,
          });
        } else {
          x.positions += c.positions[i]!;
          x.uniqueAircraft = Math.max(x.uniqueAircraft, c.uniqueAircraft[i]!);
          if (minAlt !== null && (x.minAltFt === null || minAlt < x.minAltFt)) x.minAltFt = minAlt;
          x.rssiSum += c.rssiSum[i]!;
          x.rssiCount += c.rssiCount[i]!;
          x.bandPositions[0] += c.band0[i]!;
          x.bandPositions[1] += c.band1[i]!;
          x.bandPositions[2] += c.band2[i]!;
          x.aircraftSeconds += c.aircraftSeconds[i]!;
          x.messages += c.messages[i]!;
        }
      }
    }
    return [...acc.values()].sort((a, b) => a.slice - b.slice || a.ring - b.ring);
  }

  /** The farthest position per slice and band: a maximum, so it adds up exactly. */
  private maxReach(parts: { tier: number; start: number }[]): Map<number, number> {
    const out = new Map<number, number>();
    for (const p of parts) {
      const c = this.columns(p.tier, p.start);
      if (!c) continue;
      for (let i = 0; i < c.m; i++) {
        const key = c.reachSlice[i]! * 10 + (c.reachBand[i]! + 1);
        out.set(key, Math.max(out.get(key) ?? 0, c.reachMax[i]!));
      }
    }
    return out;
  }
}

/**
 * 99.5% reach per slice and band from cells: each slice's cells are a distance
 * histogram with RING_KM bins. Interpolates inside the ring where the
 * percentile falls, and never goes past the farthest position actually seen.
 */
export function reachFromCells(cells: CellRow[], maxKm: Map<number, number>): ReachRow[] {
  const out: ReachRow[] = [];
  const bySlice = new Map<number, CellRow[]>();
  for (const c of cells) {
    let list = bySlice.get(c.slice);
    if (!list) bySlice.set(c.slice, (list = []));
    list.push(c);
  }
  for (let slice = 0; slice < SLICES; slice++) {
    const list = bySlice.get(slice);
    if (!list) continue;
    list.sort((a, b) => a.ring - b.ring);
    for (let band = -1; band <= 2; band++) {
      const count = (c: CellRow) => (band === -1 ? c.positions : c.bandPositions[band]!);
      const total = list.reduce((n, c) => n + count(c), 0);
      if (total === 0) continue;
      const max = maxKm.get(slice * 10 + (band + 1)) ?? (list[list.length - 1]!.ring + 1) * RING_KM;
      const target = REACH_PERCENTILE * total;
      let seen = 0;
      let p995 = max;
      for (const c of list) {
        const n = count(c);
        if (n === 0) continue;
        if (seen + n >= target) {
          const frac = (target - seen) / n;
          p995 = Math.min((c.ring + frac) * RING_KM, max);
          break;
        }
        seen += n;
      }
      out.push({ slice, band, positions: total, maxKm: max, p995Km: p995 });
    }
  }
  return out;
}

/** For spans sorted by start and not overlapping: whether a time falls inside one. */
function covers(spans: readonly { start: number; end: number }[]): (t: number) => boolean {
  return (t) => {
    let lo = 0;
    let hi = spans.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = spans[mid]!;
      if (t < s.start) hi = mid - 1;
      else if (t >= s.end) lo = mid + 1;
      else return true;
    }
    return false;
  };
}

/** How many of the sorted times are in [from, to). */
function countIn(sorted: readonly number[], from: number, to: number): number {
  const first = (x: number) => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid]! < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return first(to) - first(from);
}
