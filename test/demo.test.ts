import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { generateHistory } from "../src/demo/generate.ts";
import { Sky, TICK_S, demoSites, makePlan, tickFor, type DemoPlan } from "../src/demo/sky.ts";
import { DemoSource, demoSource, setDemoPlan } from "../src/demo/source.ts";
import { Stations } from "../src/stations/manager.ts";

const dirs: string[] = [];
const tmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const NOW = 1_796_000_000;

describe("demo sky", () => {
  it("is the same sky for the same time, whenever it's asked", () => {
    const t = NOW - 3600;
    const a = new Sky().inAir(t).map((f) => f.addr);
    const b = new Sky().inAir(t).map((f) => f.addr);
    expect(a.length).toBeGreaterThan(20);
    expect(b).toEqual(a);
  });

  it("the raised test bed hears more low aircraft, and lower, than the roof", () => {
    const plan = makePlan(NOW);
    const [roof, testBed] = demoSites(plan);
    const sky = new Sky();
    const low = [0, 0];
    const lowest = [Infinity, Infinity];
    // Half an hour after the mast went up.
    const from = plan.antennaAt + 3600;
    for (let k = Math.floor(from / TICK_S); k < Math.floor((from + 1800) / TICK_S); k++) {
      const air = sky.inAir(k * TICK_S);
      [roof!, testBed!].forEach((s, i) => {
        for (const p of tickFor(s, air, k).positions) {
          if ((p.altFt ?? 0) < 10000) low[i]!++;
          if (p.distKm > 100) lowest[i] = Math.min(lowest[i]!, p.altFt ?? Infinity);
        }
      });
    }
    expect(low[1]).toBeGreaterThan(low[0]! * 1.2);
    expect(lowest[1]).toBeLessThan(lowest[0]!);
  });
});

describe("demo history", () => {
  it("records periods, gain markers and the mast marker, and catches up with the clock", async () => {
    const now = NOW;
    // Three hours, with the mast raised an hour in and the roof's gain changed twice.
    const plan: DemoPlan = { start: now - 3 * 3600, antennaAt: now - 2 * 3600, gainChanges: [{ at: now - 7000, db: 40.2 }, { at: now - 3000, db: 43.9 }] };
    const targets = demoSites(plan).map((site) => {
      const folder = join(tmp("demo-gen-"), site.key);
      mkdirSync(folder, { recursive: true });
      return { site, folder };
    });
    let asked = 0;
    const end = await generateHistory(targets, plan, now, {
      timeZone: "UTC",
      journalKeepS: 1800,
      // The clock moves on while it runs (here a minute and a half, then it stops): it keeps going until caught up.
      clock: () => now + 30 * Math.min(++asked, 3),
    });
    expect(end).toBe(now + 90);

    for (const { site, folder } of targets) {
      const db = new Database(join(folder, "coverage-lab.sqlite"), { readonly: true });
      const periods = db.prepare("SELECT count(*) AS n FROM periods").get() as { n: number };
      const markers = db.prepare("SELECT kind, label FROM markers").all() as { kind: string; label: string }[];
      // Low-altitude steps for the 3D view, through the real collector.
      const low = db.prepare("SELECT count(*) AS n FROM period_low").get() as { n: number };
      db.close();
      expect(periods.n).toBeGreaterThan(10);
      expect(low.n).toBeGreaterThan(10);
      if (site.key === "test-bed") expect(markers.some((m) => m.kind === "antenna" && /Mast raised/.test(m.label))).toBe(true);
      else expect(markers.filter((m) => m.kind === "gain").length).toBeGreaterThanOrEqual(2);
      // The Live journal, so Live is full at once.
      expect(readdirSync(join(folder, "live")).length).toBeGreaterThan(0);
    }
  }, 60_000);
});

describe("demo receiver", () => {
  it("answers like readsb, from the same sky", async () => {
    const plan = makePlan(NOW);
    const src = new DemoSource(demoSites(plan)[1]!, () => NOW);
    const receiver = (await src.getJson("receiver.json")) as Record<string, unknown>;
    expect(receiver.readsb).toBe(true);
    const ac = (await src.getJson("aircraft.json")) as { aircraft: { hex: string; lat: number; lon: number; seen_pos: number }[] };
    expect(ac.aircraft.length).toBeGreaterThan(5);
    for (const a of ac.aircraft) {
      expect(a.hex).toMatch(/^[0-9a-f]{6}$/);
      expect(a.seen_pos).toBeLessThanOrEqual(60);
    }
    const stats = (await src.getJson("stats.json")) as { gain_db: number; last1min: { local: { signal: number; noise: number } } };
    expect(stats.gain_db).toBe(43.9);
    expect(stats.last1min.local.signal).toBeGreaterThan(stats.last1min.local.noise);
  });

  it("is only there for a demo address with a plan", () => {
    setDemoPlan(null);
    expect(demoSource("demo:roof")).toBeNull();
    setDemoPlan(makePlan(NOW));
    expect(demoSource("demo:roof")).not.toBeNull();
    expect(demoSource("demo:nowhere")).toBeNull();
    expect(demoSource("http://192.0.2.1:8080")).toBeNull();
  });
});

describe("demo stations", () => {
  const start = (dataDir: string, opts: { demo?: boolean; lockSettings?: boolean; timeZone?: string; timeZoneSet?: boolean } = {}) => {
    const logs: string[] = [];
    const s = new Stations({
      dataDir,
      timeZone: opts.timeZone ?? "UTC",
      timeZoneSet: opts.timeZoneSet,
      liveJournal: true,
      lockSettings: opts.lockSettings ?? false,
      env: [],
      log: (m) => logs.push(m),
      demo: opts.demo ?? true,
      demoDays: 0.02,
    });
    s.start();
    return { s, logs };
  };
  const ready = async (s: Stations) => {
    for (let i = 0; i < 200 && (s.demoStatus() || !s.statuses().some((x) => x.demo)); i++) await new Promise((r) => setTimeout(r, 50));
  };

  it("are made once on a first start, removed together, and not made again after", async () => {
    const dir = tmp("demo-stations-");
    let { s } = start(dir);
    expect(s.demoStatus()?.preparing).toBe(true);
    await ready(s);
    const made = s.statuses();
    expect(made.map((x) => x.name).sort()).toEqual(["Roof (demo)", "Test bed (demo)"]);
    expect(made.every((x) => x.demo)).toBe(true);
    // Typed on the page, a demo address is refused.
    await expect(s.pageTest("demo:roof", undefined, "adsb")).rejects.toThrow(/only for the demo/);

    await s.removeDemo();
    expect(s.statuses()).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, "demo.json"), "utf8")).state).toBe("removed");
    await s.close();

    // A restart doesn't bring them back.
    ({ s } = start(dir));
    expect(s.demoStatus()).toBeNull();
    expect(s.statuses()).toEqual([]);
    // The Stations page can.
    s.addDemo();
    await ready(s);
    expect(s.statuses().filter((x) => x.demo)).toHaveLength(2);
    await s.close();
  }, 60_000);

  it("aren't made when settings are locked, or by default (tests, embedding)", async () => {
    const locked = tmp("demo-locked-");
    const a = start(locked, { lockSettings: true });
    expect(a.s.demoStatus()).toBeNull();
    await a.s.close();
    const off = tmp("demo-off-");
    const b = start(off, { demo: false });
    expect(b.s.demoStatus()).toBeNull();
    expect(existsSync(join(off, "demo.json"))).toBe(false);
    await b.s.close();
  });

  it("count in a time zone chosen on the page, which the stations switch to at once and keep", async () => {
    const dir = tmp("demo-zone-");
    let { s, logs } = start(dir);
    expect(s.timeZone()).toEqual({ zone: "UTC", source: "machine" });
    await expect(s.setTimeZone({ zone: "Europe/London" })).rejects.toThrow(/Wait until the demo/);
    await ready(s);
    await expect(s.setTimeZone({ zone: "Mars/Olympus" })).rejects.toThrow(/isn't a time zone/);
    await expect(s.setTimeZone({ zone: "../../etc" })).rejects.toThrow(/isn't a time zone/);
    expect(await s.setTimeZone({ zone: "Europe/London" })).toEqual({ zone: "Europe/London", source: "saved" });
    // Each station's hour and day so far are closed in the old zone, and it records on.
    await new Promise((r) => setTimeout(r, 300));
    expect(logs.filter((l) => /time zone changed from UTC to Europe\/London/.test(l))).toHaveLength(2);
    expect(s.statuses().every((x) => x.feeds.every((f) => f.state !== "broken"))).toBe(true);
    await s.close();

    // Kept across a restart; TIME_ZONE wins over it, and then it can't be changed on the page.
    ({ s, logs } = start(dir));
    expect(s.timeZone()).toEqual({ zone: "Europe/London", source: "saved" });
    await s.close();
    ({ s } = start(dir, { timeZone: "Asia/Tokyo", timeZoneSet: true }));
    expect(s.timeZone()).toEqual({ zone: "Asia/Tokyo", source: "env" });
    await expect(s.setTimeZone({ zone: "Europe/Paris" })).rejects.toThrow(/set by TIME_ZONE/);
    await s.close();
    ({ s } = start(dir, { lockSettings: true }));
    await expect(s.setTimeZone({ zone: "Europe/Paris" })).rejects.toThrow(/locked/);
    await s.close();
  }, 60_000);
});
