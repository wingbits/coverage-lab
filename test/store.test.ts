import Database from "better-sqlite3";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Accumulator } from "../src/collector/accumulator.ts";
import { Store } from "../src/store/db.ts";

let store: Store;

/** The row-per-cell tables versions 1 to 4 kept (as version 4 had them). */
const V4_TABLES = `
CREATE TABLE cells (tier INTEGER NOT NULL, start INTEGER NOT NULL, slice INTEGER NOT NULL, ring INTEGER NOT NULL,
  positions INTEGER NOT NULL, unique_aircraft INTEGER NOT NULL, min_alt_ft INTEGER, rssi_sum REAL NOT NULL, rssi_count INTEGER NOT NULL,
  band0 INTEGER NOT NULL, band1 INTEGER NOT NULL, band2 INTEGER NOT NULL, aircraft_seconds REAL NOT NULL DEFAULT 0,
  messages INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tier, start, slice, ring)) WITHOUT ROWID;
CREATE TABLE reach (tier INTEGER NOT NULL, start INTEGER NOT NULL, slice INTEGER NOT NULL, band INTEGER NOT NULL,
  positions INTEGER NOT NULL, max_km REAL NOT NULL, p995_km REAL NOT NULL, PRIMARY KEY (tier, start, slice, band)) WITHOUT ROWID;
CREATE TABLE alt_hist (tier INTEGER NOT NULL, start INTEGER NOT NULL, dir INTEGER NOT NULL, ring INTEGER NOT NULL,
  alt_bin INTEGER NOT NULL, positions INTEGER NOT NULL, PRIMARY KEY (tier, start, dir, ring, alt_bin)) WITHOUT ROWID;`;
afterEach(() => store?.close());

function snapshot(start: number, positions: { distKm: number; addr: number }[]) {
  const acc = new Accumulator(start, start + 600);
  for (const p of positions) acc.add({ time: start, bearing: 90, altFt: 35000, rssi: -20, ...p });
  return acc.snapshot();
}

describe("Store", () => {
  it("writes a period with its cells, reach and uptime", () => {
    store = new Store(":memory:");
    store.periodClosed("block", snapshot(6000, [{ distKm: 50, addr: 1 }, { distKm: 55, addr: 2 }]), { pollsOk: 599, pollsFailed: 1 });
    const period = store.db.prepare("SELECT * FROM periods").get();
    expect(period).toMatchObject({ tier: 0, start: 6000, end: 6600, positions: 2, unique_aircraft: 2, polls_ok: 599, polls_failed: 1, writes: 1 });
    expect(period).toMatchObject({ max_km: 55, has_alt: 0 });
    const data = store.readPeriod("block", 6000)!;
    expect(data.cells.map((c) => ({ slice: c.slice, ring: c.ring, positions: c.positions, uniqueAircraft: c.uniqueAircraft, band2: c.bandPositions[2] }))).toEqual([
      { slice: 18, ring: 5, positions: 2, uniqueAircraft: 2, band2: 2 },
    ]);
    expect(data.reach.map((r) => ({ band: r.band, positions: r.positions, maxKm: r.maxKm }))).toEqual([
      { band: -1, positions: 2, maxKm: 55 },
      { band: 2, positions: 2, maxKm: 55 },
    ]);
    expect(data.alt).toEqual([]);
  });

  it("merges a period written twice after a restart", () => {
    store = new Store(":memory:");
    store.periodClosed("block", snapshot(6000, [{ distKm: 50, addr: 1 }]), { pollsOk: 100, pollsFailed: 0 });
    store.periodClosed("block", snapshot(6000, [{ distKm: 52, addr: 1 }, { distKm: 120, addr: 2 }]), { pollsOk: 400, pollsFailed: 2 });
    expect(store.db.prepare("SELECT positions, unique_aircraft, polls_ok, polls_failed, writes FROM periods").get()).toEqual({
      positions: 3,
      unique_aircraft: 2,
      polls_ok: 500,
      polls_failed: 2,
      writes: 2,
    });
    const data = store.readPeriod("block", 6000)!;
    expect(data.cells.map((c) => ({ ring: c.ring, positions: c.positions }))).toEqual([
      { ring: 5, positions: 2 },
      { ring: 12, positions: 1 },
    ]);
    expect(data.reach.find((r) => r.band === -1)).toMatchObject({ positions: 3, maxKm: 120 });
    expect(store.db.prepare("SELECT max_km FROM periods").get()).toEqual({ max_km: 120 });
  });

  it("stores receiver stats and automatic markers", () => {
    store = new Store(":memory:");
    store.statsMinute(6000.4, { now: 6000, gainDb: 42.1, noiseDbfs: -30 });
    store.marker({ kind: "gain", time: 6060, fromDb: 42.1, toDb: 49.6 });
    // Held until the next block (or a checkpoint, or closing) writes it.
    expect(store.db.prepare("SELECT count(*) AS n FROM stats").get()).toEqual({ n: 0 });
    expect(store.pendingStats).toHaveLength(1);
    store.writeStats();
    expect(store.db.prepare("SELECT time, gain_db, noise_dbfs, signal_dbfs FROM stats").get()).toEqual({ time: 6000, gain_db: 42.1, noise_dbfs: -30, signal_dbfs: null });
    expect(store.db.prepare("SELECT time, source, kind, label FROM markers").get()).toEqual({
      time: 6060,
      source: "auto",
      kind: "gain",
      label: "gain 42.1 to 49.6",
    });
    expect(store.listMarkers()[0]!.data).toMatchObject({ fromDb: 42.1, toDb: 49.6, changes: 1 });
  });

  it("prunes each tier by its own retention, and keeps forever at 0", () => {
    store = new Store(":memory:");
    const day = 86400;
    const now = 100 * day;
    store.periodClosed("block", snapshot(now - 40 * day, [{ distKm: 50, addr: 1 }]));
    store.periodClosed("block", snapshot(now - 10 * day, [{ distKm: 50, addr: 1 }]));
    store.periodClosed("day", snapshot(now - 99 * day, [{ distKm: 50, addr: 1 }]));
    store.prune(now, { block: 30, hour: 365, day: 0 });
    expect(store.db.prepare("SELECT tier, start FROM periods ORDER BY tier, start").all()).toEqual([
      { tier: 0, start: now - 10 * day },
      { tier: 2, start: now - 99 * day },
    ]);
    expect(store.db.prepare("SELECT tier, start FROM period_data ORDER BY tier, start").all()).toEqual([
      { tier: 0, start: now - 10 * day },
      { tier: 2, start: now - 99 * day },
    ]);
  });

  it("upgrades a version 1 database, keeping its rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "coverage-lab-"));
    const path = join(dir, "v1.sqlite");
    // A minimal v1 database: a period and its one cell.
    const old = new Database(path);
    old.exec(`CREATE TABLE periods (tier INTEGER NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, positions INTEGER NOT NULL,
      unique_aircraft INTEGER NOT NULL, polls_ok INTEGER, polls_failed INTEGER, writes INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (tier, start)) WITHOUT ROWID`);
    old.exec("INSERT INTO periods VALUES (0, 6000, 6600, 7, 2, 600, 0, 1)");
    old.exec(`CREATE TABLE cells (tier INTEGER NOT NULL, start INTEGER NOT NULL, slice INTEGER NOT NULL, ring INTEGER NOT NULL,
      positions INTEGER NOT NULL, unique_aircraft INTEGER NOT NULL, min_alt_ft INTEGER, rssi_sum REAL NOT NULL, rssi_count INTEGER NOT NULL,
      band0 INTEGER NOT NULL, band1 INTEGER NOT NULL, band2 INTEGER NOT NULL, PRIMARY KEY (tier, start, slice, ring)) WITHOUT ROWID`);
    old.exec("INSERT INTO cells VALUES (0, 6000, 18, 5, 7, 2, NULL, 0, 0, 0, 0, 7)");
    old.pragma("user_version = 1");
    old.close();

    store = new Store(path);
    expect(store.db.pragma("user_version", { simple: true })).toBe(6);
    expect(store.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('cells', 'reach', 'alt_hist')").get()).toEqual({ n: 0 });
    expect(store.readPeriod("block", 6000)!.cells).toEqual([
      { slice: 18, ring: 5, positions: 7, uniqueAircraft: 2, minAltFt: null, rssiSum: 0, rssiCount: 0, bandPositions: [0, 0, 7], aircraftSeconds: 0, messages: 0 },
    ]);
    // New writes merge into the old row.
    const acc = new Accumulator(6000, 6600);
    acc.addPresence({ addr: 1, distKm: 55, bearing: 92, seconds: 1, messages: 6 });
    store.periodClosed("block", acc.snapshot());
    expect(store.readPeriod("block", 6000)!.cells).toMatchObject([{ positions: 7, aircraftSeconds: 1, messages: 6 }]);
    rmSync(dir, { recursive: true });
  });

  it("keeps a copy of the database as it was before upgrading it, and only then", () => {
    const dir = mkdtempSync(join(tmpdir(), "coverage-lab-"));
    const path = join(dir, "coverage-lab.sqlite");
    // A new database: nothing to keep.
    store = new Store(path);
    store.periodClosed("block", snapshot(6000, [{ distKm: 50, addr: 1 }]));
    store.close();
    expect(readdirSync(dir).filter((f) => f.includes("backup"))).toEqual([]);

    // Make it look like one written by version 4: a row per cell, no checkpoint_parts.
    const old = new Database(path);
    old.exec("DROP TABLE checkpoint_parts");
    old.exec(V4_TABLES);
    old.exec("INSERT INTO cells VALUES (0, 6000, 18, 5, 1, 1, 35000, -20, 1, 0, 0, 1, 0, 0)");
    old.pragma("user_version = 4");
    old.close();

    store = new Store(path);
    expect(store.db.pragma("user_version", { simple: true })).toBe(6);
    expect(readdirSync(dir).filter((f) => f.includes("backup"))).toEqual(["coverage-lab.sqlite.backup-v4"]);
    const copy = new Database(join(dir, "coverage-lab.sqlite.backup-v4"), { readonly: true });
    expect(copy.pragma("user_version", { simple: true })).toBe(4);
    expect(copy.prepare("SELECT count(*) AS n FROM cells").get()).toEqual({ n: 1 });
    expect(copy.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'checkpoint_parts'").get()).toEqual({ n: 0 });
    copy.close();
    store.close();

    // Opening again: already up to date, no new copy.
    store = new Store(path);
    expect(readdirSync(dir).filter((f) => f.includes("backup"))).toHaveLength(1);
    store.close();
    rmSync(dir, { recursive: true });
  });

  it("turns a version 4 database's rows into one record per period, value for value", () => {
    const dir = mkdtempSync(join(tmpdir(), "coverage-lab-"));
    const path = join(dir, "coverage-lab.sqlite");
    store = new Store(path);
    store.close();
    // Periods with many cells, odd values, positions with and without altitude, written as version 4 rows.
    const snaps = [0, 1, 2].map((i) => {
      const start = 7200 + i * 3600;
      const acc = new Accumulator(start, start + 3600);
      for (let j = 0; j < 400; j++) {
        acc.add({ time: start + j, addr: 1000 + (j % 37), distKm: 3 + ((j * 7.31) % 380), bearing: (j * 13.7) % 360, altFt: j % 9 === 0 ? null : (j * 211) % 41000, rssi: -3.3 - (j % 29) * 0.71 });
        acc.addPresence({ addr: 1000 + (j % 37), distKm: 3 + ((j * 7.31) % 380), bearing: (j * 13.7) % 360, seconds: 0.37, messages: j % 5 });
      }
      return { start, snap: acc.snapshot() };
    });
    const old = new Database(path);
    old.exec("DROP TABLE period_data; DROP TABLE checkpoint_parts");
    old.exec("ALTER TABLE periods DROP COLUMN max_km; ALTER TABLE periods DROP COLUMN has_alt");
    old.exec(V4_TABLES);
    for (const { start, snap } of snaps) {
      old.prepare("INSERT INTO periods (tier, start, end, positions, unique_aircraft) VALUES (1, ?, ?, ?, ?)").run(start, start + 3600, snap.positions, snap.uniqueAircraft);
      for (const c of snap.cells)
        old
          .prepare("INSERT INTO cells VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(start, c.slice, c.ring, c.positions, c.uniqueAircraft, c.minAltFt, c.rssiSum, c.rssiCount, ...c.bandPositions, c.aircraftSeconds, c.messages);
      for (const r of snap.reach) old.prepare("INSERT INTO reach VALUES (1, ?, ?, ?, ?, ?, ?)").run(start, r.slice, r.band, r.positions, r.maxKm, r.p995Km);
      for (const a of snap.altHist ?? []) old.prepare("INSERT INTO alt_hist VALUES (1, ?, ?, ?, ?, ?)").run(start, a.dir, a.ring, a.altBin, a.positions);
    }
    old.pragma("user_version = 4");
    old.close();

    store = new Store(path);
    expect(store.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('cells', 'reach', 'alt_hist')").get()).toEqual({ n: 0 });
    const sorted = <T>(rows: T[], key: (r: T) => number) => [...rows].sort((a, b) => key(a) - key(b));
    for (const { start, snap } of snaps) {
      const back = store.readPeriod("hour", start)!;
      expect(snap.cells.length).toBeGreaterThan(20);
      expect(back.cells).toEqual(sorted(snap.cells, (c) => c.slice * 1e5 + c.ring));
      expect(back.reach).toEqual(sorted(snap.reach, (r) => r.slice * 10 + r.band));
      expect(back.alt).toEqual(sorted(snap.altHist!, (a) => (a.dir * 1e5 + a.ring) * 100 + a.altBin));
      expect(store.db.prepare("SELECT max_km AS m, has_alt AS a FROM periods WHERE tier = 1 AND start = ?").get(start)).toEqual({
        m: Math.max(...snap.reach.filter((r) => r.band === -1).map((r) => r.maxKm)),
        a: 1,
      });
    }
    store.close();
    rmSync(dir, { recursive: true });
  });

  describe("gain change runs", () => {
    const gain = (time: number, fromDb: number, toDb: number) => store.marker({ kind: "gain", time, fromDb, toDb });

    it("collapses changes less than 30 minutes apart into one marker", () => {
      store = new Store(":memory:");
      gain(10_000, 48, 46.6);
      gain(10_000 + 600, 46.6, 44.5);
      gain(10_000 + 1500, 44.5, 43.9);
      const ms = store.listMarkers();
      expect(ms).toHaveLength(1);
      expect(ms[0]).toMatchObject({ time: 10_000, label: "gain 48 to 43.9, 3 changes over 25 min" });
      expect(ms[0]!.data).toMatchObject({
        fromDb: 48,
        toDb: 43.9,
        changes: 3,
        steps: [
          { time: 10_000, db: 46.6 },
          { time: 10_600, db: 44.5 },
          { time: 11_500, db: 43.9 },
        ],
      });
    });

    it("starts a new marker after 30 minutes without a change", () => {
      store = new Store(":memory:");
      gain(10_000, 48, 46.6);
      gain(10_000 + 1801, 46.6, 44.5);
      expect(store.listMarkers().map((m) => m.label)).toEqual(["gain 46.6 to 44.5", "gain 48 to 46.6"]);
    });

    it("measures the gap from the last change, so a long steady stepping stays one run", () => {
      store = new Store(":memory:");
      for (let i = 0; i < 10; i++) gain(10_000 + i * 1200, 48 - i, 47 - i); // every 20 minutes for 3 hours
      const ms = store.listMarkers();
      expect(ms).toHaveLength(1);
      expect(ms[0]!.label).toBe("gain 48 to 38, 10 changes over 3 h");
    });

    it("says when a run ends at the gain it started from", () => {
      store = new Store(":memory:");
      gain(10_000, 40.2, 42.1);
      gain(10_000 + 60, 42.1, 40.2);
      expect(store.listMarkers()[0]!.label).toBe("gain 40.2 and back, 2 changes over 1 min");
    });

    it("re-words labels from older versions on start, but not ones the user edited", () => {
      const dir = mkdtempSync(join(tmpdir(), "gl-"));
      try {
        const path = join(dir, "s.sqlite");
        store = new Store(path);
        gain(10_000, 40.2, 42.1);
        gain(10_000 + 60, 42.1, 40.2);
        gain(20_000, 40.2, 42.1);
        gain(20_000 + 60, 42.1, 40.2);
        // As an older version wrote them; the second one edited by the user.
        const old = "gain 40.2 to 40.2, 2 changes over 1 min";
        for (const m of store.listMarkers()) {
          store.db.prepare("UPDATE markers SET label = ?, data = ? WHERE id = ?").run(m.time === 20_000 ? "my note" : old, JSON.stringify({ ...m.data, autoLabel: old }), m.id);
        }
        store.close();
        store = new Store(path);
        expect(store.listMarkers().map((m) => m.label)).toEqual(["my note", "gain 40.2 and back, 2 changes over 1 min"]);
      } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
        store = new Store(":memory:");
      }
    });

    it("keeps a label the user has edited, while still recording the steps", () => {
      store = new Store(":memory:");
      gain(10_000, 48, 46.6);
      const m = store.listMarkers()[0]!;
      store.updateMarker(m.id, { label: "autogain settling after reboot" });
      gain(10_300, 46.6, 44.5);
      const after = store.listMarkers();
      expect(after).toHaveLength(1);
      expect(after[0]!.label).toBe("autogain settling after reboot");
      expect(after[0]!.data).toMatchObject({ toDb: 44.5, changes: 2 });
    });

    it("isn't broken up by other automatic markers in between", () => {
      store = new Store(":memory:");
      gain(10_000, 48, 46.6);
      store.marker({ kind: "restart", time: 10_100 });
      gain(10_200, 46.6, 44.5);
      // Restart markers don't break a gain run: the gain changes are still one run.
      expect(store.listMarkers().filter((m) => m.kind === "gain")).toHaveLength(1);
    });
  });
});

describe("Giving space back (E13)", () => {
  it("a new file starts in incremental mode; an old one is converted once, keeping its data", () => {
    const dir = mkdtempSync(join(tmpdir(), "vac-"));
    try {
      store = new Store(join(dir, "new.sqlite"));
      expect(store.db.pragma("auto_vacuum", { simple: true })).toBe(2);
      store.close();

      // A file from before: auto_vacuum off.
      const path = join(dir, "old.sqlite");
      store = new Store(path);
      store.db.pragma("auto_vacuum = NONE");
      store.db.exec("VACUUM");
      expect(store.db.pragma("auto_vacuum", { simple: true })).toBe(0);
      store.periodClosed("block", snapshot(6000, [{ distKm: 50, addr: 1 }]));
      store.close();
      store = new Store(path);
      expect(store.db.pragma("auto_vacuum", { simple: true })).toBe(2);
      expect(store.readPeriod("block", 6000)).not.toBeNull();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hands free pages back after a prune that frees more than a fifth of the file, not after a small one", () => {
    const dir = mkdtempSync(join(tmpdir(), "vac-"));
    const path = join(dir, "s.sqlite");
    const size = () => (store.db.pragma("page_count", { simple: true }) as number) * 4096;
    try {
      store = new Store(path);
      const now = 100 * 86400;
      const put = store.db.prepare("INSERT INTO period_data (tier, start, data) VALUES (0, ?, randomblob(4000))");
      // 10 MB of old blocks, 2 MB of recent ones.
      store.db.transaction(() => {
        for (let i = 0; i < 2500; i++) put.run(now - 40 * 86400 + i * 60);
        for (let i = 0; i < 500; i++) put.run(now - 86400 + i);
      })();
      const full = size();
      // Nothing old enough: nothing freed, nothing handed back.
      store.prune(now, { block: 60, hour: 0, day: 0 });
      expect(size()).toBe(full);
      // The old blocks go: most of the file is free, and handed back.
      store.prune(now, { block: 30, hour: 0, day: 0 });
      expect(size()).toBeLessThan(full * 0.3);
      expect(store.db.pragma("freelist_count", { simple: true })).toBe(0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
