// All the stations of one install and their feeds: load them, add, change,
// pause, resume and remove them, and test an address before it's added. A
// station is one device, with at most one feed of each type.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EnvStation } from "../config.ts";
import { discover, FOLDER_NOT_ALLOWED, pageMayUseFolder, parseInput, readStartedAt, type FeedCheck } from "../service/source.ts";
import { DiskGuard, floorFor, type DiskGuardStatus } from "./disk-guard.ts";
import { estimateStation, type Retention } from "./estimate.ts";
import { Feed, JOURNAL_KEEP_S, type FeedStatus } from "./feed.ts";
import { generateHistory } from "../demo/generate.ts";
import { demoSites, makePlan, type DemoPlan } from "../demo/sky.ts";
import { DEMO_PREFIX, isDemoAddress, setDemoPlan } from "../demo/source.ts";
import { FEED_TYPE_LABEL, isFeedType, type FeedType } from "./feed-types.ts";
import { folderBytes, MAX_NAME, newStationId, Registry, type FeedRecord, type StationRecord } from "./registry.ts";
import { appVersion } from "../version.ts";
import { BACKUP_PATTERN } from "../store/db.ts";
import { checkZone, readSavedZone, writeSavedZone, type TimeZoneStatus } from "./time-zone.ts";

/** A feed whose data couldn't be opened (a damaged database, say): listed, so it can be removed, but not running. */
interface Broken {
  record: FeedRecord;
  error: string;
}

export type FeedRow = FeedStatus & { diskBytes: number };

/** A station as the page gets it: the device, and its feeds. */
export interface StationStatus {
  id: string;
  name: string;
  /** Set by FEED or FEEDS: can't be removed from the page. */
  pinned: boolean;
  /** Which one: a FEED station can still be renamed on the page. */
  pinnedBy?: "FEED" | "FEEDS";
  feeds: FeedRow[];
  /** One of the made-up demo stations. */
  demo: boolean;
}

/** demo.json: the demo stations' plan, and whether they were made (so they're made only once by themselves). */
interface DemoFile {
  version: 1;
  /** generating: stopped part-way, made again at the next start. removed: the owner took them away. failed: making them went wrong. */
  state: "generating" | "ready" | "removed" | "failed";
  plan: DemoPlan;
  /** Feed id by demo site key. */
  feedIds: Record<string, string>;
}

/** What the page is told about the demo while it's being made. */
export interface DemoStatus {
  preparing: boolean;
  /** 0 to 1. */
  progress: number;
}

export class StationError extends Error {
  readonly status: number;
  /** Extra detail for the page, e.g. which station an address duplicates. */
  readonly detail?: Record<string, unknown>;
  constructor(status: number, message: string, detail?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

/** What the page gets back from a test: where it looked and what it found. The receiver position is never included. */
export interface TestResult {
  ok: boolean;
  check: Omit<FeedCheck, "location"> & { location: string } | null;
  tried: { location: string; ok: boolean; error?: string }[];
  hints: string[];
  /** The station whose receiver this already is, if any (same decoder start time). */
  duplicateOf?: { id: string; name: string };
}

/** The machine's disk and what each station takes now and at its limits, for the Stations page. */
/** A copy of a feed's database kept from before an upgrade to a newer format. */
export interface BackupInfo {
  stationId: string;
  name: string;
  type: FeedType;
  /** The database format it was copied from. */
  fromVersion: number;
  bytes: number;
  /** When it was made, epoch seconds. */
  madeAt: number;
}

export interface SystemInfo {
  /** The collector's version (src/version.ts). */
  version: string;
  /** Copies kept from before upgrades: they make going back to an older version possible. */
  backups: BackupInfo[];
  /** The drive holding the data folder. Null if it can't be read. */
  disk: { totalBytes: number; freeBytes: number; usedBytes: number; floorBytes: number } | null;
  /** All stations' data now. */
  stationsBytes: number;
  retentionDays: Retention;
  /** One row per feed. */
  stations: {
    /** The feed's id. */
    id: string;
    stationId: string;
    name: string;
    type: FeedType;
    nowBytes: number;
    /** Size once every limit is reached; null when it can't be estimated (no data yet, or its data can't be opened). */
    fullBytes: number | null;
    /** Growth per year after that, from data kept forever. */
    perYearBytes: number;
    daysOfData: number;
    rough: boolean;
  }[];
}

export interface ManagerOptions {
  dataDir: string;
  /** Days each tier is kept (0: forever), for the size estimate. Pruning itself is done in main. */
  retentionDays?: Retention;
  /** This machine's zone, or TIME_ZONE's when timeZoneSet. */
  timeZone: string;
  /** TIME_ZONE (or TZ) is set: the page can't change the zone. */
  timeZoneSet?: boolean;
  liveJournal: boolean;
  lockSettings: boolean;
  /** SHOW_AIRCRAFT: whether the page may get the aircraft in view. Default true. */
  showAircraft?: boolean;
  env: EnvStation[];
  log: (msg: string) => void;
  now?: () => number;
  /** MIN_FREE_MB: the free-space floor, instead of max(1 GB, 5% of the drive). */
  minFreeBytes?: number;
  /** Make the demo stations on a first start with no stations (the app turns this on; tests leave it off). */
  demo?: boolean;
  /** For tests: days of demo history, instead of 8. */
  demoDays?: number;
  /** For tests: the guard to use. */
  diskGuard?: DiskGuard;
}

const DISK_CACHE_S = 60;
/** Address tests from the page (Test, Add, a new address) a minute at most: enough to set up, too few to scan a network with. */
const TESTS_PER_MINUTE = 10;
/** Estimates change slowly; working them out reads the database, so not more than hourly. */
const ESTIMATE_CACHE_S = 3600;

export class Stations {
  readonly locked: boolean;
  /** Whether /api/live may include the aircraft in view (SHOW_AIRCRAFT). */
  readonly showAircraft: boolean;
  private readonly registry: Registry;
  private readonly opts: ManagerOptions;
  private readonly now: () => number;
  /** By feed id. */
  private readonly running = new Map<string, Feed>();
  private readonly broken = new Map<string, Broken>();
  private disk = new Map<string, { at: number; bytes: number }>();
  private estimates = new Map<string, { at: number; value: ReturnType<typeof estimateStation> | null }>();
  /** One change at a time, so two quick clicks can't race. */
  private queue: Promise<unknown> = Promise.resolve();
  /** When the page's recent address tests were made (ms), for TESTS_PER_MINUTE. */
  private testTimes: number[] = [];
  /** Stops new history being saved when the data drive is nearly full. */
  readonly diskGuard: DiskGuard;
  private guardTimer: NodeJS.Timeout | undefined;
  /** Set while the demo stations' history is being made. */
  private demoProgress: number | null = null;
  /** The zone hours and days are counted in, and where it came from. */
  private zone: TimeZoneStatus;

  constructor(opts: ManagerOptions) {
    this.opts = opts;
    const saved = opts.timeZoneSet ? null : readSavedZone(opts.dataDir);
    this.zone = opts.timeZoneSet ? { zone: opts.timeZone, source: "env" } : saved ? { zone: saved, source: "saved" } : { zone: opts.timeZone, source: "machine" };
    this.locked = opts.lockSettings;
    this.showAircraft = opts.showAircraft ?? true;
    this.now = opts.now ?? (() => Date.now() / 1000);
    this.registry = new Registry(opts.dataDir);
    this.diskGuard = opts.diskGuard ?? new DiskGuard(opts.dataDir, { floorBytes: opts.minFreeBytes, log: opts.log, now: opts.now });
  }

  /** Whether new history is being saved, for every page's notice. Null when the drive can't be read. */
  saving(): DiskGuardStatus | null {
    this.diskGuard.saving();
    return this.diskGuard.status();
  }

  /** Read the list, open every feed, and start the recording ones. */
  start(): void {
    this.diskGuard.check();
    // Read the drive every minute, so a page says so soon after it fills (writes check it too).
    this.guardTimer = setInterval(() => this.diskGuard.check(), 60_000);
    this.guardTimer.unref();
    const from = { env: "from TIME_ZONE", saved: "chosen on the page", machine: "this machine's" }[this.zone.source];
    this.opts.log(`time zone ${this.zone.zone} (${from})`);
    for (const note of this.registry.load(this.opts.env, this.now())) this.opts.log(note);
    // The demo receivers need their plan before their feeds connect.
    const demo = this.readDemoFile();
    if (demo) setDemoPlan(demo.plan);
    // One feed that can't be opened mustn't keep the others, or the page, from starting.
    for (const s of this.registry.stations) {
      for (const f of s.feeds) {
        try {
          void this.open(s, f).start();
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          this.broken.set(f.id, { record: f, error });
          this.opts.log(`[${s.name}] couldn't open its ${FEED_TYPE_LABEL[f.type]} data, so it isn't recording: ${error}`);
        }
      }
    }
    const n = this.registry.stations.length;
    this.opts.log(n === 0 ? "no stations yet: add one on the page" : `${n} station${n === 1 ? "" : "s"}`);

    // The demo stations: made by themselves once, on a first start with nothing set up, so the page
    // has something to show and the tour something to walk through. In the background: it takes a while.
    const firstStart = !demo && n === 0 && this.opts.env.length === 0 && !this.locked && this.opts.demo === true;
    if (firstStart || demo?.state === "generating") void this.makeDemo();
  }

  /** The demo's progress while it's being made, for the page; null otherwise. */
  demoStatus(): DemoStatus | null {
    return this.demoProgress === null ? null : { preparing: true, progress: Math.round(this.demoProgress * 100) / 100 };
  }

  /** Make the demo stations again (from the Stations page). Returns at once: they appear when ready. */
  addDemo(): DemoStatus {
    this.checkUnlocked();
    if (this.registry.stations.some((s) => s.demo)) throw new StationError(409, "The demo stations are already there");
    if (this.demoProgress === null) void this.makeDemo();
    return { preparing: true, progress: this.demoProgress ?? 0 };
  }

  /** Remove both demo stations and their data. They don't come back by themselves. */
  removeDemo(): Promise<{ freedBytes: number }> {
    return this.serial(async () => {
      this.checkUnlocked();
      if (this.demoProgress !== null) throw new StationError(409, "The demo stations are still being made: try again when they're ready");
      let freedBytes = 0;
      for (const s of this.registry.stations.filter((r) => r.demo)) {
        for (const f of s.feeds) freedBytes += await this.closeFeed(f.id);
        this.registry.remove(s.id);
      }
      const demo = this.readDemoFile();
      if (demo) this.writeDemoFile({ ...demo, state: "removed" });
      this.opts.log(`demo stations removed, ${Math.round(freedBytes / 1024 / 1024)} MB freed`);
      return { freedBytes };
    });
  }

  private async makeDemo(): Promise<void> {
    if (this.demoProgress !== null) return;
    this.demoProgress = 0;
    const old = this.readDemoFile();
    const now = this.now();
    const plan = makePlan(now, this.opts.demoDays);
    const sites = demoSites(plan);
    // An earlier attempt that stopped part-way left its folders: start those afresh.
    if (old?.state === "generating") for (const id of Object.values(old.feedIds)) if (!this.feedListed(id)) rmSync(this.registry.folderOf(id), { recursive: true, force: true });
    const feedIds = Object.fromEntries(sites.map((s) => [s.key, newStationId()]));
    this.writeDemoFile({ version: 1, state: "generating", plan, feedIds });
    setDemoPlan(plan);
    const started = Date.now();
    this.opts.log("making the demo stations: 8 days of made-up history, in the background");
    try {
      const targets = sites.map((site) => {
        const folder = this.registry.folderOf(feedIds[site.key]!);
        mkdirSync(folder, { recursive: true });
        return { site, folder };
      });
      await generateHistory(targets, plan, now, {
        timeZone: this.zone.zone,
        journalKeepS: JOURNAL_KEEP_S,
        clock: this.now,
        progress: (p) => {
          this.demoProgress = p;
        },
      });
      await this.serial(async () => {
        const t = this.now();
        for (const site of sites) {
          const id = feedIds[site.key]!;
          const feed: FeedRecord = { id, type: "adsb", address: `${DEMO_PREFIX}${site.key}`, recording: true, addedAt: t, receiverStartedAt: site.startedAt };
          const taken = (name: string) => this.registry.stations.some((s) => s.name.toLowerCase() === name.toLowerCase());
          let name = site.name;
          for (let i = 2; taken(name); i++) name = `${site.name} ${i}`;
          const record: StationRecord = { id, name, addedAt: t, demo: true, feeds: [feed] };
          const running = this.openNew(record, feed);
          this.registry.add(record);
          void running.start();
        }
        this.writeDemoFile({ version: 1, state: "ready", plan, feedIds });
      });
      this.opts.log(`demo stations ready, made in ${Math.round((Date.now() - started) / 1000)} s`);
    } catch (e) {
      this.opts.log(`the demo stations couldn't be made: ${e instanceof Error ? e.message : String(e)}`);
      for (const id of Object.values(feedIds)) if (!this.feedListed(id)) rmSync(this.registry.folderOf(id), { recursive: true, force: true });
      this.writeDemoFile({ version: 1, state: "failed", plan, feedIds });
    } finally {
      this.demoProgress = null;
    }
  }

  private feedListed(feedId: string): boolean {
    return this.registry.stations.some((s) => s.feeds.some((f) => f.id === feedId));
  }

  private readDemoFile(): DemoFile | null {
    const path = join(this.opts.dataDir, "demo.json");
    if (!existsSync(path)) return null;
    try {
      const d = JSON.parse(readFileSync(path, "utf8")) as DemoFile;
      return d?.version === 1 && d.plan && d.feedIds ? d : null;
    } catch {
      return null;
    }
  }

  private writeDemoFile(d: DemoFile): void {
    writeFileSync(join(this.opts.dataDir, "demo.json"), JSON.stringify(d, null, 2) + "\n");
  }

  timeZone(): TimeZoneStatus {
    return { ...this.zone };
  }

  /**
   * Count hours and days in another zone from now on. Each feed is closed and opened again: the
   * hour and day so far are saved as they stood and new ones start, as after a restart with a new
   * TIME_ZONE.
   */
  setTimeZone(input: { zone?: unknown }): Promise<TimeZoneStatus> {
    return this.serial(async () => {
      this.checkUnlocked();
      if (this.zone.source === "env") throw new StationError(403, "The time zone is set by TIME_ZONE, so it can't be changed here");
      if (this.demoProgress !== null) throw new StationError(409, "Wait until the demo stations are made");
      const zone = checkZone(input.zone);
      if (!zone) throw new StationError(400, "That isn't a time zone this server knows");
      if (zone === this.zone.zone && this.zone.source === "saved") return this.timeZone();
      writeSavedZone(this.opts.dataDir, zone);
      const old = this.zone.zone;
      this.zone = { zone, source: "saved" };
      if (zone === old) return this.timeZone();
      this.opts.log(`time zone changed on the page from ${old} to ${zone}`);
      for (const [id, feed] of [...this.running]) {
        const found = this.registry.findFeed(id);
        await feed.close();
        this.running.delete(id);
        if (!found) continue;
        try {
          void this.open(found.station, found.feed).start();
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          this.broken.set(id, { record: found.feed, error });
          this.opts.log(`[${found.station.name}] couldn't open its ${FEED_TYPE_LABEL[found.feed.type]} data, so it isn't recording: ${error}`);
        }
      }
      return this.timeZone();
    });
  }

  /** Every running feed, station by station. */
  feeds(): Feed[] {
    return this.registry.stations.flatMap((s) => s.feeds.map((f) => this.running.get(f.id)!).filter(Boolean));
  }

  /** A running feed by its id. */
  feed(feedId: string): Feed | undefined {
    return this.running.get(feedId);
  }

  /**
   * The feed the page's data requests are for: the station's feed of that type,
   * or its first running one. With no station named, the first station that has one.
   */
  resolve(stationId: string | null, type: string | null): Feed | undefined {
    const pick = (s: StationRecord) => {
      const feeds = s.feeds.map((f) => this.running.get(f.id)).filter((f): f is Feed => !!f);
      return type ? feeds.find((f) => f.type === type) : feeds[0];
    };
    if (stationId) {
      const s = this.registry.get(stationId);
      return s ? pick(s) : undefined;
    }
    for (const s of this.registry.stations) {
      const f = pick(s);
      if (f) return f;
    }
    return undefined;
  }

  get hasStations(): boolean {
    return this.registry.stations.length > 0;
  }

  statuses(): StationStatus[] {
    return this.registry.stations.map((s) => this.stationStatus(s));
  }

  private stationStatus(s: StationRecord): StationStatus {
    const feeds: FeedRow[] = [];
    for (const f of s.feeds) {
      const running = this.running.get(f.id);
      const b = this.broken.get(f.id);
      if (running) feeds.push({ ...running.status(), diskBytes: this.diskBytes(f.id) });
      else if (b) feeds.push({ ...brokenStatus(b), diskBytes: this.diskBytes(f.id) });
    }
    return {
      id: s.id,
      name: s.name,
      pinned: s.envKey !== undefined,
      pinnedBy: s.envKey === undefined ? undefined : s.envKey === "FEED" ? "FEED" : "FEEDS",
      feeds,
      demo: s.demo === true,
    };
  }

  system(): SystemInfo {
    const retention = this.opts.retentionDays ?? { block: 30, hour: 365, day: 0 };
    let disk: SystemInfo["disk"] = null;
    try {
      const s = statfsSync(this.opts.dataDir);
      const totalBytes = s.blocks * s.bsize;
      disk = { totalBytes, freeBytes: s.bavail * s.bsize, usedBytes: (s.blocks - s.bfree) * s.bsize, floorBytes: this.diskGuard.status()?.floorBytes ?? floorFor(totalBytes) };
    } catch {
      // Not supported here: the page shows the stations without the disk.
    }
    const t = this.now();
    const stations: SystemInfo["stations"] = [];
    for (const s of this.registry.stations) {
      for (const f of s.feeds) {
        const nowBytes = this.diskBytes(f.id);
        const feed = this.running.get(f.id);
        let e = this.estimates.get(f.id);
        if (!e || t - e.at > ESTIMATE_CACHE_S) {
          let value: ReturnType<typeof estimateStation> | null = null;
          if (feed) {
            try {
              const dbFile = join(this.registry.folderOf(f.id), "coverage-lab.sqlite");
              const overhead = Math.max(0, nowBytes - statSync(dbFile).size);
              value = estimateStation(feed.store.db, retention, overhead, t);
            } catch (err) {
              this.opts.log(`[${s.name}] couldn't estimate its full size: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
          e = { at: t, value };
          this.estimates.set(f.id, e);
        }
        const v = e.value;
        stations.push({
          id: f.id,
          stationId: s.id,
          name: s.name,
          type: f.type,
          nowBytes,
          fullBytes: v && v.daysOfData > 0 ? Math.max(v.fullBytes, nowBytes) : null,
          perYearBytes: v?.perYearBytes ?? 0,
          daysOfData: v?.daysOfData ?? 0,
          rough: v?.rough ?? true,
        });
      }
    }
    return { version: appVersion(), backups: this.backups(), disk, stationsBytes: stations.reduce((n, s) => n + s.nowBytes, 0), retentionDays: retention, stations };
  }

  private diskBytes(feedId: string): number {
    const t = this.now();
    let d = this.disk.get(feedId);
    if (!d || t - d.at > DISK_CACHE_S) {
      d = { at: t, bytes: folderBytes(this.registry.folderOf(feedId), BACKUP_PATTERN) };
      this.disk.set(feedId, d);
    }
    return d.bytes;
  }

  /**
   * Look for a receiver at an address and say what's there. Doesn't change
   * anything. `exceptStationId`: the station being edited, so its own receiver
   * isn't reported as a duplicate.
   */
  /** The page's Test: one at a time (with adding and changing stations), and at most TESTS_PER_MINUTE a minute. */
  pageTest(address: string, exceptStationId?: string, type: FeedType = "adsb"): Promise<TestResult & { startedAt?: number }> {
    return this.serial(async () => {
      const checked = this.checkAddress(address);
      this.countTest();
      return this.test(checked, exceptStationId, type);
    });
  }

  /** Counts a test the page asked for; refuses one past TESTS_PER_MINUTE. Real time, not `now`, which tests may fix. */
  private countTest(): void {
    const t = Date.now();
    this.testTimes = this.testTimes.filter((x) => x > t - 60_000);
    if (this.testTimes.length >= TESTS_PER_MINUTE) throw new StationError(429, "Too many tests: wait a moment and try again");
    this.testTimes.push(t);
  }

  async test(address: string, exceptStationId?: string, type: FeedType = "adsb"): Promise<TestResult & { startedAt?: number }> {
    // A folder typed on the page has to be where receiver software writes (FEED and FEEDS aren't tested here).
    const parsed = parseInput(address);
    if (parsed.kind === "folder" && !(await pageMayUseFolder(parsed.folder))) return { ok: false, check: null, tried: [], hints: [FOLDER_NOT_ALLOWED] };
    // Only ADS-B is read so far; each type will have its own discovery.
    const found = await discover(address);
    // The page gets fixed messages only; anything more goes to the log.
    for (const c of found.tried) if (c.error?.detail) this.opts.log(`address test: ${c.location}: ${c.error.message} (${c.error.detail})`);
    const result: TestResult & { startedAt?: number } = {
      ok: !!found.source,
      check: found.check,
      tried: found.tried.map((c) => ({ location: c.location, ok: c.ok, error: c.error?.message })),
      hints: found.hints,
    };
    if (found.source) {
      const startedAt = await readStartedAt(found.source);
      if (startedAt !== null) {
        result.startedAt = startedAt;
        for (const s of this.registry.stations) {
          if (s.id === exceptStationId) continue;
          if (s.feeds.some((f) => f.type === type && this.running.get(f.id)?.receiverStartedAt === startedAt)) {
            result.duplicateOf = { id: s.id, name: s.name };
            break;
          }
        }
      }
    }
    return result;
  }

  /** Add a station with its first feed. */
  add(input: { name?: unknown; address?: unknown; type?: unknown; allowDuplicate?: unknown }): Promise<StationStatus> {
    return this.serial(async () => {
      this.checkUnlocked();
      const name = this.checkName(input.name);
      const type = this.checkType(input.type);
      const address = this.checkAddress(input.address);
      this.countTest();
      const test = await this.test(address, undefined, type);
      if (!test.ok) throw new StationError(422, "No receiver found at that address", { test });
      if (test.duplicateOf && input.allowDuplicate !== true) {
        throw new StationError(409, `This looks like ${test.duplicateOf.name}, already added`, { test });
      }
      const id = newStationId();
      const t = this.now();
      // A station's first feed shares its id, as stations from before feeds do.
      const feed: FeedRecord = { id, type, address, recording: true, addedAt: t, receiverStartedAt: test.startedAt };
      const record: StationRecord = { id, name, addedAt: t, feeds: [feed] };
      const running = this.openNew(record, feed);
      this.registry.add(record);
      this.opts.log(`[${name}] added`);
      // It was just found, so this is quick: the page then shows it recording straight away.
      await running.start();
      return this.stationStatus(record);
    });
  }

  /** Give a station another feed: one of a type it doesn't have yet. */
  addFeed(stationId: string, input: { address?: unknown; type?: unknown; allowDuplicate?: unknown }): Promise<StationStatus> {
    return this.serial(async () => {
      this.checkUnlocked();
      const record = this.mustGetStation(stationId);
      const type = this.checkType(input.type);
      // The device has one signing identity, so it can serve only one feed of each type.
      if (record.feeds.some((f) => f.type === type)) {
        throw new StationError(409, `${record.name} already has an ${FEED_TYPE_LABEL[type]} feed: a station has one feed of each type`);
      }
      const address = this.checkAddress(input.address);
      this.countTest();
      const test = await this.test(address, stationId, type);
      if (!test.ok) throw new StationError(422, "No receiver found at that address", { test });
      if (test.duplicateOf && input.allowDuplicate !== true) {
        throw new StationError(409, `This looks like ${test.duplicateOf.name}'s receiver, already added`, { test });
      }
      const feed: FeedRecord = { id: newStationId(), type, address, recording: true, addedAt: this.now(), receiverStartedAt: test.startedAt };
      const running = this.openNew(record, feed);
      this.registry.addFeed(stationId, feed);
      this.opts.log(`[${record.name}] ${FEED_TYPE_LABEL[type]} feed added`);
      await running.start();
      return this.stationStatus(record);
    });
  }

  /** Rename a station. */
  update(stationId: string, input: { name?: unknown; address?: unknown }): Promise<StationStatus> {
    return this.serial(async () => {
      this.checkUnlocked();
      const record = this.mustGetStation(stationId);
      if (input.address !== undefined) throw new StationError(400, "An address belongs to a feed: change it on the feed");
      // FEED gives only an address, so its station can be named here; FEEDS gives names too.
      if (record.envKey && record.envKey !== "FEED") {
        throw new StationError(403, "This station is set by the environment (FEEDS), so it can't be renamed here");
      }
      if (input.name !== undefined) this.registry.update(stationId, { name: this.checkName(input.name, stationId) });
      return this.stationStatus(record);
    });
  }

  /**
   * Give a feed a new address (after a new DHCP lease, say). The history
   * carries on: the owner knows which machine it is. Only an address that's
   * already another station's receiver is refused.
   */
  updateFeed(stationId: string, type: string, input: { address?: unknown }): Promise<StationStatus> {
    return this.serial(async () => {
      this.checkUnlocked();
      const { station, record, feed } = this.mustGetFeed(stationId, type);
      if (record.pinned) throw new StationError(403, "This feed's address is set by the environment (FEED or FEEDS), so it can't be changed here");
      if (input.address !== undefined) {
        const address = this.checkAddress(input.address);
      this.countTest();
        if (address !== record.address) {
          const test = await this.test(address, stationId, record.type);
          if (!test.ok) throw new StationError(422, "No receiver found at that address", { test });
          if (test.duplicateOf) throw new StationError(409, `That's ${test.duplicateOf.name}, already added`, { test });
          const change: Partial<FeedRecord> = { address };
          if (test.startedAt !== undefined) change.receiverStartedAt = test.startedAt;
          await feed.update(this.registry.updateFeed(record.id, change));
        }
      }
      return this.stationStatus(station);
    });
  }

  pause(stationId: string, type: string): Promise<StationStatus> {
    return this.serial(async () => {
      this.checkUnlocked();
      const { station, feed } = this.mustGetFeed(stationId, type);
      await feed.pause();
      return this.stationStatus(station);
    });
  }

  resume(stationId: string, type: string): Promise<StationStatus> {
    return this.serial(async () => {
      this.checkUnlocked();
      const { station, feed } = this.mustGetFeed(stationId, type);
      await feed.resume();
      return this.stationStatus(station);
    });
  }

  /** Remove one feed and delete its data. A station's last feed goes with the station. Returns the bytes freed. */
  removeFeed(stationId: string, type: string): Promise<{ freedBytes: number }> {
    return this.serial(async () => {
      this.checkUnlocked();
      const station = this.mustGetStation(stationId);
      const record = station.feeds.find((f) => f.type === type);
      if (!record) throw new StationError(404, "No such feed");
      if (record.pinned) throw new StationError(403, "This feed is set by the environment (FEED or FEEDS), so it can't be removed here");
      if (station.feeds.length === 1) throw new StationError(409, "That's the station's only feed: remove the station instead");
      const freedBytes = await this.closeFeed(record.id);
      this.registry.removeFeed(record.id);
      this.opts.log(`[${station.name}] ${FEED_TYPE_LABEL[record.type]} feed removed, ${Math.round(freedBytes / 1024 / 1024)} MB freed`);
      return { freedBytes };
    });
  }

  /** The copies kept from before upgrades, for every feed. */
  backups(): BackupInfo[] {
    const out: BackupInfo[] = [];
    for (const s of this.registry.stations) {
      for (const f of s.feeds) {
        for (const { file, fromVersion } of backupFiles(this.registry.folderOf(f.id))) {
          try {
            const st = statSync(file);
            out.push({ stationId: s.id, name: s.name, type: f.type, fromVersion, bytes: st.size, madeAt: Math.floor(st.mtimeMs / 1000) });
          } catch {
            // gone meanwhile
          }
        }
      }
    }
    return out;
  }

  /** Delete every copy kept from before upgrades. After this, going back to an older version isn't possible. */
  deleteBackups(): Promise<{ freedBytes: number; deleted: number }> {
    return this.serial(async () => {
      this.checkUnlocked();
      let freedBytes = 0;
      let deleted = 0;
      for (const s of this.registry.stations) {
        for (const f of s.feeds) {
          for (const { file } of backupFiles(this.registry.folderOf(f.id))) {
            try {
              freedBytes += statSync(file).size;
              rmSync(file, { force: true });
              deleted++;
            } catch (e) {
              this.opts.log(`[${s.name}] couldn't delete a backup: ${e instanceof Error ? e.message : String(e)}`);
            }
          }
        }
      }
      this.disk.clear();
      this.opts.log(`deleted ${deleted} backup${deleted === 1 ? "" : "s"} from before upgrades, ${Math.round(freedBytes / 1024 / 1024)} MB freed`);
      return { freedBytes, deleted };
    });
  }

  /** Remove a station, all its feeds and their data. Returns the bytes freed. */
  remove(stationId: string): Promise<{ freedBytes: number }> {
    return this.serial(async () => {
      this.checkUnlocked();
      const station = this.mustGetStation(stationId);
      if (station.envKey) throw new StationError(403, "This station is set by the environment (FEED or FEEDS), so it can't be removed here");
      let freedBytes = 0;
      for (const f of station.feeds) freedBytes += await this.closeFeed(f.id);
      this.registry.remove(stationId);
      this.opts.log(`[${station.name}] removed, ${Math.round(freedBytes / 1024 / 1024)} MB freed`);
      return { freedBytes };
    });
  }

  async close(): Promise<void> {
    await this.queue.catch(() => {});
    clearInterval(this.guardTimer);
    await Promise.all(this.feeds().map((f) => f.close()));
  }

  /** Stop a feed and forget it, returning the bytes its folder holds (deleted by the registry). */
  private async closeFeed(feedId: string): Promise<number> {
    await this.running.get(feedId)?.close();
    this.running.delete(feedId);
    this.broken.delete(feedId);
    this.disk.delete(feedId);
    this.estimates.delete(feedId);
    return folderBytes(this.registry.folderOf(feedId));
  }

  private open(station: StationRecord, record: FeedRecord): Feed {
    const feed = new Feed(record, {
      folder: this.registry.folderOf(record.id),
      stationName: () => this.registry.get(station.id)?.name ?? station.name,
      timeZone: this.zone.zone,
      liveJournal: this.opts.liveJournal,
      log: this.opts.log,
      now: this.opts.now,
      saveRecord: (change) => this.registry.updateFeed(record.id, change),
      canSave: () => this.diskGuard.saving(),
      diskStatus: () => this.diskGuard.status(),
    });
    this.running.set(record.id, feed);
    return feed;
  }

  /** Open a feed that isn't listed yet, so one that can't be opened leaves nothing behind. */
  private openNew(station: StationRecord, record: FeedRecord): Feed {
    try {
      return this.open(station, record);
    } catch (e) {
      rmSync(this.registry.folderOf(record.id), { recursive: true, force: true });
      this.opts.log(`[${station.name}] couldn't be added: ${e instanceof Error ? e.message : String(e)}`);
      throw new StationError(500, "The station's data folder couldn't be set up. The log says why.");
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private mustGetStation(id: string): StationRecord {
    const s = this.registry.get(id);
    if (!s) throw new StationError(404, "No such station");
    return s;
  }

  private mustGetFeed(stationId: string, type: string): { station: StationRecord; record: FeedRecord; feed: Feed } {
    const station = this.mustGetStation(stationId);
    const record = station.feeds.find((f) => f.type === type);
    const feed = record && this.running.get(record.id);
    if (!record || !feed) throw new StationError(404, "No such feed");
    return { station, record, feed };
  }

  private checkUnlocked(): void {
    if (this.locked) throw new StationError(403, "Settings are locked (LOCK_SETTINGS), so stations can't be changed from the page");
  }

  private checkName(v: unknown, exceptId?: string): string {
    if (typeof v !== "string" || !v.trim()) throw new StationError(400, "Give the station a name");
    const name = v.trim().replace(/\s+/g, " ");
    if (name.length > MAX_NAME) throw new StationError(400, `Keep the name to ${MAX_NAME} characters`);
    if (/[\u0000-\u001f\u007f]/.test(name)) throw new StationError(400, "The name has characters that can't be shown");
    if (this.registry.stations.some((s) => s.id !== exceptId && s.name.toLowerCase() === name.toLowerCase())) {
      throw new StationError(409, `There's already a station called ${name}`);
    }
    return name;
  }

  private checkType(v: unknown): FeedType {
    if (v === undefined) return "adsb";
    if (!isFeedType(v)) throw new StationError(400, `This version can't read ${typeof v === "string" ? v.slice(0, 20) : "that kind of"} feeds`);
    return v;
  }

  private checkAddress(v: unknown): string {
    if (typeof v !== "string" || !v.trim()) throw new StationError(400, "Enter the receiver's address");
    if (v.length > 300) throw new StationError(400, "That address is too long");
    // Control characters (a line break, say) would also end up in the log as written.
    if (/[\u0000-\u001f\u007f]/.test(v.trim())) throw new StationError(400, "The address has characters that can't be in one");
    if (isDemoAddress(v.trim())) throw new StationError(400, "That address is only for the demo stations");
    return v.trim();
  }
}

function brokenStatus(b: Broken): FeedStatus {
  const r = b.record;
  return {
    id: r.id,
    type: r.type,
    address: r.address,
    pinned: r.pinned === true,
    state: "broken",
    feed: { ok: false, reason: b.error },
    bytesPerSecond: null,
    aircraft: 0,
    search: { at: 0, message: b.error, hints: [] },
  };
}

/** The backup files in a feed's folder (named by BACKUP_PATTERN; nothing else is ever listed or deleted). */
function backupFiles(dir: string): { file: string; fromVersion: number }[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((n) => {
    const m = BACKUP_PATTERN.exec(n);
    return m ? [{ file: join(dir, n), fromVersion: Number(m[1]) }] : [];
  });
}
