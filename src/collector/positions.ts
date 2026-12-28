// Turns successive aircraft.json polls into a stream of new positions.
//
// An aircraft stays in aircraft.json after its position stops updating, so a
// position only counts when it is newer than the last one recorded for that
// aircraft: position time = now - seen_pos.

import { NM_TO_KM, type AircraftEntry, type AircraftFeed } from "./feed.ts";

export interface Position {
  /** ICAO address as a number; non-ICAO addresses (readsb's "~" prefix) get bit 24 set. */
  addr: number;
  /** Epoch seconds. */
  time: number;
  distKm: number;
  /** Degrees clockwise from true north, 0 <= bearing < 360. */
  bearing: number;
  /** Feet, 0 on the ground, null when unknown. */
  altFt: number | null;
  rssi: number | null;
}

/**
 * One aircraft's time in a cell since the previous poll: how long it was
 * there and how many messages we decoded from it meanwhile. Used for the
 * traffic-independent measures (position rate and message rate per aircraft).
 */
export interface Presence {
  addr: number;
  distKm: number;
  bearing: number;
  /** Seconds since the previous poll (feed time). */
  seconds: number;
  /** Messages decoded from this aircraft in those seconds. */
  messages: number;
}

export interface PollResult {
  positions: Position[];
  presence: Presence[];
}

/** An aircraft counts as present while its last position is at most this old. */
export const PRESENT_MAX_AGE_S = 60;

/** If feed snapshots are further apart than this (missed polls), start counting afresh. */
const MAX_POLL_GAP_S = 5;

/**
 * The receiver's time going back further than this is its clock being set back, not a snapshot
 * read again: start afresh from the new time.
 */
const CLOCK_BACK_S = 5;

/** Sources whose positions don't come from this receiver decoding the aircraft itself. */
const EXCLUDED_SOURCES = ["mlat", "tisb", "adsr"];

/** Ignore a position first seen this long after it was received (e.g. at startup). */
const MAX_FIRST_SEEN_AGE_S = 30;

/** readsb rounds seen_pos to 0.1 s, so allow some slack when comparing times. */
const SAME_TIME_TOLERANCE_S = 0.15;

export function parseAddr(hex: string): number | null {
  const nonIcao = hex.startsWith("~");
  const n = Number.parseInt(nonIcao ? hex.slice(1) : hex, 16);
  if (!Number.isFinite(n) || n < 0 || n > 0xffffff) return null;
  return nonIcao ? n | 0x1000000 : n;
}

/** Feet, 0 on the ground: barometric, or GPS when that's all there is. */
export function altitude(a: AircraftEntry): number | null {
  if (a.alt_baro === "ground") return 0;
  return a.alt_baro ?? a.alt_geom ?? null;
}

export class PositionTracker {
  private lastTime = new Map<number, number>();
  private lastMessages = new Map<number, number>();
  private lastFeedTime: number | undefined;

  /** New positions, plus each tracked aircraft's time and messages since the previous poll. */
  poll(feed: AircraftFeed): PollResult {
    const out: Position[] = [];
    const presence: Presence[] = [];
    const present = new Set<number>();

    const elapsed = this.lastFeedTime === undefined ? 0 : feed.now - this.lastFeedTime;
    // The receiver's clock was set back: the times remembered are ahead of every new one, and would
    // hold back each aircraft's positions, and all time in view, until the clock passed them again.
    // At most one position per aircraft in view now is counted twice.
    if (elapsed < -CLOCK_BACK_S) this.lastTime.clear();
    // Same snapshot again (readsb hadn't rewritten the file), or a small step back.
    const sameSnapshot = this.lastFeedTime !== undefined && elapsed <= 0 && elapsed >= -CLOCK_BACK_S;
    // Missed polls: messages would pile into one interval, so don't count this one.
    const countable = elapsed > 0 && elapsed <= MAX_POLL_GAP_S;
    if (!sameSnapshot) this.lastFeedTime = feed.now;

    for (const a of feed.aircraft) {
      const addr = parseAddr(a.hex);
      if (addr === null) continue;
      present.add(addr);

      // The message count moves on for every aircraft, with a position or not, so
      // the messages heard while it had none (or only an MLAT one) are never
      // counted later as if they all came in one second.
      let delta: number | undefined;
      if (a.messages !== undefined && !sameSnapshot) {
        const prev = this.lastMessages.get(addr);
        this.lastMessages.set(addr, a.messages);
        // Needs a baseline from the previous poll. A lower count means readsb restarted
        // tracking it, unless the counter is one that wraps (binCraft's are 16-bit).
        const wrap = feed.messageCounterBits ? 2 ** feed.messageCounterBits : 0;
        delta = prev === undefined ? undefined : a.messages >= prev ? a.messages - prev : wrap ? a.messages + wrap - prev : undefined;
      }

      if (a.r_dst === undefined || a.r_dir === undefined || a.seen_pos === undefined) continue;
      if (a.type && EXCLUDED_SOURCES.some((s) => a.type!.startsWith(s))) continue;

      if (countable && delta !== undefined && a.seen_pos <= PRESENT_MAX_AGE_S) {
        presence.push({
          addr,
          distKm: a.r_dst * NM_TO_KM,
          bearing: ((a.r_dir % 360) + 360) % 360,
          seconds: elapsed,
          messages: delta,
        });
      }

      const time = feed.now - a.seen_pos;
      const last = this.lastTime.get(addr);
      if (last === undefined) {
        if (a.seen_pos > MAX_FIRST_SEEN_AGE_S) continue;
      } else if (time <= last + SAME_TIME_TOLERANCE_S) {
        continue;
      }
      this.lastTime.set(addr, time);

      out.push({
        addr,
        time,
        distKm: a.r_dst * NM_TO_KM,
        bearing: ((a.r_dir % 360) + 360) % 360,
        altFt: altitude(a),
        rssi: a.rssi ?? null,
      });
    }

    // Forget aircraft that have left the feed.
    for (const addr of this.lastTime.keys()) {
      if (!present.has(addr)) this.lastTime.delete(addr);
    }
    for (const addr of this.lastMessages.keys()) {
      if (!present.has(addr)) this.lastMessages.delete(addr);
    }
    return { positions: out, presence };
  }
}
