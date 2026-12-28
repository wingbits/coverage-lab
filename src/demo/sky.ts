// Made-up air traffic for the demo stations: aircraft flying over London, and what each demo
// receiver hears of them. Everything is worked out from the time alone (a seeded hash, no stored
// state), so the history made at first start and the live feed after it are one continuous sky,
// and both demo stations hear the same aircraft, as two real receivers a few km apart would.
//
// Not real data and not meant to be: the shapes (a radio horizon that grows with altitude, an
// obstruction in one direction, more traffic by day, a better antenna reaching further) are what
// matter, so the pages and the tour have something believable to show.

import { distanceBearing, type LatLon } from "../collector/geo.ts";
import type { Position, Presence } from "../collector/positions.ts";

/** The middle of the made-up sky: the Royal Observatory, Greenwich. */
export const SKY_CENTER: LatLon = { lat: 51.476852, lon: -0.0005 };
/** Aircraft are followed within this distance of the centre, km. */
const SKY_KM = 480;
/** A made-up airport west of the centre, for climbing and descending traffic (low aircraft close in). */
const AIRPORT = { x: -24, y: -3 };
const KM_PER_DEG_LAT = 111.32;
const KM_PER_DEG_LON = KM_PER_DEG_LAT * Math.cos((SKY_CENTER.lat * Math.PI) / 180);
/** Positions are decoded (or not) on this grid of seconds. */
export const TICK_S = 2;
/** No flight lasts longer than this, s: how far back to look for flights still in the air. */
const MAX_FLIGHT_S = 80 * 60;

// ---- Random numbers from a seed ----

function mix(a: number, b = 0, c = 0): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x7f4a7c15, 0xc2b2ae35) ^ Math.imul(c + 0x165667b1, 0x27d4eb2f);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return h >>> 0;
}
const unit = (h: number) => h / 4294967296;

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- Flights ----

export interface Flight {
  /** ICAO address. */
  addr: number;
  t0: number;
  t1: number;
  x0: number;
  y0: number;
  vx: number;
  vy: number;
  kind: "over" | "departure" | "arrival" | "low";
  cruiseFt: number;
  /** Climb or descent, ft/s, for departures and arrivals. */
  climbFtS: number;
}

/** Flights starting per minute: a busy day, a quiet night (London time, roughly). */
function perMinute(minute: number): number {
  const hour = ((minute / 60) % 24 + 24) % 24;
  // 0 at 03:00, 1 from about 08:00 to 21:00.
  const day = 0.5 - 0.5 * Math.cos(((hour - 3) / 24) * 2 * Math.PI);
  return 0.3 + 1.9 * Math.min(1, day * 1.35);
}

/** The flights that start in one minute (epoch minutes). */
export function flightsStarting(minute: number): Flight[] {
  const r = rng(mix(minute, 0x5eed));
  const mean = perMinute(minute);
  const n = Math.floor(mean) + (r() < mean - Math.floor(mean) ? 1 : 0);
  const out: Flight[] = [];
  for (let k = 0; k < n; k++) {
    const t0 = minute * 60 + r() * 60;
    const addr = 0x400000 + (mix(minute, k, 0xa11) % 0x3ffff);
    const pick = r();
    // Mostly airliners at cruise; about a third lower: short hops, and traffic climbing or
    // descending for other airports, so every height is flown near the station too.
    const level = r();
    const cruiseFt = level < 0.34 ? 6000 + 1000 * Math.floor((level / 0.34) * 24) : 30000 + 1000 * Math.floor(r() * 10);
    // 700 to 2,400 ft a minute.
    const climbFtS = 12 + 28 * r();
    if (pick < 0.62) {
      // Overflight: a chord across the sky circle.
      const a = r() * 2 * Math.PI;
      const b = a + Math.PI + (r() - 0.5) * 2.2;
      const x0 = SKY_KM * Math.cos(a);
      const y0 = SKY_KM * Math.sin(a);
      const x1 = SKY_KM * Math.cos(b);
      const y1 = SKY_KM * Math.sin(b);
      const v = 0.21 + r() * 0.05;
      const len = Math.hypot(x1 - x0, y1 - y0);
      out.push({ addr, t0, t1: t0 + len / v, x0, y0, vx: ((x1 - x0) / len) * v, vy: ((y1 - y0) / len) * v, kind: "over", cruiseFt, climbFtS });
    } else if (pick < 0.9) {
      // From or to the airport, on a few busy headings.
      const departure = r() < 0.5;
      const heading = [0.3, 1.4, 2.6, 3.4, 4.5, 5.6][Math.floor(r() * 6)]! + (r() - 0.5) * 0.5;
      const v = 0.19 + r() * 0.04;
      const len = SKY_KM * 0.95;
      const ux = Math.cos(heading);
      const uy = Math.sin(heading);
      const dur = len / v;
      if (departure) out.push({ addr, t0, t1: t0 + dur, x0: AIRPORT.x, y0: AIRPORT.y, vx: ux * v, vy: uy * v, kind: "departure", cruiseFt: Math.max(cruiseFt, 24000), climbFtS });
      else out.push({ addr, t0, t1: t0 + dur, x0: AIRPORT.x + ux * len, y0: AIRPORT.y + uy * len, vx: -ux * v, vy: -uy * v, kind: "arrival", cruiseFt: Math.max(cruiseFt, 24000), climbFtS });
    } else {
      // Light aircraft and helicopters, low and slow, closer in.
      const a = r() * 2 * Math.PI;
      const b = a + Math.PI + (r() - 0.5) * 2;
      const R = 110;
      const x0 = R * Math.cos(a);
      const y0 = R * Math.sin(a);
      const x1 = R * Math.cos(b);
      const y1 = R * Math.sin(b);
      const v = 0.05 + r() * 0.03;
      const len = Math.hypot(x1 - x0, y1 - y0);
      out.push({ addr, t0, t1: Math.min(t0 + len / v, t0 + MAX_FLIGHT_S), x0, y0, vx: ((x1 - x0) / len) * v, vy: ((y1 - y0) / len) * v, kind: "low", cruiseFt: 1000 + 500 * Math.floor(r() * 12), climbFtS });
    }
  }
  return out;
}

/** Where a flight is at time t: km east and north of the centre, and feet. */
export function flightAt(f: Flight, t: number): { x: number; y: number; altFt: number } {
  const s = t - f.t0;
  const x = f.x0 + f.vx * s;
  const y = f.y0 + f.vy * s;
  let altFt = f.cruiseFt;
  // Up after take-off, and down before landing, each at its own rate.
  if (f.kind === "departure") altFt = Math.min(f.cruiseFt, f.climbFtS * s);
  else if (f.kind === "arrival") altFt = Math.min(f.cruiseFt, f.climbFtS * (f.t1 - t));
  return { x, y, altFt: Math.max(0, Math.round(altFt / 25) * 25) };
}

export function toLatLon(x: number, y: number): LatLon {
  return { lat: SKY_CENTER.lat + y / KM_PER_DEG_LAT, lon: SKY_CENTER.lon + x / KM_PER_DEG_LON };
}

/** Flights in the air at time t, kept per minute so a run of nearby times doesn't make them again. */
export class Sky {
  private byMinute = new Map<number, Flight[]>();

  inAir(t: number): Flight[] {
    const out: Flight[] = [];
    const last = Math.floor(t / 60);
    for (let m = Math.floor((t - MAX_FLIGHT_S) / 60); m <= last; m++) {
      let list = this.byMinute.get(m);
      if (!list) {
        list = flightsStarting(m);
        this.byMinute.set(m, list);
      }
      for (const f of list) if (f.t0 <= t && t < f.t1) out.push(f);
    }
    // Keep the minutes still needed.
    const oldest = Math.floor((t - MAX_FLIGHT_S) / 60) - 1;
    for (const m of this.byMinute.keys()) if (m < oldest) this.byMinute.delete(m);
    return out;
  }
}

// ---- The demo receivers ----

export interface DemoSite {
  key: string;
  name: string;
  position: LatLon;
  /** Antenna height above the ground around it, m. */
  antennaM: number;
  /** When its decoder "started" (stats.json's total.start): different for each, as for real receivers. */
  startedAt: number;
  /** Lowest elevation heard at time t, by direction: obstacles around the antenna. */
  mask(bearing: number, t: number): number;
  /** How well it hears at time t: 1 is a good setup. */
  sensitivity(t: number): number;
  /** Its gain at time t, dB. */
  gainDb(t: number): number;
}

/** How a gain setting does on this made-up receiver: 43.9 dB suits it best. */
function gainFactor(db: number): number {
  return 1 - Math.min(0.14, Math.abs(db - 43.9) * 0.012);
}

/**
 * Lowest elevation heard over obstacles around an antenna low down (trees, houses): a little
 * uneven from one direction to the next, as real surroundings are, and worse where trees stand to
 * the south-west and houses to the east.
 */
function lowMount(bearing: number): number {
  const slice = Math.floor(bearing / 5);
  const rough = 0.12 * unit(mix(slice, 0x7ee5));
  if (bearing >= 200 && bearing < 250) return 0.95 + rough; // trees
  if (bearing >= 70 && bearing < 115) return 0.8 + rough; // houses
  return 0.55 + rough;
}

/** A mast above the obstacles: clear all round but for a chimney stack. */
function clearMount(bearing: number): number {
  return bearing >= 30 && bearing < 40 ? 0.5 : 0.05;
}

/**
 * The two demo stations, on one property with the same hardware, as an owner trying a better
 * mount would have: the main station's antenna is 5 m up among trees and houses; its gain is changed
 * a few times. The test bed beside it saw the same until its mast was raised to 10 m, about two days
 * before the demo starts, clearing them. Height mostly changes how far low aircraft are heard: high
 * ones clear the obstacles from either. Times are whole minutes, so the same plan is made again
 * after a restart.
 */
export function demoSites(plan: DemoPlan): DemoSite[] {
  const roof: DemoSite = {
    key: "roof",
    name: "Roof (demo)",
    position: SKY_CENTER,
    antennaM: 5,
    startedAt: plan.start - 3600 + 0.4,
    mask: (b) => lowMount(b),
    sensitivity: (t) => 0.88 * gainFactor(roof.gainDb(t)),
    gainDb: (t) => {
      let g = 49.6;
      for (const c of plan.gainChanges) if (t >= c.at) g = c.db;
      return g;
    },
  };
  const testBed: DemoSite = {
    key: "test-bed",
    name: "Test bed (demo)",
    position: SKY_CENTER,
    antennaM: 5,
    startedAt: plan.start - 5400 + 0.7,
    mask: (b, t) => (t < plan.antennaAt ? lowMount(b) : clearMount(b)),
    sensitivity: () => 0.88,
    gainDb: () => 43.9,
  };
  return [roof, testBed];
}

export interface DemoPlan {
  /** Where the history starts, epoch seconds. */
  start: number;
  /** When the test bed's mast was raised from 5 m to 10 m (a hand-added marker). */
  antennaAt: number;
  /** The main station's gain changes (automatic gain markers). */
  gainChanges: { at: number; db: number }[];
}

export const HISTORY_DAYS = 8;

/** The plan for demo data made at time `now`. */
export function makePlan(now: number, days = HISTORY_DAYS): DemoPlan {
  const minute = (t: number) => Math.floor(t / 60) * 60;
  const start = minute(now - days * 86400);
  return {
    start,
    antennaAt: minute(now - 2 * 86400 - 3 * 3600) + 7 * 60,
    gainChanges: [
      { at: minute(now - 5 * 86400 + 4 * 3600) + 3 * 60, db: 43.9 },
      { at: minute(now - 3 * 86400 - 6 * 3600) + 11 * 60, db: 40.2 },
      { at: minute(now - 1 * 86400 - 2 * 3600) + 5 * 60, db: 43.9 },
    ],
  };
}

// ---- What a receiver hears ----

const EARTH_R_EFF_M = (4 / 3) * 6371e3;
/** The farthest a good setup hears an aircraft high up, km (before the horizon). */
const RANGE_KM = 400;

export interface Heard {
  addr: number;
  distKm: number;
  bearing: number;
  altFt: number;
  /** Chance of a position on each tick. */
  p: number;
  rssi: number;
  /** Messages a second while heard. */
  rate: number;
  lat: number;
  lon: number;
}

/**
 * Where a flight is at t, seen from the demo roof (both stations are on it): worked out once per
 * time, as both stations ask in turn.
 */
interface Geometry {
  t: number;
  at: ReturnType<typeof flightAt>;
  pos: LatLon;
  km: number;
  bearing: number;
}
const geo = new WeakMap<Flight, Geometry>();
function geometry(from: LatLon, f: Flight, t: number): Geometry {
  const g = geo.get(f);
  if (g && g.t === t && from === SKY_CENTER) return g;
  const at = flightAt(f, t);
  const pos = toLatLon(at.x, at.y);
  const out = { t, at, pos, ...distanceBearing(from, pos) };
  if (from === SKY_CENTER) geo.set(f, out);
  return out;
}

/** What `site` can hear of flight `f` at time t, or null when it's out of reach. */
export function hear(site: DemoSite, f: Flight, t: number): Heard | null {
  const { at, pos, km, bearing } = geometry(site.position, f, t);
  if (km > RANGE_KM * 1.15) return null;
  // Elevation of the aircraft seen from the antenna, with the earth's curve (and normal refraction).
  const m = Math.max(km, 0.05) * 1000;
  const elevDeg = (Math.atan((at.altFt * 0.3048 - site.antennaM - (m * m) / (2 * EARTH_R_EFF_M)) / m) * 180) / Math.PI;
  // What the mount clears (its height) is in the mask: obstacles near a low antenna block more.
  const margin = elevDeg - site.mask(bearing, t);
  if (margin < 0) return null;
  const sens = site.sensitivity(t);
  const reach = RANGE_KM * sens;
  // Fades out towards the edge of its reach, and just above an obstruction.
  const edge = 1 / (1 + Math.exp((km - reach) / 18));
  const low = Math.min(1, margin / 0.35);
  const p = 0.62 * edge * low;
  if (p < 0.02) return null;
  const rssi = Math.max(-49.5, Math.min(-1.5, -3 - 13 * Math.log10(Math.max(km, 1) / 3) + 9 * (sens - 0.85)));
  return { addr: f.addr, distKm: km, bearing, altFt: at.altFt, p, rssi: Math.round(rssi * 10) / 10, rate: 1.5 + 10 * p, lat: pos.lat, lon: pos.lon };
}

/** Whether `site` decoded a position from flight `f` on tick k (k * TICK_S seconds). */
export function decoded(site: DemoSite, f: Flight, k: number, p: number): boolean {
  return unit(mix(f.addr, k, site.startedAt * 10)) < p;
}

/**
 * One tick's positions for a site, from the flights in the air, and with `presenceS` the time in
 * view and messages for that many seconds (counted every few ticks: the same totals, far less work).
 */
export function tickFor(site: DemoSite, flights: Flight[], k: number, presenceS = TICK_S): { positions: Position[]; presence: Presence[] } {
  const t = k * TICK_S;
  const positions: Position[] = [];
  const presence: Presence[] = [];
  for (const f of flights) {
    const h = hear(site, f, t);
    if (!h) continue;
    if (presenceS > 0) presence.push({ addr: h.addr, distKm: h.distKm, bearing: h.bearing, seconds: presenceS, messages: Math.round(h.rate * presenceS) });
    if (decoded(site, f, k, h.p)) positions.push({ addr: h.addr, time: t, distKm: h.distKm, bearing: h.bearing, altFt: h.altFt, rssi: h.rssi });
  }
  return { positions, presence };
}
