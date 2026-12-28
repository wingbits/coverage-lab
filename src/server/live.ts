// What the Live page shows: the last 10, 30 or 60 minutes of coverage, the
// aircraft heard right now, the latest receiver stats and the feed's health.
// Held in memory, not in the database; the windows can be refilled after a
// restart from the journal (journal.ts).

import type { CellRow, ReachRow } from "../collector/accumulator.ts";
import { NM_TO_KM, type AircraftFeed, type StatsMinute } from "../collector/feed.ts";
import { altitude, type Position, type Presence } from "../collector/positions.ts";
import type { JournalBatch } from "./journal.ts";
import { SlidingWindows } from "./sliding.ts";

/** Window lengths the Live page offers, in seconds. */
export const LIVE_WINDOWS = [600, 1800, 3600];
export const LIVE_WINDOW_SECONDS = 600;

/** Aircraft whose position is older than this aren't drawn as "now". */
const CURRENT_MAX_AGE_S = 30;

export interface LiveAircraft {
  hex: string;
  flight?: string;
  distKm: number;
  bearing: number;
  altFt: number | null;
  rssi: number | null;
  /** Seconds since the position was received. */
  age: number;
}

export interface FeedStatus {
  ok: boolean;
  /** When the last poll worked, epoch seconds. */
  lastOk?: number;
  /** When the current run of failures started. */
  failingSince?: number;
  reason?: string;
  /** Recording is paused: not polled at all. */
  paused?: boolean;
}

export interface LiveSnapshot {
  time: number;
  windowSeconds: number;
  /** How far back the window's data goes: less than windowSeconds until the collector has run that long. */
  filledSeconds: number;
  /** When the collector was stopped, if that falls inside the window: no data was recorded then. */
  gap: { from: number; to: number; paused?: boolean } | null;
  feed: FeedStatus;
  stats: (StatsMinute & { time: number }) | null;
  /** Positions counted in the last 60 s. */
  positionsLastMinute: number;
  window: {
    positions: number;
    uniqueAircraft: number;
    cells: CellRow[];
    reach: ReachRow[];
  };
  /** Aircraft with a position in the last 30 s: a count, always given. */
  aircraftCount: number;
  /**
   * The aircraft themselves, only when asked for (?aircraft=1) and allowed
   * (SHOW_AIRCRAFT): with public flight tracking they give away where the station is.
   */
  aircraft?: LiveAircraft[];
  /** Farthest position in the last 24 h of stored data, for a steady chart scale. Added by the HTTP layer. */
  scaleKm?: number | null;
}

export class LiveState {
  private windows = new SlidingWindows(LIVE_WINDOWS);
  private startedAt: number | undefined;
  private restoredUntil: number | undefined;
  private gap: { from: number; to: number; paused?: boolean } | null = null;
  private current: LiveAircraft[] = [];
  private stats: (StatsMinute & { time: number }) | null = null;
  private feed: FeedStatus = { ok: false };

  addPositions(t: number, list: Position[], presence: Presence[] = []): void {
    if (this.restoredUntil !== undefined) {
      // The first poll after a restore: more than a few seconds since the last restored one means the collector was stopped.
      if (t - this.restoredUntil > 5) this.gap = { from: this.restoredUntil, to: t };
      this.restoredUntil = undefined;
    }
    this.startedAt ??= t;
    this.windows.add(t, list, presence);
  }

  /** Refill the windows from the journal on startup, before any new polls. */
  restore(batches: JournalBatch[]): void {
    if (batches.length === 0) return;
    for (const b of batches) this.windows.add(b.t, b.positions, b.presence);
    this.startedAt = batches[0]!.t;
    this.restoredUntil = batches[batches.length - 1]!.t;
  }

  setAircraft(feed: AircraftFeed): void {
    const out: LiveAircraft[] = [];
    for (const a of feed.aircraft) {
      if (a.r_dst === undefined || a.r_dir === undefined || a.seen_pos === undefined) continue;
      if (a.seen_pos > CURRENT_MAX_AGE_S) continue;
      out.push({
        hex: a.hex,
        flight: a.flight,
        distKm: a.r_dst * NM_TO_KM,
        bearing: a.r_dir,
        altFt: altitude(a),
        rssi: a.rssi ?? null,
        age: a.seen_pos,
      });
    }
    this.current = out;
  }

  setStats(t: number, s: StatsMinute): void {
    this.stats = { ...s, time: t };
  }

  /** The feed's health on its own, without building the windows. */
  snapshotFeed(): FeedStatus {
    return this.feed;
  }

  /** Aircraft heard with a position in the last few seconds. */
  get aircraftNow(): number {
    return this.current.length;
  }

  /** Recording paused: the feed isn't polled, and nothing current is shown. */
  setPaused(): void {
    this.feed = { ok: false, lastOk: this.feed.lastOk, paused: true };
    this.current = [];
  }

  /** Recording resumed after a pause: the windows show the stretch with no data. */
  resumed(from: number, to: number): void {
    this.gap = { from, to, paused: true };
    // Restarted while paused: the stretch since the last restored poll is the pause, not a stopped collector.
    this.restoredUntil = undefined;
    this.feed = { ok: false, lastOk: this.feed.lastOk };
  }

  setStatus(t: number, ok: boolean, reason?: string): void {
    if (ok) {
      this.feed = { ok: true, lastOk: t };
    } else {
      this.feed = { ok: false, lastOk: this.feed.lastOk, failingSince: this.feed.failingSince ?? t, reason };
    }
  }

  snapshot(t: number, windowSeconds = LIVE_WINDOW_SECONDS, opts: { aircraft?: boolean } = {}): LiveSnapshot {
    if (!LIVE_WINDOWS.includes(windowSeconds)) windowSeconds = LIVE_WINDOW_SECONDS;
    const w = this.windows.snapshot(t, windowSeconds);
    return {
      time: t,
      windowSeconds,
      filledSeconds: this.startedAt === undefined ? 0 : Math.min(windowSeconds, t - this.startedAt),
      gap: this.gap && this.gap.to > t - windowSeconds ? this.gap : null,
      feed: this.feed,
      stats: this.stats,
      positionsLastMinute: this.windows.countSince(t - 60),
      window: w,
      aircraftCount: this.current.length,
      ...(opts.aircraft ? { aircraft: this.current } : {}),
    };
  }
}
