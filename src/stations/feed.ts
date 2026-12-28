// One feed of a station at run time: its database, Live windows and journal,
// collector, and the poller reading the receiver. Each feed polls on its own, so
// a slow or unreachable one never holds up the others, and none of them stops
// the server. Only ADS-B (readsb, dump1090-fa) is read so far.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Collector } from "../collector/collector.ts";
import type { LatLon } from "../collector/geo.ts";
import { History } from "../server/history.ts";
import { LiveJournal } from "../server/journal.ts";
import { LIVE_WINDOWS, LiveState } from "../server/live.ts";
import { Poller } from "../service/poller.ts";
import { FeedReader } from "../service/reader.ts";
import { discover, type FeedCheck } from "../service/source.ts";
import { discoverDemo, isDemoAddress } from "../demo/source.ts";
import { Store } from "../store/db.ts";
import type { FeedType } from "./feed-types.ts";
import type { FeedRecord } from "./registry.ts";

/**
 * How long the journal is kept: the longest Live window, plus time to reach back
 * to the hour's last save after a crash (it's saved when an hour closes).
 */
export const JOURNAL_KEEP_S = Math.max(...LIVE_WINDOWS) + 1200;
/** Without the journal, the open periods are saved this often instead. */
const CHECKPOINT_EVERY_MS = 5 * 60_000;

/** Waits between attempts to find a receiver that isn't answering: 15 s, doubling to 5 min. */
const RETRY_FIRST_MS = 15_000;
const RETRY_MAX_MS = 300_000;

export interface FeedOptions {
  folder: string;
  /** The station's name, for the log; read each time, so a rename shows straight away. */
  stationName: () => string;
  timeZone: string;
  liveJournal: boolean;
  log: (msg: string) => void;
  /** False while the data drive is nearly full: then nothing but markers is written (see DiskGuard). */
  canSave?: () => boolean;
  /** For the marker when saving stops. */
  diskStatus?: () => { freeBytes: number; floorBytes: number } | null;
  /** Persist a change to the feed's record (receiver start time, pause time). */
  saveRecord: (change: Partial<FeedRecord>) => void;
  now?: () => number;
}

/**
 * connecting: looking for the receiver for the first time; searching: it hasn't
 * been found yet, and the feed keeps trying; broken: its data couldn't be
 * opened, so it isn't recording (see FeedStatus.search for why).
 */
export type FeedState = "recording" | "connecting" | "searching" | "paused" | "broken";

export interface FeedStatus {
  id: string;
  type: FeedType;
  address: string;
  /** Its address is set by FEED or FEEDS: can't be changed or removed from the page. */
  pinned: boolean;
  state: FeedState;
  feed: { ok: boolean; failingSince?: number; reason?: string };
  /** The data folder found for the address. */
  location?: string;
  software?: FeedCheck["software"];
  version?: string;
  format?: FeedCheck["format"];
  /** Bytes per second of polling over the last few minutes. */
  bytesPerSecond: number | null;
  aircraft: number;
  receiverPosition?: FeedCheck["receiverPosition"];
  /** While searching: why the last attempt failed, and what might help. */
  search?: { at: number; message: string; hints: string[] };
  pausedAt?: number;
  /** Saving to its database has been failing since then (disk full, say): what closed is kept in memory and retried. */
  saveError?: { since: number; message: string };
}

export class Feed {
  readonly store: Store;
  readonly live = new LiveState();
  readonly history: History;
  private readonly collector: Collector;
  private readonly journal: LiveJournal | null;
  private readonly opts: FeedOptions;
  private readonly now: () => number;
  private record: FeedRecord;
  private reader: FeedReader | null = null;
  private poller: Poller | null = null;
  private found: FeedCheck | null = null;
  private search: FeedStatus["search"];
  private retryTimer: NodeJS.Timeout | undefined;
  private retryMs = RETRY_FIRST_MS;
  private timers: NodeJS.Timeout[] = [];
  /** Bumped on every connect, pause and close, so a search that finishes late is ignored. */
  private generation = 0;
  private closed = false;
  /** The last journal write error, so a full or read-only disk is logged once, not every 10 s. */
  private journalError: string | undefined;
  /** Saving to the database failing (not the free-space floor, which is deliberate). */
  private saveError: { since: number; message: string } | undefined;
  /** Since when history hasn't been saved for lack of free space. */
  private notSavingSince: number | undefined;
  /** The poll time of the last checkpoint saved by the timer, to skip saving when nothing has changed. */
  private savedAt: number | undefined;

  constructor(record: FeedRecord, opts: FeedOptions) {
    this.record = { ...record };
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now() / 1000);
    mkdirSync(opts.folder, { recursive: true });
    this.store = new Store(join(opts.folder, "coverage-lab.sqlite"));
    if (this.store.backedUpFrom !== null) this.log(`upgraded its data to a new format, keeping a copy of the old (format ${this.store.backedUpFrom}) until it's deleted on the Stations page`);
    this.journal = opts.liveJournal ? new LiveJournal(join(opts.folder, "live"), { keepSeconds: JOURNAL_KEEP_S }) : null;
    const log = this.log.bind(this);
    this.collector = new Collector(
      {
        periodClosed: (tier, snapshot, uptime) => {
          if (this.saving()) this.store.periodClosed(tier, snapshot, uptime);
        },
        periodsClosed: (closed, cp) => {
          // With the drive nearly full, periods that close are not kept (the timeline shows the gap and why).
          if (!this.saving()) return;
          // A failure throws to the collector, which keeps these periods and tries again.
          this.store.periodsClosed(closed, cp);
          this.saveOk();
          for (const { tier, snapshot } of closed) {
            if (tier !== "block") log(`${tier} closed: ${snapshot.positions} positions, ${snapshot.uniqueAircraft} aircraft, ${snapshot.cells.length} cells`);
          }
        },
        statsMinute: (t, s) => {
          // A failed write keeps the rows held for the next one.
          try {
            if (this.saving()) this.store.statsMinute(t, s);
          } catch (e) {
            this.saveFailed(e);
          }
          this.live.setStats(t, s);
          if (s.startedAt !== undefined && s.startedAt !== this.record.receiverStartedAt) {
            this.record.receiverStartedAt = s.startedAt;
            this.opts.saveRecord({ receiverStartedAt: s.startedAt });
          }
        },
        marker: (m) => {
          this.store.marker(m);
          this.saveOk();
          log(`marker: ${m.kind} ${JSON.stringify(m)}`);
        },
      },
      {
        timeZone: opts.timeZone,
        // With the journal, a crash replays everything since each period's last save, so the
        // large hour and day are saved only when an hour closes.
        hourlyCheckpoint: this.journal !== null,
        onSaveError: (e) => this.saveFailed(e),
        onPositions: (t, list, presence) => {
          this.live.addPositions(t, list, presence);
          this.journal?.append(t, list, presence);
        },
      },
    );
    this.history = new History(this.store.db, {
      openHour: () => this.collector.openHourAltitude(),
      heldStats: () => this.store.pendingStats,
    });
    // Saving was stopped (drive nearly full) when it last ran: carry that on, so the next write
    // either says it's saving again or stays quiet, rather than starting a second stretch.
    const last = this.store.db
      .prepare("SELECT kind, time FROM markers WHERE source = 'auto' AND kind IN ('history_stopped', 'history_saved') ORDER BY time DESC, id DESC LIMIT 1")
      .get() as { kind: string; time: number } | undefined;
    if (last?.kind === "history_stopped") this.notSavingSince = last.time;
    this.restore();
    if (this.journal) this.timers.push(setInterval(() => this.flushJournal(), 10_000));
    // Without the journal, the timer is all that saves the open periods between blocks.
    else this.timers.push(setInterval(() => this.saveCheckpoint(true), CHECKPOINT_EVERY_MS));
    if (!this.record.recording) this.live.setPaused();
  }

  get id(): string {
    return this.record.id;
  }

  get type(): FeedType {
    return this.record.type;
  }

  /** The station's name, for the log and messages. */
  get name(): string {
    return this.opts.stationName();
  }

  get recording(): boolean {
    return this.record.recording;
  }

  /** When its decoder last started, as last seen: spots the same receiver added under a second address. */
  get receiverStartedAt(): number | undefined {
    return this.record.receiverStartedAt;
  }

  /** The receiver position, for distance and bearing. Never sent to the page or logged. */
  get receiverPosition(): LatLon | null {
    return this.reader?.receiverPosition ?? null;
  }

  /** Begin polling, if the feed is recording. Resolves after the first attempt to find the receiver. */
  start(): Promise<void> {
    return this.record.recording ? this.connect() : Promise.resolve();
  }

  /**
   * Take the registry's updated record: a new address (the history carries
   * on) means finding the receiver there and polling it.
   */
  async update(record: FeedRecord): Promise<void> {
    const moved = record.address !== this.record.address;
    this.record = { ...record };
    if (moved) {
      await this.disconnect();
      this.collector.resetFeedState();
      this.found = null;
      this.retryMs = RETRY_FIRST_MS;
      if (this.record.recording) await this.connect();
    }
  }

  async pause(): Promise<void> {
    if (!this.record.recording) return;
    const t = this.now();
    await this.disconnect();
    this.collector.advance(t);
    // Write the block, hour and day so far, so the Timeline has them while paused, which can be weeks.
    this.collector.flush(t);
    this.collector.resetFeedState();
    this.collector.marker({ kind: "paused", time: t });
    this.saveCheckpoint();
    this.flushJournal();
    this.live.setPaused();
    this.record.recording = false;
    this.record.pausedAt = t;
    this.opts.saveRecord({ recording: false, pausedAt: t });
    this.log("recording paused");
  }

  /** Resolves after the first attempt to find the receiver. */
  resume(): Promise<void> {
    if (this.record.recording) return Promise.resolve();
    const t = this.now();
    const from = this.record.pausedAt ?? t;
    this.collector.marker({ kind: "resumed", time: t, pausedSeconds: t - from });
    this.live.resumed(from, t);
    this.record.recording = true;
    delete this.record.pausedAt;
    this.opts.saveRecord({ recording: true, pausedAt: undefined });
    this.log("recording resumed");
    return this.connect();
  }

  /** Stop polling and save everything. The feed can't be used afterwards. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    await this.disconnect();
    this.flushJournal();
    this.saveCheckpoint();
    this.store.close();
  }

  status(): FeedStatus {
    const t = this.now();
    const feed = this.live.snapshotFeed();
    const searching = this.record.recording && !this.poller;
    const state: FeedState = !this.record.recording ? "paused" : !searching ? "recording" : this.search ? "searching" : "connecting";
    return {
      id: this.record.id,
      type: this.record.type,
      address: this.record.address,
      pinned: this.record.pinned === true,
      state,
      feed: { ok: feed.ok, failingSince: feed.failingSince, reason: feed.reason },
      location: this.found?.location,
      software: this.found?.software,
      version: this.found?.version,
      format: this.reader?.format ?? this.found?.format,
      bytesPerSecond: this.reader && this.poller ? this.reader.bytesPerSecond(t) : null,
      aircraft: this.record.recording ? this.live.aircraftNow : 0,
      receiverPosition: this.found?.receiverPosition,
      search: searching ? this.search : undefined,
      pausedAt: this.record.pausedAt,
      saveError: this.saveError,
    };
  }

  private saveFailed(e: unknown): void {
    const message = e instanceof Error ? e.message : String(e);
    if (this.saveError?.message !== message) {
      this.log(`couldn't save history: ${message}. What closed is kept in memory and saving is tried again every 30 s`);
    }
    this.saveError = { since: this.saveError?.since ?? this.now(), message };
  }

  private saveOk(): void {
    if (!this.saveError) return;
    this.log(`history saved again after ${Math.round(this.now() - this.saveError.since)} s of failing`);
    this.saveError = undefined;
  }

  private log(msg: string): void {
    this.opts.log(`[${this.name}${this.record.type === "adsb" ? "" : ` ${this.record.type}`}] ${msg}`);
  }

  private restore(): void {
    // Pick up where the last run left off: the unfinished periods from the
    // checkpoint, then the positions journaled after it (after a crash).
    let cp = null;
    try {
      cp = this.store.loadCheckpoint();
    } catch (e) {
      this.log(`checkpoint unreadable, starting the open periods afresh: ${e instanceof Error ? e.message : String(e)}`);
    }
    const startT = this.now();
    if (cp) this.collector.restore(cp);
    if (this.journal) {
      // Each period was saved at its own time (the hour and day less often): replay from the earliest.
      const from = this.collector.replayFrom();
      const batches = this.journal.load(startT, from !== undefined ? Math.min(from, startT - this.journal.keepSeconds) : undefined);
      if (cp && from !== undefined) {
        let n = 0;
        for (const b of batches) {
          if (b.t <= from) continue;
          this.collector.replay(b.t, b.positions, b.presence);
          n += b.positions.length;
        }
        this.log(`carried on from the checkpoint at ${new Date(cp.time * 1000).toISOString()}, plus ${n} journaled positions after ${new Date(from * 1000).toISOString()}`);
        this.closeOtherZone(startT);
        // Save it all now: what was replayed is safe, and a checkpoint from an older version becomes the new kind.
        this.saveCheckpoint();
      }
      const live = Math.max(...LIVE_WINDOWS);
      const recent = batches.filter((b) => b.t >= startT - live);
      this.live.restore(recent);
      if (recent.length > 0) {
        const n = recent.reduce((k, b) => k + b.positions.length, 0);
        this.log(`live windows refilled: ${n} positions from the last ${Math.round((startT - recent[0]!.t) / 60)} min`);
      }
    } else if (cp) {
      this.log(`carried on from the checkpoint at ${new Date(cp.time * 1000).toISOString()}`);
      this.closeOtherZone(startT);
    }
  }

  private closeOtherZone(t: number): void {
    const zone = this.collector.closeOtherZone(t);
    if (zone !== undefined) this.log(`the time zone changed from ${zone} to ${this.opts.timeZone}: the hour and day so far were saved as they stood, and new ones start now`);
  }

  /** Write the queued journal records. A failure (disk full, read-only) is logged, never thrown: it must not stop the server. */
  private flushJournal(): void {
    if (!this.journal) return;
    try {
      this.journal.flush(this.now());
      if (this.journalError) this.log("the Live journal can be written again");
      this.journalError = undefined;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg !== this.journalError) this.log(`couldn't write the Live journal: ${msg}`);
      this.journalError = msg;
    }
  }

  /**
   * Whether history may be written now. When that changes, a marker says so
   * (markers are tiny, and say why the timeline has a gap).
   */
  private saving(): boolean {
    const ok = this.opts.canSave?.() ?? true;
    const t = this.now();
    try {
      if (!ok && this.notSavingSince === undefined) {
        this.notSavingSince = t;
        const d = this.opts.diskStatus?.();
        this.collector.marker({ kind: "history_stopped", time: t, freeBytes: d?.freeBytes ?? 0, floorBytes: d?.floorBytes ?? 0 });
        this.log("not saving history: the data drive is nearly full");
      } else if (ok && this.notSavingSince !== undefined) {
        this.collector.marker({ kind: "history_saved", time: t, stoppedSeconds: t - this.notSavingSince });
        this.notSavingSince = undefined;
        this.log("saving history again");
      }
    } catch (e) {
      this.log(`couldn't write a marker: ${e instanceof Error ? e.message : String(e)}`);
    }
    return ok;
  }

  /** Save all the open periods. With onlyIfChanged, not when nothing was counted since the last timed save (paused, or the feed down). */
  private saveCheckpoint(onlyIfChanged = false): void {
    if (!this.saving()) return;
    // Periods that closed but weren't saved yet go first. While they can't be, the last checkpoint stays:
    // it still has them as open, so a restart rebuilds them from it and the journal.
    if (this.collector.unsaved && !this.collector.retrySave()) return;
    const c = this.collector.checkpoint();
    if (!c) return;
    if (onlyIfChanged && c.time === this.savedAt) return;
    try {
      this.store.saveCheckpoint(c);
      this.savedAt = c.time;
      this.saveOk();
    } catch (e) {
      this.saveFailed(e);
    }
  }

  /** Find the receiver at the feed's address and start polling it; keep trying if it isn't there. */
  private async connect(): Promise<void> {
    const gen = ++this.generation;
    clearTimeout(this.retryTimer);
    if (!this.record.address) {
      this.search = { at: this.now(), message: "no address set", hints: [] };
      return;
    }
    const found = isDemoAddress(this.record.address) ? await discoverDemo(this.record.address) : await discover(this.record.address);
    if (gen !== this.generation || this.closed) return;
    if (!found.source || !found.check) {
      const main = found.tried.find((c) => c.error && c.error.code !== "not_found") ?? found.tried[0];
      const message = main?.error?.message ?? found.hints[0] ?? "no receiver found";
      if (this.search?.message !== message) this.log(`receiver not found at ${this.record.address}: ${message}${main?.error?.detail ? ` (${main.error.detail})` : ""}`);
      this.search = { at: this.now(), message, hints: found.hints };
      this.live.setStatus(this.now(), false, message);
      this.retryTimer = setTimeout(() => void this.connect(), this.retryMs);
      this.retryMs = Math.min(RETRY_MAX_MS, this.retryMs * 2);
      return;
    }
    const { source, check } = found;
    this.found = check;
    this.search = undefined;
    this.retryMs = RETRY_FIRST_MS;
    this.log(
      `feed ${source.location}: ${check.software ?? "unknown software"}${check.version ? ` ${check.version}` : ""}, ${
        check.format === "bincraft" ? "compressed (binCraft)" : "uncompressed (JSON)"
      }, ${check.aircraft} aircraft`,
    );
    for (const note of check.notes) this.log(`note: ${note}`);
    this.reader = new FeedReader(source, check.format ?? "json", { log: this.log.bind(this) });
    this.poller = new Poller(this.reader, this.collector, {
      log: this.log.bind(this),
      onAircraft: (_t, feed) => this.live.setAircraft(feed),
      onStatus: (t, ok, reason) => this.live.setStatus(t, ok, reason),
    });
    this.poller.start();
  }

  private async disconnect(): Promise<void> {
    this.generation++;
    clearTimeout(this.retryTimer);
    const p = this.poller;
    this.poller = null;
    this.reader = null;
    this.search = undefined;
    await p?.stop();
  }
}
