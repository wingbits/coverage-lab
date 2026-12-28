// How big a station's data gets once the retention limits are reached: what a
// 10-minute block, an hour and a day take, measured from its own database,
// times how many periods each limit keeps. Tiers kept forever (a limit of 0)
// keep growing, so they're given as growth per year instead.
//
// Cheap enough to run on a Pi with a large database: record sizes are averaged
// over the most recent periods only, through the primary key, and the bytes a
// row takes are measured with dbstat only while the database is small (dbstat
// reads every page), then kept.

import type Database from "better-sqlite3";
import type { Tier } from "../collector/periods.ts";
import { TIER_CODE } from "../store/db.ts";

const TIERS: Tier[] = ["block", "hour", "day"];
const PERIODS_PER_DAY: Record<Tier, number> = { block: 144, hour: 24, day: 1 };
/** How many recent periods to count rows over: a day of blocks, a day of hours, a week of days. */
const SAMPLE: Record<Tier, number> = { block: 144, hour: 24, day: 7 };
/** Bytes a row takes on disk, page slack included, measured on a real station (December 2026). Used until measured here. */
const DEFAULT_ROW_BYTES: Record<string, number> = { periods: 48, stats: 53 };
/** A period's record on disk beyond its own length: key, row header and page slack. */
const RECORD_OVERHEAD_BYTES = 24;
const RECORD_SLACK = 1.1;
/** Measure row sizes with dbstat only below this size: above it the scan would hold up polling. */
const MEASURE_BELOW_BYTES = 200 * 1024 * 1024;
/** The checkpoint grows through the day to about this much; the journal and WAL are measured. */
const CHECKPOINT_PEAK_BYTES = 1024 * 1024;
/** Fewer days of data than this, and the estimate is rough. */
const SETTLED_DAYS = 3;

export interface Retention {
  block: number;
  hour: number;
  day: number;
}

export interface Estimate {
  /** Bytes it'll take once every limit is reached (tiers kept forever counted as they are now). */
  fullBytes: number;
  /** Growth per year after that, from tiers kept forever. 0 when every tier has a limit. */
  perYearBytes: number;
  /** Days of data it's based on. */
  daysOfData: number;
  /** True while there's too little data for a steady figure. */
  rough: boolean;
}

/** Row sizes measured for a database, kept for the life of the process. */
const measured = new WeakMap<Database.Database, Record<string, number>>();

function rowBytes(db: Database.Database): Record<string, number> {
  const known = measured.get(db);
  if (known) return known;
  const { page_count: pages } = db.prepare("PRAGMA page_count").get() as { page_count: number };
  const { page_size: pageSize } = db.prepare("PRAGMA page_size").get() as { page_size: number };
  if (pages * pageSize > MEASURE_BELOW_BYTES) return DEFAULT_ROW_BYTES;
  const out = { ...DEFAULT_ROW_BYTES };
  try {
    for (const table of Object.keys(DEFAULT_ROW_BYTES)) {
      const { rows } = db.prepare(`SELECT count(*) AS rows FROM ${table}`).get() as { rows: number };
      // Too few rows to say: keep the default.
      if (rows < 500) continue;
      const { bytes } = db.prepare("SELECT sum(pgsize) AS bytes FROM dbstat WHERE name = ?").get(table) as { bytes: number | null };
      if (bytes) out[table] = bytes / rows;
    }
  } catch {
    // No dbstat in this SQLite build: the defaults will do.
    return DEFAULT_ROW_BYTES;
  }
  measured.set(db, out);
  return out;
}

/** Bytes one period of a tier takes, from its most recent periods; null when none is stored yet. */
function bytesPerPeriod(db: Database.Database, tier: Tier, sizes: Record<string, number>): number | null {
  const code = TIER_CODE[tier];
  const recent = db
    .prepare("SELECT start FROM periods WHERE tier = ? ORDER BY start DESC LIMIT ?")
    .all(code, SAMPLE[tier]) as { start: number }[];
  if (recent.length === 0) return null;
  const since = recent[recent.length - 1]!.start;
  // The period's record and its low-altitude steps (v6).
  const { bytes } = db
    .prepare(
      "SELECT (SELECT coalesce(sum(length(data)), 0) FROM period_data WHERE tier = @code AND start >= @since) + (SELECT coalesce(sum(length(data)) + count(*) * " +
        RECORD_OVERHEAD_BYTES +
        ", 0) FROM period_low WHERE tier = @code AND start >= @since) AS bytes",
    )
    .get({ code, since }) as { bytes: number | null };
  return sizes.periods! + ((bytes ?? 0) / recent.length + RECORD_OVERHEAD_BYTES) * RECORD_SLACK;
}

/**
 * Estimate a station's size at its limits. `overheadBytes` is what isn't
 * stored data and stays about the same (the Live journal, the WAL).
 */
export function estimateStation(db: Database.Database, retention: Retention, overheadBytes: number, now: number): Estimate {
  const sizes = rowBytes(db);
  const first = db.prepare("SELECT min(start) AS first FROM periods").get() as { first: number | null };
  const daysOfData = first.first === null ? 0 : Math.max(0, (now - first.first) / 86400);

  const per: Record<Tier, number | null> = { block: null, hour: null, day: null };
  for (const tier of TIERS) per[tier] = bytesPerPeriod(db, tier, sizes);
  // Before its first full day, a day is about 1.35 hours' worth (more cells are
  // reached in a day than in any one hour); before its first hour, about 2 blocks.
  per.hour ??= per.block === null ? null : per.block * 2;
  per.day ??= per.hour === null ? null : per.hour * 1.35;

  let fullBytes = overheadBytes + CHECKPOINT_PEAK_BYTES;
  let perYearBytes = 0;
  const add = (bytesPerDay: number, days: number) => {
    if (days > 0) fullBytes += bytesPerDay * days;
    else perYearBytes += bytesPerDay * 365;
  };
  for (const tier of TIERS) {
    const p = per[tier];
    if (p !== null) add(p * PERIODS_PER_DAY[tier], retention[tier]);
  }
  // Receiver stats: a row a minute, kept as long as hourly data.
  add(1440 * sizes.stats!, retention.hour);

  // Tiers kept forever already hold what they hold: count that in now.
  for (const tier of TIERS) {
    if (retention[tier] > 0) continue;
    const { n } = db.prepare("SELECT count(*) AS n FROM periods WHERE tier = ?").get(TIER_CODE[tier]) as { n: number };
    fullBytes += n * (per[tier] ?? 0);
  }

  return {
    fullBytes: Math.round(fullBytes),
    perYearBytes: Math.round(perYearBytes),
    daysOfData,
    rough: daysOfData < SETTLED_DAYS || per.day === null || db.prepare("SELECT 1 FROM periods WHERE tier = ? LIMIT 1").get(TIER_CODE.day) === undefined,
  };
}
