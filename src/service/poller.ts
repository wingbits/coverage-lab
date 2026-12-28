// Polls the feed on a fixed cadence and hands results to the collector.

import type { Collector } from "../collector/collector.ts";
import type { AircraftFeed } from "../collector/feed.ts";
import type { FeedReader } from "./reader.ts";
import { errorForLog } from "./source.ts";

export interface PollerOptions {
  aircraftIntervalMs?: number;
  statsIntervalMs?: number;
  /** How often to re-read receiver.json (the receiver position). */
  receiverIntervalMs?: number;
  /** Called after each successful aircraft poll, e.g. to update the live view. */
  onAircraft?: (t: number, feed: AircraftFeed) => void;
  /** Called after every aircraft poll with whether it worked. */
  onStatus?: (t: number, ok: boolean, reason?: string) => void;
  log?: (msg: string) => void;
  /** Clock in epoch seconds; replaceable for tests. */
  now?: () => number;
}

export class Poller {
  private readonly reader: FeedReader;
  private readonly collector: Collector;
  private readonly aircraftMs: number;
  private readonly statsMs: number;
  private readonly receiverMs: number;
  private readonly onAircraft?: (t: number, feed: AircraftFeed) => void;
  private readonly onStatus?: (t: number, ok: boolean, reason?: string) => void;
  private readonly log: (msg: string) => void;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private inFlight: Promise<void> | undefined;
  private lastStats = 0;
  private lastReceiver = 0;
  private lastError: string | undefined;

  constructor(reader: FeedReader, collector: Collector, options: PollerOptions = {}) {
    this.reader = reader;
    this.collector = collector;
    this.aircraftMs = options.aircraftIntervalMs ?? 1000;
    this.statsMs = options.statsIntervalMs ?? 60_000;
    this.receiverMs = options.receiverIntervalMs ?? 3600_000;
    this.onAircraft = options.onAircraft;
    this.onStatus = options.onStatus;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Date.now() / 1000);
  }

  start(): void {
    this.running = true;
    this.schedule();
  }

  async stop(): Promise<void> {
    this.running = false;
    clearTimeout(this.timer);
    await this.inFlight;
  }

  private schedule(): void {
    if (!this.running) return;
    // Line polls up with whole intervals of the clock so they don't drift.
    const nowMs = this.now() * 1000;
    const delay = this.aircraftMs - (nowMs % this.aircraftMs);
    this.timer = setTimeout(() => {
      this.inFlight = this.tick().finally(() => {
        this.inFlight = undefined;
        this.schedule();
      });
    }, delay);
  }

  /** One poll. Public so tests can drive it without timers. */
  async tick(): Promise<void> {
    const t = this.now();
    if ((t - this.lastReceiver) * 1000 >= this.receiverMs) {
      this.lastReceiver = t;
      await this.reader.refreshReceiver();
    }
    let feed: AircraftFeed | undefined;
    try {
      feed = await this.reader.aircraft(t);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      this.collector.pollFailed(t, reason);
      this.onStatus?.(t, false, reason);
      if (reason !== this.lastError) this.log(`aircraft poll failed: ${errorForLog(e)}`);
      this.lastError = reason;
    }
    if (feed) {
      this.onStatus?.(t, true);
      if (this.lastError !== undefined) {
        this.log(`feed OK again`);
        this.lastError = undefined;
      }
      // The feed answered: anything that goes wrong from here is ours, not the receiver's, so it isn't a failed poll.
      try {
        this.collector.aircraftPoll(t, feed);
      } catch (e) {
        this.log(`couldn't count a poll: ${e instanceof Error ? e.message : String(e)}`);
      }
      this.onAircraft?.(t, feed);
    }

    if ((t - this.lastStats) * 1000 >= this.statsMs) {
      this.lastStats = t;
      let stats;
      try {
        stats = await this.reader.stats();
      } catch (e) {
        this.log(`stats.json poll failed: ${errorForLog(e)}`);
      }
      if (stats) {
        try {
          this.collector.statsPoll(t, stats);
        } catch (e) {
          this.log(`couldn't count the receiver stats: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  }
}
