// Ties it together: feeds polls into the block, hour and day accumulators,
// closes periods as time passes, counts uptime, and raises automatic markers.
//
// All times passed in are this machine's clock (epoch seconds), so period
// boundaries don't depend on the receiver's clock. The feed's own 'now' is
// only used to work out when each position was received.

import { Accumulator, type AccumulatorState, type AltRow, type PeriodSnapshot } from "./accumulator.ts";
import type { AircraftFeed, StatsMinute } from "./feed.ts";
import { periodOf, type Tier } from "./periods.ts";
import { PositionTracker, type Position, type Presence } from "./positions.ts";

/** A restart seen by both the message total and stats.json within this many seconds is one restart. */
const RESTART_SAME_S = 180;

export interface Uptime {
  pollsOk: number;
  pollsFailed: number;
}

export type AutoMarker =
  | { kind: "gain"; time: number; fromDb: number; toDb: number }
  | { kind: "feed_down"; time: number; reason: string }
  | { kind: "feed_up"; time: number; downSeconds: number }
  | { kind: "restart"; time: number }
  | { kind: "paused"; time: number }
  | { kind: "resumed"; time: number; pausedSeconds: number }
  /** The data drive ran low: new history isn't saved (see DiskGuard). */
  | { kind: "history_stopped"; time: number; freeBytes: number; floorBytes: number }
  | { kind: "history_saved"; time: number; stoppedSeconds: number };

export interface ClosedPeriod {
  tier: Tier;
  snapshot: PeriodSnapshot;
  /** Given for blocks only. */
  uptime?: Uptime;
}

export interface CollectorSink {
  /** A period finished. Uptime is given for blocks only. */
  periodClosed(tier: Tier, snapshot: PeriodSnapshot, uptime?: Uptime): void;
  /**
   * Optional, used instead of periodClosed when present: the periods that just
   * finished together with the checkpoint after them, so a store can write both
   * in one transaction. Then a crash can never leave a period written and also
   * still open in the saved checkpoint, which would count it twice.
   */
  periodsClosed?(closed: ClosedPeriod[], checkpoint: CollectorCheckpoint | null): void;
  statsMinute(time: number, stats: StatsMinute): void;
  marker(marker: AutoMarker): void;
}

export interface CollectorOptions {
  timeZone: string;
  /**
   * Save the hour and day only when an hour closes, not with every block. For use
   * with the Live journal, which replays everything since each part's save after
   * a crash: the hour and day hold the day's aircraft and are by far the largest
   * part, so this cuts what's written to the disk by most of it.
   */
  hourlyCheckpoint?: boolean;
  /** Called with each poll's new positions and presence, e.g. for the live view. */
  onPositions?: (t: number, positions: Position[], presence: Presence[]) => void;
  /** The feed counts as down after failing for this long. */
  downAfterSeconds?: number;
  /**
   * Saving closed periods or a marker failed (disk full, database busy). They're
   * kept and retried; this is for logging and the page. Without it, errors are
   * still kept and retried, just not reported.
   */
  onSaveError?: (e: unknown) => void;
}

/** Retry saving at most this often while it keeps failing (a new period closing also tries). */
const RETRY_SAVE_S = 30;
/**
 * Closed periods kept while they can't be saved: the hours and days (the long
 * history) before the blocks. Beyond these, the oldest are dropped.
 */
const PENDING_MAX: Record<Tier, number> = { block: 72, hour: 48, day: 3 };
const PENDING_MARKERS_MAX = 200;

/** One unfinished period as saved, with the last poll it includes. */
export interface CheckpointPart {
  time: number;
  state: AccumulatorState;
}

/**
 * The unfinished periods, saved so a restart or crash doesn't lose them. Each
 * period is saved with its own time: the hour and day can be saved less often
 * than the block (hourlyCheckpoint). The uptime goes with the block.
 */
export interface CollectorCheckpoint {
  version: 2;
  /** The latest poll included in any part. */
  time: number;
  timeZone: string;
  open: Partial<Record<Tier, CheckpointPart>>;
  uptime: Uptime;
  lastGain?: number;
}

/** The format before periods were saved apart (all as of one time). */
export interface CheckpointV1 {
  version: 1;
  time: number;
  timeZone: string;
  open: Partial<Record<Tier, AccumulatorState>>;
  uptime: Uptime;
  lastGain?: number;
}

export function fromCheckpointV1(cp: CheckpointV1): CollectorCheckpoint {
  const open: CollectorCheckpoint["open"] = {};
  for (const [tier, state] of Object.entries(cp.open) as [Tier, AccumulatorState][]) open[tier] = { time: cp.time, state };
  return { version: 2, time: cp.time, timeZone: cp.timeZone, open, uptime: cp.uptime, lastGain: cp.lastGain };
}

export interface OpenHourAltitude {
  start: number;
  end: number;
  /** The last poll included. */
  until: number;
  cells: AltRow[];
}

const TIERS: Tier[] = ["block", "hour", "day"];
const GAIN_TOLERANCE_DB = 0.05;

export class Collector {
  private readonly timeZone: string;
  private readonly downAfter: number;
  private readonly hourlyCheckpoint: boolean;
  /** After a restore: each restored period has counted every poll up to this time. Replayed polls up to it are skipped for that period. */
  private asOf = new Map<Tier, number>();
  private tracker = new PositionTracker();
  private open = new Map<Tier, Accumulator>();
  private uptime: Uptime = { pollsOk: 0, pollsFailed: 0 };
  private lastMessages: number | undefined;
  /** The decoder's start time from stats.json, the surest sign of a restart. */
  private lastStartedAt: number | undefined;
  /** Aircraft with a position in the last aircraft poll; undefined once a poll fails. */
  private lastWithPos: number | undefined;
  /** When a restart was last marked, so the message total and stats.json don't both mark the same one. */
  private lastRestartAt = -Infinity;
  private lastGain: number | undefined;
  private failingSince: number | undefined;
  private downMarked = false;
  private lastT: number | undefined;
  /** After a restore: positions received at or before this (this machine's clock) were counted by the last run. */
  private resumeAfter: number | undefined;
  /** The time zone the restored periods were counted in, when it isn't this run's. */
  private restoredZone: string | undefined;
  /** The first poll after a restore: this machine's time, and how far ahead of the receiver's clock it is. */
  private resumeFrom: { t: number; offset: number } | undefined;

  private readonly sink: CollectorSink;
  private readonly onSaveError?: (e: unknown) => void;
  /** Periods that closed but couldn't be saved yet, oldest first. */
  private pending: ClosedPeriod[] = [];
  private pendingMarkers: AutoMarker[] = [];
  private lastSaveFailAt: number | undefined;
  private readonly onPositions?: (t: number, positions: Position[], presence: Presence[]) => void;

  constructor(sink: CollectorSink, options: CollectorOptions) {
    this.sink = sink;
    this.onPositions = options.onPositions;
    this.timeZone = options.timeZone;
    this.downAfter = options.downAfterSeconds ?? 30;
    this.hourlyCheckpoint = options.hourlyCheckpoint ?? false;
    this.onSaveError = options.onSaveError;
  }

  /** True while closed periods or markers are waiting to be saved. */
  get unsaved(): boolean {
    return this.pending.length + this.pendingMarkers.length > 0;
  }

  /** Try again to save what couldn't be saved. Returns true when nothing is left waiting. */
  retrySave(): boolean {
    if (this.pending.length > 0) this.emit([]);
    if (this.pendingMarkers.length > 0) this.flushMarkers();
    return !this.unsaved;
  }

  /** A successful aircraft.json poll at time t. */
  aircraftPoll(t: number, feed: AircraftFeed): void {
    this.advance(t);
    this.lastT = t;
    this.uptime.pollsOk++;

    if (this.failingSince !== undefined) {
      if (this.downMarked) this.marker({ kind: "feed_up", time: t, downSeconds: t - this.failingSince });
      this.failingSince = undefined;
      this.downMarked = false;
    }

    if (feed.messages !== undefined && !feed.messagesTotalUnreliable) {
      if (this.lastMessages !== undefined && feed.messages < this.lastMessages) this.restarted(t);
      this.lastMessages = feed.messages;
    } else {
      this.lastMessages = undefined;
    }

    // dump1090-fa's stats.json doesn't count aircraft with a position: count them here instead.
    this.lastWithPos = feed.aircraft.filter((a) => (a.lat !== undefined || a.r_dst !== undefined) && a.seen_pos !== undefined && a.seen_pos < 60).length;

    let { positions, presence } = this.tracker.poll(feed);
    if (this.resumeAfter !== undefined) {
      // Position times are the receiver's clock and resumeAfter is this machine's: compare on this machine's.
      const from = (this.resumeFrom ??= { t, offset: t - feed.now });
      const after = this.resumeAfter - from.offset;
      positions = positions.filter((p) => p.time > after);
      // The tracker ignores positions first seen over 30 s old, so after a minute of polls nothing older can
      // come through. Counted from the first poll, so a checkpoint stamped in the future (a clock set back
      // since) can't hold positions back for longer.
      if (t > from.t + 60) {
        this.resumeAfter = undefined;
        this.resumeFrom = undefined;
      }
    }
    for (const acc of this.open.values()) {
      for (const p of positions) acc.add(p);
      for (const p of presence) acc.addPresence(p);
    }
    this.onPositions?.(t, positions, presence);
  }

  /**
   * Positions from the journal that arrived after the last checkpoint, fed back
   * in after a restart. Not passed to onPositions: the Live view restores its own.
   * Each batch was one successful poll.
   */
  replay(t: number, positions: Position[], presence: Presence[]): void {
    this.advance(t);
    this.lastT = Math.max(this.lastT ?? t, t);
    // The new polls after a restart skip what was replayed, not only what the checkpoint held.
    if (this.resumeAfter !== undefined) this.resumeAfter = Math.max(this.resumeAfter, t);
    for (const [tier, acc] of this.open) {
      const until = this.asOf.get(tier);
      if (until !== undefined && t <= until) continue; // this period's saved part already counted it
      if (tier === "block") this.uptime.pollsOk++;
      for (const p of positions) acc.add(p);
      for (const p of presence) acc.addPresence(p);
    }
  }

  /**
   * The unfinished periods as they stand, or null before the first poll. Only
   * the tiers given are included (the block always is, as the uptime goes with it).
   */
  checkpoint(tiers: readonly Tier[] = TIERS): CollectorCheckpoint | null {
    if (this.lastT === undefined) return null;
    const open: CollectorCheckpoint["open"] = {};
    for (const [tier, acc] of this.open) {
      if (tier !== "block" && !tiers.includes(tier)) continue;
      // A period restored but not yet caught up with (no poll since) is still as of its saved time.
      open[tier] = { time: Math.max(this.asOf.get(tier) ?? -Infinity, this.lastT), state: acc.toState() };
    }
    return { version: 2, time: this.lastT, timeZone: this.timeZone, open, uptime: { ...this.uptime }, lastGain: this.lastGain };
  }

  /** The hour in progress: its altitude histogram so far, for windows that reach into it. */
  openHourAltitude(): OpenHourAltitude | null {
    const acc = this.open.get("hour");
    if (!acc || this.lastT === undefined) return null;
    return { start: acc.start, end: acc.end, until: Math.floor(Math.min(acc.end, this.lastT)), cells: acc.altRows() };
  }

  /** Carry on from a checkpoint. Call before any polls; periods that have ended since are closed by the next poll. */
  restore(cp: CollectorCheckpoint): void {
    this.open.clear();
    this.asOf.clear();
    for (const tier of TIERS) {
      const part = cp.open[tier];
      if (!part) continue;
      this.open.set(tier, Accumulator.fromState(part.state));
      this.asOf.set(tier, part.time);
    }
    this.uptime = { ...cp.uptime };
    this.lastGain = cp.lastGain;
    this.lastT = cp.time;
    this.resumeAfter = cp.time;
    this.resumeFrom = undefined;
    // Checkpoints from before the time zone was saved have "": taken as unchanged.
    this.restoredZone = cp.timeZone && cp.timeZone !== this.timeZone ? cp.timeZone : undefined;
  }

  /**
   * After a restore and any replay, at time t: if the restored periods were counted in another time zone
   * (TIME_ZONE was changed), write them as they stand, so the hour and day in the new zone start now
   * instead of the old ones running on to their old ends. The new zone's periods open at once, so the
   * checkpoint saved with the write replaces every old part: none can be restored and written again.
   * Returns the old zone, or undefined when it didn't change.
   */
  closeOtherZone(t: number): string | undefined {
    const zone = this.restoredZone;
    this.restoredZone = undefined;
    if (zone !== undefined) this.flush(Math.max(t, this.lastT ?? t));
    return zone;
  }

  /** The earliest time any restored period was saved at: the journal must be replayed from there. */
  replayFrom(): number | undefined {
    return this.asOf.size ? Math.min(...this.asOf.values()) : this.lastT;
  }

  /**
   * Forget a feed outage in progress: on a pause, or when the address changes. Otherwise the first poll
   * that works afterwards would report the feed back after the whole pause, or a feed_down could be dated
   * before it. The paused and resumed markers already say why there's a gap.
   */
  resetFeedState(): void {
    this.failingSince = undefined;
    this.downMarked = false;
  }

  /** A failed aircraft.json poll at time t. */
  pollFailed(t: number, reason: string): void {
    this.advance(t);
    this.uptime.pollsFailed++;
    this.lastWithPos = undefined;
    if (this.failingSince === undefined) this.failingSince = t;
    if (!this.downMarked && t - this.failingSince >= this.downAfter) {
      this.downMarked = true;
      this.marker({ kind: "feed_down", time: this.failingSince, reason });
    }
  }

  /** The receiver's decoder restarted: mark it once, and start tracking aircraft afresh. */
  private restarted(t: number): void {
    if (t - this.lastRestartAt > RESTART_SAME_S) this.marker({ kind: "restart", time: t });
    this.lastRestartAt = t;
    this.tracker = new PositionTracker();
  }

  /** A stats.json poll at time t. */
  statsPoll(t: number, stats: StatsMinute): void {
    if (stats.aircraftWithPos === undefined && this.lastWithPos !== undefined) stats = { ...stats, aircraftWithPos: this.lastWithPos };
    this.sink.statsMinute(t, stats);
    if (stats.startedAt !== undefined) {
      if (this.lastStartedAt !== undefined && Math.abs(stats.startedAt - this.lastStartedAt) > 1) this.restarted(t);
      this.lastStartedAt = stats.startedAt;
    }
    if (stats.gainDb === undefined) return;
    if (this.lastGain !== undefined && Math.abs(stats.gainDb - this.lastGain) > GAIN_TOLERANCE_DB) {
      this.marker({ kind: "gain", time: t, fromDb: this.lastGain, toDb: stats.gainDb });
    }
    this.lastGain = stats.gainDb;
  }

  /** Close every open period that ended at or before t, and open the ones containing t. */
  advance(t: number): void {
    const closed: ClosedPeriod[] = [];
    for (const tier of TIERS) {
      const acc = this.open.get(tier);
      if (acc && t >= acc.end) {
        closed.push(this.close(tier, acc));
        this.open.delete(tier);
        this.asOf.delete(tier);
      }
      if (!this.open.has(tier)) {
        const { start, end } = periodOf(tier, t, this.timeZone);
        this.open.set(tier, new Accumulator(start, end));
      }
    }
    if (closed.length > 0) this.emit(closed);
    else if (this.unsaved && (this.lastSaveFailAt === undefined || t - this.lastSaveFailAt >= RETRY_SAVE_S)) this.retrySave();
  }

  /**
   * Close all open periods, writing them as they stand (partial). Not used on shutdown, which saves a
   * checkpoint instead. With `reopenAt` (a pause), the periods containing that time open again empty
   * and are the checkpoint saved with the write, so a restart can't count what was written twice;
   * anything counted in them later is added to the stored period when they close.
   */
  flush(reopenAt?: number): void {
    const closed: ClosedPeriod[] = [];
    for (const tier of TIERS) {
      const acc = this.open.get(tier);
      if (acc) closed.push(this.close(tier, acc));
    }
    this.open.clear();
    this.asOf.clear();
    if (reopenAt !== undefined)
      for (const tier of TIERS) {
        const { start, end } = periodOf(tier, reopenAt, this.timeZone);
        this.open.set(tier, new Accumulator(start, end));
      }
    if (closed.length > 0) this.emit(closed);
  }

  private close(tier: Tier, acc: Accumulator): ClosedPeriod {
    if (tier !== "block") return { tier, snapshot: acc.snapshot() };
    const out = { tier, snapshot: acc.snapshot(), uptime: this.uptime };
    this.uptime = { pollsOk: 0, pollsFailed: 0 };
    return out;
  }

  /**
   * Save closed periods, after any still waiting from a failed save. If saving
   * fails they all wait in memory for the next try: a closed period is never
   * dropped because the disk was full or busy for a while. The checkpoint saved
   * meanwhile is the last good one, which still has them as open, so even a
   * crash before they're saved loses nothing the journal can replay.
   */
  private emit(closed: ClosedPeriod[]): void {
    const all = [...this.pending, ...closed];
    if (all.length === 0) return;
    // The parts saved must be the ones that closed: a period written must never also be in the checkpoint.
    const hourClosed = all.some((c) => c.tier !== "block");
    const tiers: Tier[] = this.hourlyCheckpoint && !hourClosed ? ["block"] : TIERS;
    try {
      if (this.sink.periodsClosed) this.sink.periodsClosed(all, this.checkpoint(tiers));
      // Without the combined write, one at a time, so a failure keeps only what wasn't saved.
      else
        while (all.length > 0) {
          const c = all[0]!;
          this.sink.periodClosed(c.tier, c.snapshot, c.uptime);
          all.shift();
        }
      this.pending = [];
      this.lastSaveFailAt = undefined;
      if (this.pendingMarkers.length > 0) this.flushMarkers();
    } catch (e) {
      this.pending = capPending(all);
      this.lastSaveFailAt = this.lastT;
      this.onSaveError?.(e);
    }
  }

  /** Save a marker; if that fails, keep it (with any before it) for the next try. Also for markers from outside (pause, resume). */
  marker(m: AutoMarker): void {
    this.pendingMarkers.push(m);
    this.flushMarkers();
  }

  private flushMarkers(): void {
    try {
      while (this.pendingMarkers.length > 0) {
        this.sink.marker(this.pendingMarkers[0]!);
        this.pendingMarkers.shift();
      }
    } catch (e) {
      if (this.pendingMarkers.length > PENDING_MARKERS_MAX) this.pendingMarkers.splice(0, this.pendingMarkers.length - PENDING_MARKERS_MAX);
      this.lastSaveFailAt = this.lastT;
      this.onSaveError?.(e);
    }
  }
}

/** Keep at most PENDING_MAX of each tier, dropping the oldest. */
function capPending(list: ClosedPeriod[]): ClosedPeriod[] {
  const keep = new Set<ClosedPeriod>();
  for (const tier of TIERS) {
    const ofTier = list.filter((c) => c.tier === tier);
    for (const c of ofTier.slice(-PENDING_MAX[tier])) keep.add(c);
  }
  return list.filter((c) => keep.has(c));
}
