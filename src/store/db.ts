// SQLite storage. One file in the data folder.
//
// Each closed period (a 10-minute block, an hour, a day) is one row in
// `periods` with its totals, and one compressed record in `period_data` with
// its cells, reach and altitude counts (period-codec.ts). Up to v4 those were
// one row per cell, about four times the size and slower to read. Since v6 a
// second record in `period_low` holds the cells' low-altitude steps, apart so
// only the 3D view reads it.
//
// Tables are WITHOUT ROWID and keyed by (tier, start, ...), so no separate
// index is stored. Tiers are stored as small integers: 0 block, 1 hour, 2 day.

import Database from "better-sqlite3";
import type { AccumulatorState, AltRow, CellRow, LowRow, PeriodSnapshot, ReachRow } from "../collector/accumulator.ts";
import { existsSync, renameSync, rmSync, statfsSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { fromCheckpointV1, type AutoMarker, type CheckpointV1, type ClosedPeriod, type CollectorCheckpoint, type CollectorSink, type Uptime } from "../collector/collector.ts";
import type { StatsMinute } from "../collector/feed.ts";
import { decodeColumns, decodeLow, decodePeriod, encodeLow, encodePeriod, mergeLow, mergePeriods, type PeriodColumns, type PeriodData } from "./period-codec.ts";
import type { Tier } from "../collector/periods.ts";

export const TIER_CODE: Record<Tier, number> = { block: 0, hour: 1, day: 2 };

const SCHEMA_VERSION = 6;

/**
 * Before a database is upgraded to a newer format, a copy of it is kept beside
 * it, named after the format it had: `coverage-lab.sqlite.backup-v4`. An older
 * version of the tool can't open the upgraded file, so the copy is what makes
 * going back possible. It stays until it's deleted on the Stations page.
 */
export const BACKUP_PATTERN = /^coverage-lab\.sqlite\.backup-v(\d+)$/;
const backupPath = (path: string, version: number) => `${path}.backup-v${version}`;
/** Room left on the drive after the copy, so making it never fills the disk. */
const BACKUP_SPARE_BYTES = 200 * 1024 * 1024;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS periods (
  tier INTEGER NOT NULL,
  start INTEGER NOT NULL,
  end INTEGER NOT NULL,
  positions INTEGER NOT NULL,
  unique_aircraft INTEGER NOT NULL,
  polls_ok INTEGER,
  polls_failed INTEGER,
  -- How many separate runs wrote this period (more than 1 after a restart mid-period).
  writes INTEGER NOT NULL DEFAULT 1,
  -- The farthest position, any altitude (null with none), and whether altitude counts are kept:
  -- so the timeline and the Live scale never unpack the record.
  max_km REAL,
  has_alt INTEGER NOT NULL DEFAULT 0,
  -- Low-altitude steps were counted for all of the period (v6; not before, nor for a period
  -- already under way at the upgrade).
  has_low INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tier, start)
) WITHOUT ROWID;

-- The period's cells (72 slices × 10 km rings), reach per slice and altitude
-- band, and (hours and days) airborne positions by direction, ring and 1,000 ft:
-- one compressed record (period-codec.ts).
CREATE TABLE IF NOT EXISTS period_data (
  tier INTEGER NOT NULL,
  start INTEGER NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (tier, start)
) WITHOUT ROWID;

-- The period's low-altitude steps (period-codec.ts, encodeLow): cells' airborne positions below
-- 10,000 ft by 1,000 ft, for the 3D view only, so other reads never touch them. Since v6. Whether a
-- period has steps at all is periods.has_low: one with it and no row had nothing below 10,000 ft.
CREATE TABLE IF NOT EXISTS period_low (
  tier INTEGER NOT NULL,
  start INTEGER NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (tier, start)
) WITHOUT ROWID;

-- Before v5: the collector's unfinished periods in one row. Read once on upgrade, then emptied.
CREATE TABLE IF NOT EXISTS checkpoint (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  time REAL NOT NULL,
  data BLOB NOT NULL
);

-- The collector's unfinished periods (gzipped JSON), one row per tier, each
-- saved in the same transaction as the periods that closed before it. The
-- block's row also holds the uptime and last gain.
CREATE TABLE IF NOT EXISTS checkpoint_parts (
  tier INTEGER PRIMARY KEY,
  time REAL NOT NULL,
  data BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS stats (
  time INTEGER PRIMARY KEY,
  gain_db REAL,
  signal_dbfs REAL,
  noise_dbfs REAL,
  peak_signal_dbfs REAL,
  strong_signals INTEGER,
  messages_valid INTEGER,
  positions INTEGER,
  max_distance_m REAL,
  aircraft_with_pos INTEGER
);

CREATE TABLE IF NOT EXISTS markers (
  id INTEGER PRIMARY KEY,
  time INTEGER NOT NULL,
  source TEXT NOT NULL,   -- 'auto' or 'manual'
  kind TEXT NOT NULL,     -- auto: gain, feed_down, feed_up, restart, paused, resumed, history_stopped, history_saved; manual: a category
  label TEXT NOT NULL,
  notes TEXT,
  data TEXT               -- JSON details
);
CREATE INDEX IF NOT EXISTS markers_time ON markers (time);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;
`;

/** Categories for markers added by hand. */
export const MARKER_CATEGORIES = ["gain", "antenna", "cable", "filter", "sdr", "location", "other"] as const;
export type MarkerCategory = (typeof MARKER_CATEGORIES)[number];

export interface MarkerRecord {
  id: number;
  time: number;
  source: "auto" | "manual";
  /** Manual: a category. Auto: gain, feed_down, feed_up, restart, paused or resumed. */
  kind: string;
  label: string;
  notes: string | null;
  data: Record<string, unknown> | null;
}

/** Gain changes closer together than this belong to one run, and one marker. */
export const GAIN_RUN_GAP_S = 30 * 60;
const GAIN_RUN_MAX_STEPS = 200;

export interface GainRun {
  fromDb: number;
  toDb: number;
  firstTime: number;
  lastTime: number;
  changes: number;
  /** Each change: when, and the gain it went to (the last GAIN_RUN_MAX_STEPS). */
  steps: { time: number; db: number }[];
  /** The label as last generated, to tell whether the user has edited it. */
  autoLabel?: string;
}

export function gainRunLabel(r: GainRun): string {
  if (r.changes <= 1) return `gain ${r.fromDb} to ${r.toDb}`;
  const minutes = Math.max(1, Math.round((r.lastTime - r.firstTime) / 60));
  const span = minutes >= 120 ? `${Math.round(minutes / 6) / 10} h` : `${minutes} min`;
  // Autogain often steps away and comes back: say so rather than "40.2 to 40.2".
  if (r.fromDb === r.toDb) return `gain ${r.fromDb} and back, ${r.changes} changes over ${span}`;
  return `gain ${r.fromDb} to ${r.toDb}, ${r.changes} changes over ${span}`;
}

function fmtDuration(s: number): string {
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 90 * 60) return `${Math.round(s / 60)} min`;
  if (s < 48 * 3600) return `${Math.round(s / 360) / 10} h`;
  return `${Math.round(s / 8640) / 10} days`;
}

export function markerLabel(m: AutoMarker): string {
  switch (m.kind) {
    case "gain":
      return `gain ${m.fromDb} to ${m.toDb}`;
    case "feed_down":
      return "feed down";
    case "feed_up":
      return `feed back after ${Math.round(m.downSeconds)} s`;
    case "restart":
      return "receiver software restarted";
    case "paused":
      return "recording paused";
    case "resumed":
      return `recording resumed after ${fmtDuration(m.pausedSeconds)}`;
    case "history_stopped":
      return "history not saved: drive nearly full";
    case "history_saved":
      return `history saved again after ${fmtDuration(m.stoppedSeconds)}`;
  }
}

/** A receiver stats row as stored. */
export interface StatsRow {
  time: number;
  gainDb: number | null;
  signalDbfs: number | null;
  noiseDbfs: number | null;
  peakSignalDbfs: number | null;
  strongSignals: number | null;
  messagesValid: number | null;
  positions: number | null;
  maxDistanceM: number | null;
  aircraftWithPos: number | null;
}

/** Stats rows held at most before they're written anyway (normally they go with each block). */
const STATS_HELD_MAX = 15;
/** While writes keep failing, keep at most a day of them; the oldest go first. */
const STATS_KEPT_MAX = 1440;

/** PRAGMA auto_vacuum's value for incremental. */
const INCREMENTAL = 2;
/** Free pages are handed back when they're more than this share of the file, and at least this many (4 MB). */
const GIVE_BACK_FRACTION = 0.2;
const MIN_GIVE_BACK_PAGES = 1024;

export class Store implements CollectorSink {
  readonly db: Database.Database;
  private stmts;
  /** Statements by their SQL, prepared once (the ones used now and then; the busiest are in `stmts`). */
  private readonly cached = new Map<string, Database.Statement>();
  private sql(text: string): Database.Statement {
    let st = this.cached.get(text);
    if (!st) this.cached.set(text, (st = this.db.prepare(text)));
    return st;
  }
  private upgradedFrom: number | null = null;
  /** Receiver stats not written yet: they go with each block, not one write a minute. */
  private heldStats: StatsRow[] = [];

  constructor(path: string) {
    this.db = new Database(path);
    // Free pages can be handed back to the drive bit by bit (E13): set before the first table, so a new
    // file starts that way; an existing one is converted below, once.
    if (this.db.pragma("page_count", { simple: true }) === 0) this.db.pragma("auto_vacuum = INCREMENTAL");
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    const version = this.db.pragma("user_version", { simple: true }) as number;
    if (version > SCHEMA_VERSION) throw new Error(`Database schema ${version} is newer than this version of the tool supports`);
    if (version > 0 && version < SCHEMA_VERSION && path !== ":memory:") this.backup(path, version);
    // Columns added to periods in v5 must exist before SCHEMA's CREATE IF NOT EXISTS is skipped for it.
    if (version > 0 && version < 6) this.addPeriodColumns();
    this.db.exec(SCHEMA);
    this.migrate(version);
    this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
    if (path !== ":memory:") this.useIncrementalVacuum(path);
    this.refreshGainLabels();

    // A period can be written twice if the collector restarts part-way through it.
    // Counts add up; unique aircraft and reach can't be merged exactly, so the
    // larger value is kept (a lower bound) and 'writes' records that it happened.
    this.stmts = {
      period: this.db.prepare(`
        INSERT INTO periods (tier, start, end, positions, unique_aircraft, polls_ok, polls_failed, max_km, has_alt, has_low)
        VALUES (@tier, @start, @end, @positions, @uniqueAircraft, @pollsOk, @pollsFailed, @maxKm, @hasAlt, @hasLow)
        ON CONFLICT (tier, start) DO UPDATE SET
          positions = positions + excluded.positions,
          unique_aircraft = max(unique_aircraft, excluded.unique_aircraft),
          polls_ok = coalesce(polls_ok, 0) + coalesce(excluded.polls_ok, 0),
          polls_failed = coalesce(polls_failed, 0) + coalesce(excluded.polls_failed, 0),
          writes = writes + 1,
          max_km = excluded.max_km,
          has_alt = excluded.has_alt,
          -- Both writes must have counted steps throughout.
          has_low = min(has_low, excluded.has_low)`),
      periodData: this.db.prepare("SELECT data FROM period_data WHERE tier = ? AND start = ?"),
      putData: this.db.prepare("INSERT OR REPLACE INTO period_data (tier, start, data) VALUES (?, ?, ?)"),
      periodLow: this.db.prepare("SELECT data FROM period_low WHERE tier = ? AND start = ?"),
      putLow: this.db.prepare("INSERT OR REPLACE INTO period_low (tier, start, data) VALUES (?, ?, ?)"),
      checkpointPart: this.db.prepare("INSERT OR REPLACE INTO checkpoint_parts (tier, time, data) VALUES (?, ?, ?)"),
      stats: this.db.prepare(`
        INSERT OR REPLACE INTO stats (time, gain_db, signal_dbfs, noise_dbfs, peak_signal_dbfs, strong_signals, messages_valid, positions, max_distance_m, aircraft_with_pos)
        VALUES (@time, @gainDb, @signalDbfs, @noiseDbfs, @peakSignalDbfs, @strongSignals, @messagesValid, @positions, @maxDistanceM, @aircraftWithPos)`),
      marker: this.db.prepare(`
        INSERT INTO markers (time, source, kind, label, notes, data) VALUES (@time, @source, @kind, @label, @notes, @data)`),
    };
  }

  /**
   * Keep a copy of the database as it is, before upgrading it. Refuses (throws)
   * rather than upgrade without one: when the drive is too full for the copy,
   * the station waits, saying how much room it needs. An existing copy for the
   * same format is kept: an earlier start made it and the upgrade didn't finish.
   */
  private backup(path: string, version: number): void {
    const dest = backupPath(path, version);
    if (existsSync(dest)) return;
    const pageSize = this.db.pragma("page_size", { simple: true }) as number;
    const used = ((this.db.pragma("page_count", { simple: true }) as number) - (this.db.pragma("freelist_count", { simple: true }) as number)) * pageSize;
    const fs = statfsSync(path);
    const free = fs.bavail * fs.bsize;
    if (free < used + BACKUP_SPARE_BYTES) {
      const mb = (n: number) => `${Math.ceil(n / 1024 / 1024)} MB`;
      this.db.close();
      throw new Error(
        `this version stores data in a new format, and keeps a copy of the old one first: that needs about ${mb(used + BACKUP_SPARE_BYTES)} free, and there's ${mb(free)}. Free up some space and restart.`,
      );
    }
    // A consistent copy even with the WAL, and compact. Written under a temporary name, so a
    // crash part-way never leaves something that looks like a finished backup.
    const tmp = `${dest}.partial`;
    rmSync(tmp, { force: true });
    this.db.prepare("VACUUM INTO ?").run(tmp);
    renameSync(tmp, dest);
    this.upgradedFrom = version;
  }

  /** The format this database was upgraded from on opening, when a backup was made of it; null otherwise. */
  get backedUpFrom(): number | null {
    return this.upgradedFrom;
  }

  private addPeriodColumns(): void {
    const cols = (this.db.prepare("PRAGMA table_info(periods)").all() as { name: string }[]).map((c) => c.name);
    if (cols.length === 0) return; // no periods table yet: SCHEMA makes it whole
    if (!cols.includes("max_km")) this.db.exec("ALTER TABLE periods ADD COLUMN max_km REAL");
    if (!cols.includes("has_alt")) this.db.exec("ALTER TABLE periods ADD COLUMN has_alt INTEGER NOT NULL DEFAULT 0");
    if (!cols.includes("has_low")) this.db.exec("ALTER TABLE periods ADD COLUMN has_low INTEGER NOT NULL DEFAULT 0");
  }

  /** Bring a database from an older version up to date. Existing data is kept exactly. */
  private migrate(from: number): void {
    if (from === 0) return; // new database: SCHEMA already has everything
    // v2: aircraft-seconds and messages per cell (older rows: 0, "not measured"). v3: altitude counts.
    // v4: the checkpoint. v5: the checkpoint by period (checkpoint_parts; the old row is read by
    // loadCheckpoint), and each period as one compressed record instead of a row per cell.
    // v6: low-altitude steps (period_low, made by SCHEMA); older periods have none.
    if (from < 5) this.toRecords();
  }

  /**
   * Turn the row-per-cell tables into one record per period, in one transaction.
   * Every record is unpacked again and checked against the rows it came from
   * before the rows are dropped: any difference stops the upgrade with nothing
   * changed (and the backup made before it still there).
   */
  private toRecords(): void {
    const has = (t: string) => this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) !== undefined;
    const cellCols = has("cells") ? (this.db.prepare("PRAGMA table_info(cells)").all() as { name: string }[]).map((c) => c.name) : [];
    const sec = cellCols.includes("aircraft_seconds") ? "aircraft_seconds" : "0";
    const msg = cellCols.includes("messages") ? "messages" : "0";
    const cellsOf = has("cells")
      ? this.db.prepare(
          `SELECT slice, ring, positions, unique_aircraft AS uniqueAircraft, min_alt_ft AS minAltFt, rssi_sum AS rssiSum, rssi_count AS rssiCount,
                  band0, band1, band2, ${sec} AS aircraftSeconds, ${msg} AS messages
           FROM cells WHERE tier = ? AND start = ? ORDER BY slice, ring`,
        )
      : null;
    const reachOf = has("reach")
      ? this.db.prepare("SELECT slice, band, positions, max_km AS maxKm, p995_km AS p995Km FROM reach WHERE tier = ? AND start = ? ORDER BY slice, band")
      : null;
    const altOf = has("alt_hist")
      ? this.db.prepare("SELECT dir, ring, alt_bin AS altBin, positions FROM alt_hist WHERE tier = ? AND start = ? ORDER BY dir, ring, alt_bin")
      : null;
    const insert = this.db.prepare("INSERT OR REPLACE INTO period_data (tier, start, data) VALUES (?, ?, ?)");
    const update = this.db.prepare("UPDATE periods SET max_km = ?, has_alt = ? WHERE tier = ? AND start = ?");
    type CellSql = Omit<CellRow, "bandPositions"> & { band0: number; band1: number; band2: number };

    this.db.transaction(() => {
      for (const { tier, start } of this.db.prepare("SELECT tier, start FROM periods ORDER BY tier, start").all() as { tier: number; start: number }[]) {
        const data: PeriodData = {
          cells: ((cellsOf?.all(tier, start) ?? []) as CellSql[]).map(({ band0, band1, band2, ...c }) => ({ ...c, bandPositions: [band0, band1, band2] })),
          reach: (reachOf?.all(tier, start) ?? []) as ReachRow[],
          alt: (altOf?.all(tier, start) ?? []) as AltRow[],
        };
        const blob = encodePeriod(data);
        const back = decodePeriod(blob);
        if (!samePeriod(back, data)) throw new Error(`upgrading the data: period ${tier}/${start} didn't read back the same, so nothing was changed`);
        insert.run(tier, start, blob);
        update.run(farthest(data.reach), data.alt.length > 0 ? 1 : 0, tier, start);
      }
      for (const t of ["cells", "reach", "alt_hist"]) this.db.exec(`DROP TABLE IF EXISTS ${t}`);
    })();
    // Give the space back. Needs room for the new, much smaller copy: skipped if there isn't, and the
    // freed pages are reused as data comes in instead. Switches to incremental vacuum on the way.
    try {
      this.db.pragma("auto_vacuum = INCREMENTAL");
      this.db.exec("VACUUM");
      // VACUUM goes through the WAL: hand that space back too.
      this.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // not enough room, or busy: fine
    }
  }

  /**
   * A file from before E13 has auto_vacuum off, so space freed by the retention limits is never handed
   * back. Turning it on takes one VACUUM (a rewrite: about 35 ms for 13 MB), done once, when there's room
   * for the copy it makes; otherwise it's tried again at the next start.
   */
  private useIncrementalVacuum(path: string): void {
    if (this.db.pragma("auto_vacuum", { simple: true }) === INCREMENTAL) return;
    try {
      const bytes = (this.db.pragma("page_count", { simple: true }) as number) * (this.db.pragma("page_size", { simple: true }) as number);
      const fs = statfsSync(path);
      if (fs.bavail * fs.bsize < 3 * bytes) return;
      this.db.pragma("auto_vacuum = INCREMENTAL");
      this.db.exec("VACUUM");
      this.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // busy or no room: next start
    }
  }

  /**
   * Hand free pages back to the drive, but only when they're more than a fifth of the file: below that
   * they're reused as new data comes in, and giving them back would only make the file grow again.
   * After a retention limit is lowered, say. A millisecond or two per few MB.
   */
  private giveBackSpace(): void {
    if (this.db.pragma("auto_vacuum", { simple: true }) !== INCREMENTAL) return;
    const pages = this.db.pragma("page_count", { simple: true }) as number;
    const free = this.db.pragma("freelist_count", { simple: true }) as number;
    if (free < MIN_GIVE_BACK_PAGES || free < pages * GIVE_BACK_FRACTION) return;
    this.db.pragma("incremental_vacuum");
    this.db.pragma("wal_checkpoint(TRUNCATE)");
  }

  periodClosed(tier: Tier, s: PeriodSnapshot, uptime?: Uptime): void {
    const t = TIER_CODE[tier];
    const start = Math.round(s.start);
    let data: PeriodData = { cells: s.cells, reach: s.reach, alt: tier !== "block" ? (s.altHist ?? []) : [] };
    // Steps for only part of the period (under way at the upgrade) would look like less low traffic: none kept.
    const hasLow = s.low !== undefined;
    let low = s.low ?? [];
    const write = this.db.transaction(() => {
      // Written before (a restart part-way through, in older versions): add to it.
      const old = this.stmts.periodData.get(t, start) as { data: Buffer } | undefined;
      if (old) data = mergePeriods(decodePeriod(old.data), data);
      const oldLow = old ? (this.stmts.periodLow.get(t, start) as { data: Buffer } | undefined) : undefined;
      if (oldLow) low = mergeLow(decodeLow(oldLow.data), low);
      if (hasLow && low.length > 0) this.stmts.putLow.run(t, start, encodeLow(low));
      this.stmts.period.run({
        tier: t,
        start,
        end: Math.round(s.end),
        positions: s.positions,
        uniqueAircraft: s.uniqueAircraft,
        pollsOk: uptime?.pollsOk ?? null,
        pollsFailed: uptime?.pollsFailed ?? null,
        maxKm: farthest(data.reach),
        hasAlt: data.alt.length > 0 ? 1 : 0,
        hasLow: hasLow ? 1 : 0,
      });
      this.stmts.putData.run(t, start, encodePeriod(data));
    });
    write();
  }

  /** A stored period's cells, reach and altitude counts, or null when it isn't stored. */
  readPeriod(tier: Tier | number, start: number): PeriodData | null {
    const row = this.stmts.periodData.get(typeof tier === "number" ? tier : TIER_CODE[tier], start) as { data: Buffer } | undefined;
    return row ? decodePeriod(row.data) : null;
  }

  /** A stored period's low-altitude steps: empty when it had none, or is from before v6. */
  readLow(tier: Tier | number, start: number): LowRow[] {
    const row = this.stmts.periodLow.get(typeof tier === "number" ? tier : TIER_CODE[tier], start) as { data: Buffer } | undefined;
    return row ? decodeLow(row.data) : [];
  }

  /** The same as columns, for adding many periods up quickly. */
  readColumns(tier: number, start: number): PeriodColumns | null {
    const row = this.stmts.periodData.get(tier, start) as { data: Buffer } | undefined;
    return row ? decodeColumns(row.data) : null;
  }

  statsMinute(time: number, s: StatsMinute): void {
    this.heldStats.push({
      time: Math.round(time),
      gainDb: s.gainDb ?? null,
      signalDbfs: s.signalDbfs ?? null,
      noiseDbfs: s.noiseDbfs ?? null,
      peakSignalDbfs: s.peakSignalDbfs ?? null,
      strongSignals: s.strongSignals ?? null,
      messagesValid: s.messagesValid ?? null,
      positions: s.positions ?? null,
      maxDistanceM: s.maxDistanceM ?? null,
      aircraftWithPos: s.aircraftWithPos ?? null,
    });
    if (this.heldStats.length > STATS_KEPT_MAX) this.heldStats.splice(0, this.heldStats.length - STATS_KEPT_MAX);
    if (this.heldStats.length >= STATS_HELD_MAX) this.writeStats();
  }

  /** Stats received but not written yet, for reads that reach the last few minutes. */
  get pendingStats(): readonly StatsRow[] {
    return this.heldStats;
  }

  /** Write the held stats rows. A crash loses at most the minutes since the last block. */
  writeStats(): void {
    if (this.heldStats.length === 0) return;
    const n = this.db.transaction(() => this.insertHeldStats())();
    this.heldStats.splice(0, n);
  }

  /**
   * Insert the held rows, inside the caller's transaction, and return how many:
   * the caller drops them from memory only once that transaction has committed,
   * so a failed write keeps them for the next one.
   */
  private insertHeldStats(): number {
    const rows = this.heldStats.slice();
    for (const r of rows) this.stmts.stats.run(r);
    return rows.length;
  }

  marker(m: AutoMarker): void {
    if (m.kind === "gain") {
      this.gainMarker(m);
      return;
    }
    const { kind, time, ...data } = m;
    this.stmts.marker.run({
      time: Math.round(time),
      source: "auto",
      kind,
      label: markerLabel(m),
      notes: null,
      data: JSON.stringify(data),
    });
  }

  /**
   * Gain changes close together (autogain stepping, or several manual tries)
   * are collapsed into one marker: a change within GAIN_RUN_GAP_S of the last
   * change in a run updates that run's marker. Kept in the database, so a run
   * survives a collector restart. A label the user has edited is kept.
   */
  private gainMarker(m: Extract<AutoMarker, { kind: "gain" }>): void {
    const time = Math.round(m.time);
    const last = this
      .sql("SELECT id, label, data FROM markers WHERE source = 'auto' AND kind = 'gain' ORDER BY time DESC, id DESC LIMIT 1")
      .get() as { id: number; label: string; data: string | null } | undefined;
    const run = last?.data ? (JSON.parse(last.data) as Partial<GainRun>) : null;

    if (last && run?.steps && run.lastTime !== undefined && run.fromDb !== undefined && time - run.lastTime <= GAIN_RUN_GAP_S && time >= run.lastTime) {
      const steps = [...run.steps, { time, db: m.toDb }].slice(-GAIN_RUN_MAX_STEPS);
      const changes = (run.changes ?? run.steps.length) + 1;
      const next: GainRun = { fromDb: run.fromDb, toDb: m.toDb, firstTime: run.firstTime ?? time, lastTime: time, changes, steps };
      const userEdited = run.autoLabel !== undefined && last.label !== run.autoLabel;
      next.autoLabel = gainRunLabel(next);
      this
        .sql("UPDATE markers SET label = ?, data = ? WHERE id = ?")
        .run(userEdited ? last.label : next.autoLabel, JSON.stringify(next), last.id);
      return;
    }

    const first: GainRun = { fromDb: m.fromDb, toDb: m.toDb, firstTime: time, lastTime: time, changes: 1, steps: [{ time, db: m.toDb }] };
    first.autoLabel = gainRunLabel(first);
    this.stmts.marker.run({ time, source: "auto", kind: "gain", label: first.autoLabel, notes: null, data: JSON.stringify(first) });
  }

  /**
   * Re-word automatic gain-run labels written by an older version (for example
   * "40.2 to 40.2" is now "40.2 and back"). Labels the user has edited are kept.
   */
  private refreshGainLabels(): void {
    const rows = this.sql("SELECT id, label, data FROM markers WHERE source = 'auto' AND kind = 'gain' AND data IS NOT NULL").all() as {
      id: number;
      label: string;
      data: string;
    }[];
    const update = this.sql("UPDATE markers SET label = ?, data = ? WHERE id = ?");
    this.db.transaction(() => {
      for (const r of rows) {
        let run: GainRun;
        try {
          run = JSON.parse(r.data) as GainRun;
        } catch {
          continue;
        }
        if (run.autoLabel === undefined || r.label !== run.autoLabel || run.firstTime === undefined) continue;
        const label = gainRunLabel(run);
        if (label !== r.label) update.run(label, JSON.stringify({ ...run, autoLabel: label }), r.id);
      }
    })();
  }

  listMarkers(from = -Infinity, to = Infinity): MarkerRecord[] {
    const rows = this
      .sql("SELECT id, time, source, kind, label, notes, data FROM markers WHERE time >= ? AND time < ? ORDER BY time DESC, id DESC")
      .all(Number.isFinite(from) ? from : -1e12, Number.isFinite(to) ? to : 1e12) as (Omit<MarkerRecord, "data"> & { data: string | null })[];
    return rows.map((r) => ({ ...r, data: r.data ? (JSON.parse(r.data) as Record<string, unknown>) : null }));
  }

  getMarker(id: number): MarkerRecord | null {
    const r = this.sql("SELECT id, time, source, kind, label, notes, data FROM markers WHERE id = ?").get(id) as
      | (Omit<MarkerRecord, "data"> & { data: string | null })
      | undefined;
    return r ? { ...r, data: r.data ? (JSON.parse(r.data) as Record<string, unknown>) : null } : null;
  }

  addMarker(m: { time: number; kind: string; label: string; notes: string | null }): MarkerRecord {
    const info = this
      .sql("INSERT INTO markers (time, source, kind, label, notes, data) VALUES (?, 'manual', ?, ?, ?, NULL)")
      .run(Math.round(m.time), m.kind, m.label, m.notes);
    return this.getMarker(Number(info.lastInsertRowid))!;
  }

  /** Changes a marker's time, category, label or notes. Automatic markers keep their kind and time. */
  updateMarker(id: number, patch: { time?: number; kind?: string; label?: string; notes?: string | null }): MarkerRecord | null {
    const m = this.getMarker(id);
    if (!m) return null;
    const manual = m.source === "manual";
    this.sql("UPDATE markers SET time = ?, kind = ?, label = ?, notes = ? WHERE id = ?").run(
      manual && patch.time !== undefined ? Math.round(patch.time) : m.time,
      manual && patch.kind !== undefined ? patch.kind : m.kind,
      patch.label ?? m.label,
      patch.notes !== undefined ? patch.notes : m.notes,
      id,
    );
    return this.getMarker(id);
  }

  deleteMarker(id: number): boolean {
    return this.sql("DELETE FROM markers WHERE id = ?").run(id).changes > 0;
  }

  /** Periods that just finished and the checkpoint after them, in one transaction. */
  periodsClosed(closed: ClosedPeriod[], checkpoint: CollectorCheckpoint | null): void {
    let stats = 0;
    this.db.transaction(() => {
      for (const c of closed) this.periodClosed(c.tier, c.snapshot, c.uptime);
      if (checkpoint) this.saveCheckpointParts(checkpoint);
      stats = this.insertHeldStats();
    })();
    this.heldStats.splice(0, stats);
  }

  /**
   * Save the parts of the checkpoint given; parts left out keep their last save.
   * Returns the compressed size in bytes. Level 1: the hour and day can be a few
   * MB of JSON, and level 6 takes several times longer for a little less.
   */
  saveCheckpoint(cp: CollectorCheckpoint): number {
    let bytes = 0;
    let stats = 0;
    this.db.transaction(() => {
      bytes = this.saveCheckpointParts(cp);
      stats = this.insertHeldStats();
    })();
    this.heldStats.splice(0, stats);
    return bytes;
  }

  /** Inside the caller's transaction. */
  private saveCheckpointParts(cp: CollectorCheckpoint): number {
    let bytes = 0;
    for (const [tier, part] of Object.entries(cp.open) as [Tier, NonNullable<CollectorCheckpoint["open"][Tier]>][]) {
      const body = tier === "block" ? { ...part, timeZone: cp.timeZone, uptime: cp.uptime, lastGain: cp.lastGain } : part;
      const data = gzipSync(JSON.stringify({ version: 2, ...body }), { level: 1 });
      this.stmts.checkpointPart.run(TIER_CODE[tier], part.time, data);
      bytes += data.length;
    }
    this.sql("DELETE FROM checkpoint").run();
    return bytes;
  }

  /** The saved checkpoint, or null when there's none. Throws when it can't be read. */
  loadCheckpoint(): CollectorCheckpoint | null {
    const rows = this.sql("SELECT tier, data FROM checkpoint_parts").all() as { tier: number; data: Buffer }[];
    if (rows.length === 0) {
      // From before v5: one row, all periods as of one time.
      const row = this.sql("SELECT data FROM checkpoint WHERE id = 1").get() as { data: Buffer } | undefined;
      if (!row) return null;
      const cp = JSON.parse(gunzipSync(row.data).toString("utf8")) as CheckpointV1;
      if (cp.version !== 1) throw new Error(`unknown checkpoint version ${String(cp.version)}`);
      return fromCheckpointV1(cp);
    }
    const tierOf = (code: number) => (Object.entries(TIER_CODE) as [Tier, number][]).find(([, c]) => c === code)?.[0];
    const cp: CollectorCheckpoint = { version: 2, time: -Infinity, timeZone: "", open: {}, uptime: { pollsOk: 0, pollsFailed: 0 } };
    for (const r of rows) {
      const tier = tierOf(r.tier);
      const part = JSON.parse(gunzipSync(r.data).toString("utf8")) as {
        version: number;
        time: number;
        state: AccumulatorState;
        timeZone?: string;
        uptime?: Uptime;
        lastGain?: number;
      };
      if (part.version !== 2 || !tier) throw new Error(`unknown checkpoint part version ${String(part.version)}`);
      cp.open[tier] = { time: part.time, state: part.state };
      cp.time = Math.max(cp.time, part.time);
      if (tier === "block") {
        cp.timeZone = part.timeZone ?? "";
        cp.uptime = part.uptime ?? cp.uptime;
        cp.lastGain = part.lastGain;
      }
    }
    if (!cp.timeZone) throw new Error("checkpoint has no block part");
    return cp;
  }

  /** Delete data older than the retention for each tier. Days of 0 or less keep forever. */
  prune(now: number, retentionDays: Record<Tier, number>): void {
    const run = this.db.transaction(() => {
      for (const [tier, days] of Object.entries(retentionDays) as [Tier, number][]) {
        if (days <= 0) continue;
        const cutoff = Math.round(now - days * 86400);
        const t = TIER_CODE[tier];
        for (const table of ["periods", "period_data", "period_low"]) {
          this.sql(`DELETE FROM ${table} WHERE tier = ? AND start < ?`).run(t, cutoff);
        }
      }
      // Receiver stats are small (one row a minute), so they're kept as long as hourly data.
      const statsDays = retentionDays.hour;
      if (statsDays > 0) this.sql("DELETE FROM stats WHERE time < ?").run(Math.round(now - statsDays * 86400));
    });
    run();
    this.giveBackSpace();
  }

  close(): void {
    this.writeStats();
    this.db.close();
  }
}

/** The farthest position in a period, any altitude; null with no positions. */
function farthest(reach: readonly ReachRow[]): number | null {
  let m: number | null = null;
  for (const r of reach) if (r.band === -1 && (m === null || r.maxKm > m)) m = r.maxKm;
  return m;
}

/** Exactly the same rows, value for value, in the same order (the codec sorts; the rows checked here are read sorted). */
function samePeriod(a: PeriodData, b: PeriodData): boolean {
  const same = <T extends object>(x: T[], y: T[], keys: (keyof T)[]) =>
    x.length === y.length && x.every((r, i) => keys.every((k) => Object.is(r[k], y[i]![k])));
  return (
    same(a.cells, b.cells, ["slice", "ring", "positions", "uniqueAircraft", "minAltFt", "rssiSum", "rssiCount", "aircraftSeconds", "messages"]) &&
    a.cells.every((c, i) => c.bandPositions.every((v, j) => v === b.cells[i]!.bandPositions[j])) &&
    same(a.reach, b.reach, ["slice", "band", "positions", "maxKm", "p995Km"]) &&
    same(a.alt, b.alt, ["dir", "ring", "altBin", "positions"])
  );
}
