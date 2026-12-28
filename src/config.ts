// Settings from environment variables, optionally loaded from a .env file.

import { existsSync } from "node:fs";
import type { Tier } from "./collector/periods.ts";
import { MAX_NAME } from "./stations/registry.ts";
import { FEED_TYPES, isFeedType, type FeedType } from "./stations/feed-types.ts";

/**
 * One feed of a station set by the environment: pinned, so the page can't
 * readdress or remove it. Entries with the same key are one station's feeds.
 */
export interface EnvStation {
  /** Which station it came from, to recognise it on the next start: "FEED" or "FEEDS:<name>". */
  key: string;
  name: string;
  type: FeedType;
  address: string;
}

export interface Config {
  /** Station feeds from FEED and FEEDS. Empty is fine: stations can be added on the page. */
  envStations: EnvStation[];
  /** LOCK_SETTINGS: the page can't add, change, pause or remove stations. */
  lockSettings: boolean;
  /**
   * SHOW_AIRCRAFT: the Live page may get the aircraft in view (callsign, exact
   * distance and bearing). Off for a page open to anyone: those, matched with
   * public flight tracking, give away where the station is.
   */
  showAircraft: boolean;
  timeZone: string;
  /** TIME_ZONE or TZ was given, so the page can't change it. */
  timeZoneSet: boolean;
  dataDir: string;
  /** Port and address for the web page. */
  port: number;
  bind: string;
  /** ALLOWED_HOSTS: names the page may be opened by besides IP addresses, localhost and local-only names. */
  allowedHosts: string[];
  retentionDays: Record<Tier, number>;
  /** Keep a journal of the Live windows on disk so a restart doesn't empty them. */
  liveJournal: boolean;
  /** DEMO: make the demo stations on a first start (on by default). */
  demo: boolean;
  /** MIN_FREE_MB: stop saving history below this much free space; unset, the larger of 1 GB and 5% of the drive. */
  minFreeBytes?: number;
}

/** A whole number from min to max: "30days" or "1.5" is refused, not read as 30 or 1. */
function int(name: string, fallback: number, min: number, max: number): number {
  const v = process.env[name]?.trim();
  if (v === undefined || v === "") return fallback;
  if (!/^-?\d+$/.test(v)) throw new Error(`${name} must be a whole number, got "${v}"`);
  const n = Number(v);
  if (n < min || n > max) throw new Error(`${name} must be from ${min} to ${max}, got ${n}`);
  return n;
}

/** A FEEDS station name: the same rules as a name typed on the page. */
function stationName(raw: string, entry: string): string {
  const name = raw.trim().replace(/\s+/g, " ");
  if (!name) throw new Error(`FEEDS entries are name@address or name:type@address, got "${entry}"`);
  if (name.length > MAX_NAME) throw new Error(`FEEDS: keep station names to ${MAX_NAME} characters ("${name}")`);
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error(`FEEDS: the name in "${entry}" has characters that can't be shown`);
  return name;
}

function flag(name: string, fallback: boolean): boolean {
  const v = (process.env[name] ?? "").trim().toLowerCase();
  if (v === "") return fallback;
  if (["on", "true", "1", "yes"].includes(v)) return true;
  if (["off", "false", "0", "no"].includes(v)) return false;
  throw new Error(`${name} must be on or off, got "${v}"`);
}

export function loadConfig(envFile = ".env"): Config {
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  const envStations: EnvStation[] = [];
  const feed = process.env.FEED?.trim();
  if (feed && /[\u0000-\u001f\u007f]/.test(feed)) throw new Error("FEED has control characters in it");
  if (feed) envStations.push({ key: "FEED", name: "Station", type: "adsb", address: feed });
  // FEEDS=Roof@192.0.2.10,Barn@192.0.2.11 (ADS-B). A type after the name picks
  // another feed of the same station, name:type@address, for feed types to come.
  for (const entry of (process.env.FEEDS ?? "").split(",").map((e) => e.trim()).filter(Boolean)) {
    const at = entry.indexOf("@");
    if (at <= 0 || at === entry.length - 1) throw new Error(`FEEDS entries are name@address, got "${entry}"`);
    const [rawName, rawType, ...rest] = entry.slice(0, at).split(":");
    if (rest.length > 0) throw new Error(`FEEDS entries are name@address or name:type@address, got "${entry}"`);
    const name = stationName(rawName!, entry);
    const type = (rawType ?? "adsb").trim().toLowerCase();
    // Names are told apart regardless of case, as on the page.
    const other = envStations.find((s) => s.key.startsWith("FEEDS:") && s.name !== name && s.name.toLowerCase() === name.toLowerCase());
    if (other) throw new Error(`FEEDS has two stations called ${other.name} and ${name}: give them different names`);
    if (!isFeedType(type)) throw new Error(`FEEDS: unknown feed type "${type}" in "${entry}" (known: ${FEED_TYPES.join(", ")})`);
    // A station is one device, with one feed of each type.
    if (envStations.some((s) => s.key === `FEEDS:${name}` && s.type === type)) throw new Error(`FEEDS has ${name}'s ${type} feed twice`);
    const address = entry.slice(at + 1).trim();
    if (/[\u0000-\u001f\u007f]/.test(address)) throw new Error(`FEEDS: the address in "${name}" has control characters`);
    envStations.push({ key: `FEEDS:${name}`, name, type, address });
  }

  const given = process.env.TIME_ZONE || process.env.TZ;
  const valid = (zone: string) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  };
  if (given && !valid(given)) throw new Error(`Unknown time zone "${given}"`);
  // A machine with no zone set can report one that isn't ("Etc/Unknown"): UTC then, and the page offers the browser's.
  const machine = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const timeZone = given || (valid(machine) ? machine : "UTC");

  return {
    envStations,
    lockSettings: flag("LOCK_SETTINGS", false),
    showAircraft: flag("SHOW_AIRCRAFT", true),
    timeZone,
    timeZoneSet: Boolean(given),
    dataDir: process.env.DATA_DIR || "data",
    port: int("PORT", 8505, 1, 65535),
    bind: process.env.BIND || "0.0.0.0",
    allowedHosts: (process.env.ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean),
    retentionDays: {
      block: int("RETENTION_BLOCK_DAYS", 30, 0, 36500),
      hour: int("RETENTION_HOUR_DAYS", 365, 0, 36500),
      day: int("RETENTION_DAY_DAYS", 0, 0, 36500),
    },
    liveJournal: flag("LIVE_JOURNAL", true),
    demo: flag("DEMO", true),
    minFreeBytes: process.env.MIN_FREE_MB?.trim() ? int("MIN_FREE_MB", 0, 0, 1024 * 1024 * 1024) * 1024 * 1024 : undefined,
  };
}
