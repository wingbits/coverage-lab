// Reads one station's feed in the chosen format and hands back aircraft.json-
// shaped snapshots with distance and bearing filled in.

import { decodeBinCraftZstd } from "../collector/bincraft.ts";
import { FeedError, locate, parseAircraftFeed, parseStats, type AircraftFeed, type StatsMinute } from "../collector/feed.ts";
import type { LatLon } from "../collector/geo.ts";
import { readReceiverPosition, SourceError, type FeedFormat, type FeedSource } from "./source.ts";

/** How far back the bytes-per-second figure looks. */
const RATE_WINDOW_S = 300;
/** After the compressed feed fails, use JSON and try it again after 10 min, doubling to 6 h while it keeps failing. */
const BINCRAFT_RETRY_FIRST_S = 600;
const BINCRAFT_RETRY_MAX_S = 6 * 3600;

export class FeedReader {
  readonly source: FeedSource;
  private _format: FeedFormat;
  /** The receiver position, for distance and bearing. Kept in memory only. */
  private receiver: LatLon | null;
  private readonly log: (msg: string) => void;
  private samples: { t: number; bytes: number }[] = [];
  /** While on JSON after the compressed feed failed: when to try it again, and the wait after that. */
  private binCraftRetryAt: number | undefined;
  private binCraftRetryS = BINCRAFT_RETRY_FIRST_S;

  constructor(source: FeedSource, format: FeedFormat, options: { receiver?: LatLon | null; log?: (msg: string) => void } = {}) {
    this.source = source;
    this._format = format;
    this.receiver = options.receiver ?? null;
    this.log = options.log ?? (() => {});
  }

  /** The receiver position in use. Never sent to the page or logged. */
  get receiverPosition(): LatLon | null {
    return this.receiver;
  }

  get format(): FeedFormat {
    return this._format;
  }

  /** Re-read the receiver position (at start and hourly). Keeps the last one if it can't be read. */
  async refreshReceiver(): Promise<void> {
    const pos = await readReceiverPosition(this.source);
    if (pos) this.receiver = pos;
  }

  async aircraft(t: number): Promise<AircraftFeed> {
    const retrying = this.binCraftRetryAt !== undefined && t >= this.binCraftRetryAt;
    if (this._format === "bincraft" || retrying) {
      try {
        const bytes = await this.source.getBytes("aircraft.binCraft.zst");
        this.sample(t, bytes.byteLength);
        const feed = decodeBinCraftZstd(bytes);
        if (feed.receiver) this.receiver = feed.receiver;
        if (retrying) {
          this.log("the compressed feed works again; using it");
          this._format = "bincraft";
          this.binCraftRetryAt = undefined;
          this.binCraftRetryS = BINCRAFT_RETRY_FIRST_S;
        }
        return locate(feed, this.receiver);
      } catch (e) {
        // A snapshot that doesn't decode, or a file that's gone for now (readsb
        // restarting, say): use JSON for a while, then try again.
        if (e instanceof FeedError || (e instanceof SourceError && e.code === "not_found")) {
          if (!retrying) {
            const why = e instanceof FeedError ? `couldn't be read (${e.message})` : "is missing";
            this.log(`the compressed feed ${why}; using aircraft.json, and trying it again in ${Math.round(this.binCraftRetryS / 60)} min`);
          } else {
            this.binCraftRetryS = Math.min(BINCRAFT_RETRY_MAX_S, this.binCraftRetryS * 2);
          }
          this._format = "json";
          this.binCraftRetryAt = t + this.binCraftRetryS;
        } else if (!retrying) {
          throw e;
        }
        // A retry that fails some other way (a timeout): stay on JSON and try again later.
        else this.binCraftRetryAt = t + this.binCraftRetryS;
      }
    }
    const bytes = await this.source.getBytes("aircraft.json");
    this.sample(t, bytes.byteLength);
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new FeedError("aircraft.json isn't JSON");
    }
    return locate(parseAircraftFeed(raw), this.receiver);
  }

  async stats(): Promise<StatsMinute> {
    return parseStats(await this.source.getJson("stats.json"));
  }

  /** Average bytes per second of aircraft snapshots over the last few minutes; null before there's data. */
  bytesPerSecond(now: number): number | null {
    this.trim(now);
    if (this.samples.length < 2) return null;
    const span = now - this.samples[0]!.t;
    if (span <= 0) return null;
    // n samples span n - 1 intervals: leave the first one out.
    return (this.samples.reduce((n, s) => n + s.bytes, 0) - this.samples[0]!.bytes) / span;
  }

  private sample(t: number, bytes: number): void {
    this.samples.push({ t, bytes });
    this.trim(t);
  }

  private trim(now: number): void {
    let i = 0;
    while (i < this.samples.length && this.samples[i]!.t < now - RATE_WINDOW_S) i++;
    if (i > 0) this.samples.splice(0, i);
  }
}
