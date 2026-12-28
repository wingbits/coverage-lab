// Parsing for aircraft.json and stats.json, from readsb or dump1090-fa.
//
// Parsing is tolerant: every field except the few we can't work without is
// optional, and features are detected from the fields present, never from
// the version string (Hyfix builds report an old tag but have newer features).

import { distanceBearing, type LatLon } from "./geo.ts";

/** Feeds give distances in nautical miles. */
export const NM_TO_KM = 1.852;

export class FeedError extends Error {}

export interface AircraftEntry {
  hex: string;
  /** Callsign, padded with spaces by readsb. */
  flight?: string;
  /** Source of the latest data, e.g. adsb_icao, mlat, tisb_icao, adsr_icao. */
  type?: string;
  /** Position, degrees. */
  lat?: number;
  lon?: number;
  /**
   * Distance from the receiver, nautical miles. readsb sends it when it knows its
   * own position; otherwise locate() works it out from lat/lon.
   */
  r_dst?: number;
  /** Bearing from the receiver, degrees clockwise from true north. */
  r_dir?: number;
  alt_baro?: number | "ground";
  alt_geom?: number;
  /** Signal level, dBFS (negative). */
  rssi?: number;
  /** Seconds since the position was last updated. */
  seen_pos?: number;
  /** Messages received from this aircraft since readsb started tracking it. */
  messages?: number;
}

export interface AircraftFeed {
  /** Feed time, epoch seconds. */
  now: number;
  /** Total messages since readsb started. Going down means readsb restarted. */
  messages?: number;
  /** Set when the per-aircraft message counters wrap at 2^bits (binCraft's are 16-bit). */
  messageCounterBits?: number;
  /**
   * Set when the feed's message total can't show a restart: binCraft's is 32 bits,
   * so it wraps every few weeks, and includes readsb's all-time total, so it
   * needn't drop when readsb restarts. Restarts then come from stats.json.
   */
  messagesTotalUnreliable?: boolean;
  aircraft: AircraftEntry[];
}

export interface StatsMinute {
  /** Feed time, epoch seconds. */
  now: number;
  gainDb?: number;
  signalDbfs?: number;
  noiseDbfs?: number;
  peakSignalDbfs?: number;
  strongSignals?: number;
  messagesValid?: number;
  positions?: number;
  maxDistanceM?: number;
  aircraftWithPos?: number;
  /** When the decoder (readsb or dump1090-fa) started, epoch seconds: tells one receiver from another. */
  startedAt?: number;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function parseAircraftFeed(raw: unknown): AircraftFeed {
  if (!isObject(raw)) throw new FeedError("aircraft.json is not a JSON object");
  const now = num(raw.now);
  if (now === undefined) throw new FeedError("aircraft.json has no 'now' timestamp");
  if (!Array.isArray(raw.aircraft)) throw new FeedError("aircraft.json has no 'aircraft' list");

  const aircraft: AircraftEntry[] = [];
  for (const a of raw.aircraft) {
    if (!isObject(a) || typeof a.hex !== "string") continue;
    const altBaro = a.alt_baro === "ground" ? "ground" : num(a.alt_baro);
    aircraft.push({
      hex: a.hex,
      flight: typeof a.flight === "string" ? a.flight.trim() || undefined : undefined,
      type: typeof a.type === "string" ? a.type : undefined,
      lat: num(a.lat),
      lon: num(a.lon),
      r_dst: num(a.r_dst),
      r_dir: num(a.r_dir),
      alt_baro: altBaro,
      alt_geom: num(a.alt_geom),
      rssi: num(a.rssi),
      seen_pos: num(a.seen_pos),
      messages: num(a.messages),
    });
  }
  return { now, messages: num(raw.messages), aircraft };
}

export function parseStats(raw: unknown): StatsMinute {
  if (!isObject(raw)) throw new FeedError("stats.json is not a JSON object");
  const now = num(raw.now);
  if (now === undefined) throw new FeedError("stats.json has no 'now' timestamp");
  const last1min = isObject(raw.last1min) ? raw.last1min : {};
  const local = isObject(last1min.local) ? last1min.local : {};
  const adaptive = isObject(raw.adaptive) ? raw.adaptive : {};
  return {
    now,
    // readsb: at the top. dump1090-fa: in the period's "local" section, or "adaptive" with adaptive gain.
    gainDb: num(raw.gain_db) ?? num(local.gain_db) ?? num(adaptive.gain_db),
    signalDbfs: num(local.signal),
    noiseDbfs: num(local.noise),
    peakSignalDbfs: num(local.peak_signal),
    strongSignals: num(local.strong_signals),
    messagesValid: num(last1min.messages_valid),
    positions: num(last1min.position_count_total),
    maxDistanceM: num(last1min.max_distance),
    aircraftWithPos: num(raw.aircraft_with_pos),
    startedAt: num(isObject(raw.total) ? raw.total.start : undefined),
  };
}

/**
 * Fill in each aircraft's distance and bearing from the receiver position, when
 * both are known. Computing them here, rather than reading readsb's r_dst and
 * r_dir, means every feed works the same (binCraft and dump1090-fa don't send
 * them). Without a receiver position the feed's own values are kept.
 */
export function locate(feed: AircraftFeed, receiver: LatLon | null): AircraftFeed {
  if (!receiver) return feed;
  for (const a of feed.aircraft) {
    if (a.lat === undefined || a.lon === undefined) continue;
    const { km, bearing } = distanceBearing(receiver, { lat: a.lat, lon: a.lon });
    a.r_dst = km / NM_TO_KM;
    a.r_dir = bearing;
  }
  return feed;
}
