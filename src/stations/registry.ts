// The station list, DATA_DIR/stations.json, and each feed's folder,
// DATA_DIR/stations/<feed id>/. A station is one device (a Pi, a Hyfix unit)
// with one signing identity, so it has at most one feed of each type; each feed
// has its own receiver chain, address, database and markers. Removing a feed
// removes its folder; removing a station removes all of its feeds.

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EnvStation } from "../config.ts";
import { isFeedType, type FeedType } from "./feed-types.ts";

export interface FeedRecord {
  /** Random. Names the feed's folder. A feed migrated from a version 1 list keeps its station's id. */
  id: string;
  type: FeedType;
  /** What the owner entered: an IP or host, a URL, or a folder path. */
  address: string;
  /** False while paused: not polled at all. */
  recording: boolean;
  /** When it was paused, epoch seconds, so "resumed after" survives a restart. */
  pausedAt?: number;
  /** When the receiver's decoder last started, as last seen: spots the same receiver added under a second address. */
  receiverStartedAt?: number;
  /** Its address comes from FEED or FEEDS, so the page can't change it or remove the feed. */
  pinned?: true;
  addedAt: number;
}

export interface StationRecord {
  /** Random, so it says nothing about the station. */
  id: string;
  /** Whatever the owner calls it ("Roof", "Barn 2"). */
  name: string;
  /** Set for stations from FEED or FEEDS ("FEED" or "FEEDS:<name>"): those can't be removed from the page. */
  envKey?: string;
  addedAt: number;
  /** At most one of each type, in the order they were added. */
  feeds: FeedRecord[];
  /** One of the made-up demo stations: removed together, from the first-run tour or the Stations page. */
  demo?: true;
}

interface StationsFile {
  version: 2;
  stations: StationRecord[];
}

/** Version 1 (before feeds): one record per receiver, which becomes a station with one ADS-B feed. */
interface V1Record {
  id: string;
  name: string;
  address: string;
  recording: boolean;
  pausedAt?: number;
  envKey?: string;
  receiverStartedAt?: number;
  addedAt: number;
}

const FILE = "stations.json";
const LEGACY_DB = "coverage-lab.sqlite";
const ID_RE = /^[a-z0-9]{8,32}$/;
export const MAX_NAME = 40;

export function newStationId(): string {
  return randomBytes(6).toString("hex");
}

export function isStationId(id: string): boolean {
  return ID_RE.test(id);
}

function fromV1(r: V1Record): StationRecord {
  const feed: FeedRecord = { id: r.id, type: "adsb", address: r.address ?? "", recording: r.recording !== false, addedAt: r.addedAt ?? 0 };
  if (r.pausedAt !== undefined) feed.pausedAt = r.pausedAt;
  if (r.receiverStartedAt !== undefined) feed.receiverStartedAt = r.receiverStartedAt;
  if (r.envKey !== undefined) feed.pinned = true;
  const station: StationRecord = { id: r.id, name: r.name, addedAt: r.addedAt ?? 0, feeds: [feed] };
  if (r.envKey !== undefined) station.envKey = r.envKey;
  return station;
}

export class Registry {
  readonly dataDir: string;
  private records: StationRecord[] = [];

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  get stations(): readonly StationRecord[] {
    return this.records;
  }

  /** A feed's folder. Feed ids and station ids are drawn from the same space, so they never collide. */
  folderOf(feedId: string): string {
    if (!isStationId(feedId)) throw new Error(`bad feed id "${feedId}"`);
    return join(this.dataDir, "stations", feedId);
  }

  /**
   * Read the list (moving a version 1 list to version 2), bring it in line
   * with FEED/FEEDS, and move a database from before stations existed into the
   * first feed's folder. Returns notes for the log.
   */
  load(env: EnvStation[], now: number): string[] {
    const notes: string[] = [];
    mkdirSync(join(this.dataDir, "stations"), { recursive: true });
    const path = join(this.dataDir, FILE);
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; stations?: unknown };
      if (!Array.isArray(parsed.stations) || (parsed.version !== 1 && parsed.version !== 2)) throw new Error(`${path} isn't a station list this version understands`);
      if (parsed.version === 1) {
        this.records = (parsed.stations as V1Record[]).filter((s) => isStationId(s.id)).map(fromV1);
        // Keep the old list beside the new one, in case this version is rolled back.
        if (this.records.length > 0) {
          writeFileSync(`${path}.v1`, readFileSync(path));
          notes.push(`station list moved to version 2 (stations with feeds); the old one is kept as ${FILE}.v1`);
        }
      } else {
        this.records = (parsed.stations as StationRecord[])
          .filter((s) => isStationId(s.id) && Array.isArray(s.feeds))
          .map((s) => ({ ...s, feeds: s.feeds.filter((f) => isStationId(f.id) && isFeedType(f.type)) }));
      }
    }

    for (const e of env) {
      // A FEEDS name can't be changed on the page, so it mustn't take one a station there already has.
      if (e.key !== "FEED") {
        const clash = this.records.find((s) => s.envKey !== e.key && s.name.toLowerCase() === e.name.toLowerCase());
        if (clash) throw new Error(`FEEDS: there's already a station called ${clash.name}${clash.envKey ? "" : " (added on the page)"}: give the FEEDS one another name`);
      }
      let station = this.records.find((s) => s.envKey === e.key);
      if (!station) {
        station = { id: newStationId(), name: e.name, envKey: e.key, addedAt: now, feeds: [] };
        this.records.push(station);
        notes.push(`${e.name}: added from ${e.key.split(":")[0]}`);
      } else if (e.key !== "FEED") station.name = e.name;
      const feed = station.feeds.find((f) => f.type === e.type);
      if (feed) {
        if (feed.address !== e.address) notes.push(`${station.name}: ${e.type} address changed in ${e.key.split(":")[0]}`);
        feed.address = e.address;
        feed.pinned = true;
      } else {
        station.feeds.push({ id: station.feeds.length === 0 && !this.anyFeedHasId(station.id) ? station.id : newStationId(), type: e.type, address: e.address, recording: true, pinned: true, addedAt: now });
        if (station.feeds.length > 1) notes.push(`${station.name}: ${e.type} feed added from ${e.key.split(":")[0]}`);
      }
    }
    // Stations and feeds no longer in the environment stay, but can now be edited on the page.
    for (const s of this.records) {
      const fromEnv = env.filter((e) => e.key === s.envKey);
      if (s.envKey && fromEnv.length === 0) {
        notes.push(`${s.name}: no longer set by the environment, so it can be edited on the page`);
        delete s.envKey;
      }
      for (const f of s.feeds) {
        if (f.pinned && !fromEnv.some((e) => e.type === f.type)) delete f.pinned;
      }
    }

    // A database from before stations: it belongs to the first station's first feed. Crash-safe: the
    // record is saved first, so the folder's id is kept; the files go into a staging folder, then into
    // the feed's folder with the database last; a staging folder left by a crash is finished next start.
    const legacy = join(this.dataDir, LEGACY_DB);
    const staging = join(this.dataDir, "stations", ".moving-legacy");
    if (existsSync(legacy) || existsSync(staging)) {
      let first = this.records[0];
      if (!first) {
        const id = newStationId();
        first = { id, name: "Station", addedAt: now, feeds: [{ id, type: "adsb", address: "", recording: false, addedAt: now }] };
        this.records.push(first);
      }
      if (first.feeds.length === 0) first.feeds.push({ id: first.id, type: "adsb", address: "", recording: false, addedAt: now });
      const dir = this.folderOf(first.feeds[0]!.id);
      const hasDb = (d: string) => existsSync(join(d, LEGACY_DB));
      if ((existsSync(legacy) || hasDb(staging)) && hasDb(dir)) throw new Error(`both ${legacy} and ${join(dir, LEGACY_DB)} exist: move one away`);
      this.save();
      mkdirSync(staging, { recursive: true });
      mkdirSync(dir, { recursive: true });
      const files = [`${LEGACY_DB}-wal`, `${LEGACY_DB}-shm`, "live", LEGACY_DB];
      for (const f of files) if (existsSync(join(this.dataDir, f))) renameSync(join(this.dataDir, f), join(staging, f));
      for (const f of files) {
        const from = join(staging, f);
        if (!existsSync(from)) continue;
        const to = join(dir, f);
        if (f === "live" && existsSync(to)) {
          // The feed's folder already has a journal: add these batches to it.
          for (const b of readdirSync(from)) renameSync(join(from, b), join(to, b));
          rmSync(from, { recursive: true, force: true });
        } else renameSync(from, to);
      }
      rmSync(staging, { recursive: true, force: true });
      notes.push(`${first.name}: moved the existing database into its station folder`);
    }

    this.save();
    return notes;
  }

  private anyFeedHasId(id: string): boolean {
    return this.records.some((s) => s.feeds.some((f) => f.id === id));
  }

  save(): void {
    const path = join(this.dataDir, FILE);
    const tmp = `${path}.tmp`;
    // On disk before it replaces the old one: a power cut can't leave a cut-off list, which would stop every station starting.
    const fd = openSync(tmp, "w");
    try {
      writeFileSync(fd, JSON.stringify({ version: 2, stations: this.records } satisfies StationsFile, null, 2) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  }

  get(id: string): StationRecord | undefined {
    return this.records.find((s) => s.id === id);
  }

  /** The station a feed belongs to, and the feed. */
  findFeed(feedId: string): { station: StationRecord; feed: FeedRecord } | undefined {
    for (const station of this.records) {
      const feed = station.feeds.find((f) => f.id === feedId);
      if (feed) return { station, feed };
    }
    return undefined;
  }

  add(record: StationRecord): void {
    this.records.push(record);
    this.save();
  }

  update(id: string, change: { name?: string }): StationRecord {
    const r = this.get(id);
    if (!r) throw new Error(`no station ${id}`);
    if (change.name !== undefined) r.name = change.name;
    this.save();
    return r;
  }

  addFeed(stationId: string, feed: FeedRecord): void {
    const r = this.get(stationId);
    if (!r) throw new Error(`no station ${stationId}`);
    if (r.feeds.some((f) => f.type === feed.type)) throw new Error(`${r.name} already has a ${feed.type} feed`);
    r.feeds.push(feed);
    this.save();
  }

  updateFeed(feedId: string, change: Partial<Omit<FeedRecord, "id" | "type" | "addedAt">>): FeedRecord {
    const found = this.findFeed(feedId);
    if (!found) throw new Error(`no feed ${feedId}`);
    const f = found.feed;
    Object.assign(f, change);
    for (const [k, v] of Object.entries(change)) if (v === undefined) delete (f as unknown as Record<string, unknown>)[k];
    this.save();
    return f;
  }

  /** Remove one feed and its folder. It must be closed first. */
  removeFeed(feedId: string): void {
    const found = this.findFeed(feedId);
    if (!found) return;
    const dir = this.folderOf(feedId);
    found.station.feeds = found.station.feeds.filter((f) => f.id !== feedId);
    this.save();
    rmSync(dir, { recursive: true, force: true });
  }

  /** Remove a station and all its feeds' folders. They must be closed first. */
  remove(id: string): void {
    const r = this.get(id);
    if (!r) return;
    this.records = this.records.filter((s) => s.id !== id);
    this.save();
    for (const f of r.feeds) rmSync(this.folderOf(f.id), { recursive: true, force: true });
  }
}

/** Bytes used by a folder and everything in it. */
/** Bytes in a folder and below. `skip` leaves out files by name (e.g. backups, which are counted apart). */
export function folderBytes(dir: string, skip?: RegExp): number {
  let total = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) total += folderBytes(p, skip);
    else if (e.isFile() && !skip?.test(e.name)) {
      try {
        total += statSync(p).size;
      } catch {
        // gone meanwhile
      }
    }
  }
  return total;
}
