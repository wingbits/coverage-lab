import { mkdtempSync, rmSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Accumulator, type PeriodSnapshot } from "../src/collector/accumulator.ts";
import { Collector, type AutoMarker, type CollectorSink, type Uptime } from "../src/collector/collector.ts";
import type { Tier } from "../src/collector/periods.ts";
import type { Position, Presence } from "../src/collector/positions.ts";
import { Store } from "../src/store/db.ts";
import { ac, feed } from "./helpers.ts";

class Recorder implements CollectorSink {
  periods: { tier: Tier; snapshot: PeriodSnapshot; uptime?: Uptime }[] = [];
  markers: AutoMarker[] = [];
  periodClosed(tier: Tier, snapshot: PeriodSnapshot, uptime?: Uptime) {
    this.periods.push({ tier, snapshot, uptime });
  }
  statsMinute() {}
  marker(m: AutoMarker) {
    this.markers.push(m);
  }
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** One simulated poll per second: a few positions and some presence. */
function polls(from: number, to: number, seed = 3) {
  const rand = rng(seed);
  const out: { t: number; p: Position[]; q: Presence[] }[] = [];
  for (let t = from; t < to; t++) {
    const p: Position[] = [];
    for (let k = Math.floor(rand() * 4); k > 0; k--) {
      p.push({
        addr: 1 + Math.floor(rand() * 60),
        time: t,
        distKm: rand() * 420,
        bearing: rand() * 360,
        altFt: rand() < 0.1 ? null : Math.round(rand() * 40000),
        rssi: rand() < 0.1 ? null : -3 - rand() * 30,
      });
    }
    out.push({ t, p, q: [{ addr: 1 + Math.floor(rand() * 60), distKm: rand() * 400, bearing: rand() * 360, seconds: 1, messages: Math.floor(rand() * 9) }] });
  }
  return out;
}

const T0 = Date.parse("2026-06-01T10:00:00Z") / 1000;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cp-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("Accumulator state", () => {
  it("carries on after a save and load as if it had never stopped", () => {
    const data = polls(T0, T0 + 3600);
    const whole = new Accumulator(T0, T0 + 3600);
    let first = new Accumulator(T0, T0 + 3600);
    data.forEach((d, i) => {
      for (const p of d.p) whole.add(p);
      for (const q of d.q) whole.addPresence(q);
      if (i === 1800) first = Accumulator.fromState(JSON.parse(JSON.stringify(first.toState())));
      for (const p of d.p) first.add(p);
      for (const q of d.q) first.addPresence(q);
    });
    expect(first.snapshot()).toEqual(whole.snapshot());
  });
});

describe("Collector checkpoint", () => {
  it("after a crash, the checkpoint plus the journaled positions give the same database as never stopping", () => {
    const data = polls(T0, T0 + 3 * 3600);
    const end = T0 + 3 * 3600;
    const dump = (st: Store) => ({
      periods: st.db.prepare("SELECT tier, start, end, positions, unique_aircraft, polls_ok, writes FROM periods ORDER BY tier, start").all(),
      data: (st.db.prepare("SELECT tier, start FROM periods ORDER BY tier, start").all() as { tier: number; start: number }[]).map((p) =>
        st.readPeriod(p.tier, p.start),
      ),
    });

    const steady = new Store(join(dir, "a.sqlite"));
    const a = new Collector(steady, { timeZone: "UTC" });
    for (const d of data) a.replay(d.t, d.p, d.q);
    a.advance(end);

    // Timed checkpoint at 1:23:20; the block ending 1:30 closes (written with its own checkpoint);
    // crash at 1:31:40, before the next timed one. Only the database survives.
    const crashed = new Store(join(dir, "b.sqlite"));
    const b = new Collector(crashed, { timeZone: "UTC" });
    for (const d of data) {
      if (d.t > T0 + 5500) break;
      b.replay(d.t, d.p, d.q);
      if (d.t === T0 + 5000) crashed.saveCheckpoint(b.checkpoint()!);
    }
    const cp = crashed.loadCheckpoint()!;
    expect(cp.time).toBe(T0 + 5399); // the checkpoint saved with the block that closed at 1:30
    const c = new Collector(crashed, { timeZone: "UTC" });
    c.restore(cp);
    for (const d of data) if (d.t > cp.time) c.replay(d.t, d.p, d.q);
    c.advance(end);

    expect(dump(crashed)).toEqual(dump(steady));
    steady.close();
    crashed.close();
  });

  it("with the hour and day saved only hourly, a crash mid-hour still gives the same database as never stopping", () => {
    const data = polls(T0, T0 + 3 * 3600, 7);
    const end = T0 + 3 * 3600;
    const dump = (st: Store) => ({
      periods: st.db.prepare("SELECT tier, start, end, positions, unique_aircraft, polls_ok, writes FROM periods ORDER BY tier, start").all(),
      data: (st.db.prepare("SELECT tier, start FROM periods ORDER BY tier, start").all() as { tier: number; start: number }[]).map((p) =>
        st.readPeriod(p.tier, p.start),
      ),
    });
    const steady = new Store(join(dir, "a.sqlite"));
    const a = new Collector(steady, { timeZone: "UTC", hourlyCheckpoint: true });
    for (const d of data) a.replay(d.t, d.p, d.q);
    a.advance(end);

    // Crash at 2:35, with no saves but the ones made as periods closed.
    const crashed = new Store(join(dir, "b.sqlite"));
    const b = new Collector(crashed, { timeZone: "UTC", hourlyCheckpoint: true });
    for (const d of data) {
      if (d.t > T0 + 2 * 3600 + 2100) break;
      b.replay(d.t, d.p, d.q);
    }
    const cp = crashed.loadCheckpoint()!;
    // The block was saved when 2:30 closed; the hour and day when 2:00 closed.
    expect(cp.open.block!.time).toBe(T0 + 9000 - 1);
    expect(cp.open.hour!.time).toBe(T0 + 7200 - 1);
    expect(cp.open.day!.time).toBe(T0 + 7200 - 1);
    const c = new Collector(crashed, { timeZone: "UTC", hourlyCheckpoint: true });
    c.restore(cp);
    const from = c.replayFrom()!;
    expect(from).toBe(T0 + 7200 - 1);
    for (const d of data) if (d.t > from) c.replay(d.t, d.p, d.q);
    c.advance(end);
    expect(dump(crashed)).toEqual(dump(steady));
    steady.close();
    crashed.close();
  });

  it("saves only the small block part when a block closes, and the hour and day when an hour closes", () => {
    const st = new Store(":memory:");
    const c = new Collector(st, { timeZone: "UTC", hourlyCheckpoint: true });
    const times = () => Object.fromEntries((st.db.prepare("SELECT tier, time FROM checkpoint_parts").all() as { tier: number; time: number }[]).map((r) => [r.tier, r.time]));
    for (const d of polls(T0, T0 + 1300)) c.replay(d.t, d.p, d.q);
    expect(times()).toEqual({ 0: T0 + 1199 });
    for (const d of polls(T0 + 1300, T0 + 3700)) c.replay(d.t, d.p, d.q);
    expect(times()).toEqual({ 0: T0 + 3599, 1: T0 + 3599, 2: T0 + 3599 });
    st.close();
  });

  it("reads a checkpoint saved by an older version, then saves the new kind", () => {
    const st = new Store(":memory:");
    const a = new Collector(st, { timeZone: "UTC" });
    for (const d of polls(T0, T0 + 300)) a.replay(d.t, d.p, d.q);
    const now = a.checkpoint()!;
    const v1 = { version: 1, time: now.time, timeZone: "UTC", uptime: now.uptime, open: Object.fromEntries(Object.entries(now.open).map(([k, p]) => [k, p!.state])) };
    st.db.prepare("INSERT INTO checkpoint (id, time, data) VALUES (1, ?, ?)").run(v1.time, gzipSync(JSON.stringify(v1)));
    const back = st.loadCheckpoint()!;
    expect(back).toEqual(now);
    st.saveCheckpoint(back);
    expect(st.db.prepare("SELECT count(*) AS n FROM checkpoint").get()).toEqual({ n: 0 });
    expect(st.loadCheckpoint()).toEqual(now);
    st.close();
  });

  it("refuses a checkpoint it doesn't understand, rather than guessing", () => {
    const st = new Store(":memory:");
    expect(st.loadCheckpoint()).toBeNull();
    st.db.prepare("INSERT INTO checkpoint (id, time, data) VALUES (1, 0, ?)").run(Buffer.from("not gzip"));
    expect(() => st.loadCheckpoint()).toThrow();
    st.db.prepare("INSERT INTO checkpoint_parts (tier, time, data) VALUES (0, 0, ?)").run(gzipSync(JSON.stringify({ version: 9 })));
    expect(() => st.loadCheckpoint()).toThrow();
    st.close();
  });

  it("skips positions on the first polls that the last run already counted", () => {
    const r = new Recorder();
    const seen: Position[] = [];
    const c = new Collector(r, { timeZone: "UTC", onPositions: (_t, p) => seen.push(...p) });
    c.restore({ version: 2, time: T0, timeZone: "UTC", open: {}, uptime: { pollsOk: 0, pollsFailed: 0 } });
    c.aircraftPoll(T0 + 5, feed(T0 + 5, [ac("aaaaaa", { seen_pos: 12 }), ac("bbbbbb", { seen_pos: 1 })]));
    expect(seen.map((p) => p.addr)).toEqual([0xbbbbbb]);
  });

  it("compares on this machine's clock when the receiver's runs behind", () => {
    const r = new Recorder();
    const seen: Position[] = [];
    const c = new Collector(r, { timeZone: "UTC", onPositions: (_t, p) => seen.push(...p) });
    c.restore({ version: 2, time: T0, timeZone: "UTC", open: {}, uptime: { pollsOk: 0, pollsFailed: 0 } });
    // The receiver's clock is 20 s behind: a position 3 s old was received after the checkpoint, one
    // 12 s old before it. Compared on the receiver's clock, both would look older than the checkpoint.
    c.aircraftPoll(T0 + 5, feed(T0 + 5 - 20, [ac("aaaaaa", { seen_pos: 12 }), ac("bbbbbb", { seen_pos: 3 })]));
    expect(seen.map((p) => p.addr)).toEqual([0xbbbbbb]);
  });

  it("stops skipping a minute after the first poll, even when the checkpoint is from the future", () => {
    const r = new Recorder();
    const seen: Position[] = [];
    const c = new Collector(r, { timeZone: "UTC", onPositions: (_t, p) => seen.push(...p) });
    // Saved while this machine's clock was an hour fast, then the clock was put right.
    c.restore({ version: 2, time: T0 + 3600, timeZone: "UTC", open: {}, uptime: { pollsOk: 0, pollsFailed: 0 } });
    for (let t = T0; t <= T0 + 70; t++) c.aircraftPoll(t, feed(t, [ac("aaaaaa", { seen_pos: 0 })]));
    // Held back for the first minute only, not the hour.
    expect(seen.length).toBeGreaterThan(0);
    expect(Math.min(...seen.map((p) => p.time))).toBeLessThanOrEqual(T0 + 62);
  });

  describe("a TIME_ZONE change while stopped", () => {
    const run = () => {
      const a = new Collector(new Recorder(), { timeZone: "UTC" });
      for (let t = T0; t < T0 + 1200; t++) a.aircraftPoll(t, feed(t, [ac(`a${(t % 50).toString(16).padStart(5, "0")}`, { seen_pos: 0 })]));
      return JSON.parse(JSON.stringify(a.checkpoint()));
    };

    it("saves the old zone's hour and day as they stood, and starts the new zone's now", () => {
      const r = new Recorder();
      const b = new Collector(r, { timeZone: "Asia/Kolkata" });
      b.restore(run());
      expect(b.closeOtherZone(T0 + 1300)).toBe("UTC");
      const byTier = Object.fromEntries(r.periods.map((p) => [p.tier, p.snapshot]));
      expect(byTier.hour).toMatchObject({ start: T0, end: T0 + 3600, positions: 1200 });
      expect(byTier.day).toMatchObject({ start: Date.parse("2026-06-01T00:00:00Z") / 1000, positions: 1200 });
      // The new zone's periods are open already (empty), so the checkpoint holds no old part.
      const cp = b.checkpoint()!;
      expect(cp.timeZone).toBe("Asia/Kolkata");
      expect(Object.values(cp.open).map((p) => p!.state.positions)).toEqual([0, 0, 0]);

      b.aircraftPoll(T0 + 1300, feed(T0 + 1300, [ac("bbbbbb", { seen_pos: 0 })]));
      const open = b.checkpoint()!.open;
      // Kolkata is UTC+5:30: its hour starts at :30 UTC, its day at 18:30 UTC the evening before.
      expect(open.hour!.state.start).toBe(Date.parse("2026-06-01T09:30:00Z") / 1000);
      expect(open.day!.state.start).toBe(Date.parse("2026-05-31T18:30:00Z") / 1000);
      expect(open.day!.state.positions).toBe(1);
    });

    // With a store: the parts saved replace every old one, whatever happens next.
    const withStore = (zone: string) => {
      const store = new Store(join(dir, "zone.sqlite"));
      const c = new Collector({ periodClosed() {}, periodsClosed: (cl, cp) => store.periodsClosed(cl, cp), statsMinute() {}, marker() {} }, { timeZone: zone, hourlyCheckpoint: true });
      return { store, c };
    };
    const pollRange = (c: Collector, a: number, b: number) => {
      for (let t = a; t < b; t++) c.aircraftPoll(t, feed(t, [ac(`a${(t % 50).toString(16).padStart(5, "0")}`, { seen_pos: 0 })]));
    };
    const rowsOf = (store: Store) =>
      store.db.prepare("SELECT tier, start, positions FROM periods WHERE tier > 0 ORDER BY tier, start").all() as { tier: number; start: number; positions: number }[];

    it("writes the old hour and day once when stopped again before a poll", () => {
      const { store, c: a } = withStore("UTC");
      pollRange(a, T0, T0 + 1200);
      store.saveCheckpoint(a.checkpoint()!);
      for (let run = 0; run < 2; run++) {
        // Restart in the new zone, then stop before any poll (as Feed.close does).
        const b = new Collector({ periodClosed() {}, periodsClosed: (cl, cp) => store.periodsClosed(cl, cp), statsMinute() {}, marker() {} }, { timeZone: "Asia/Kolkata", hourlyCheckpoint: true });
        b.restore(store.loadCheckpoint()!);
        b.closeOtherZone(T0 + 1300 + run * 100);
        store.saveCheckpoint(b.checkpoint()!);
      }
      expect(rowsOf(store).map((r) => r.positions)).toEqual([1200, 1200]);
      store.close();
    });

    it("writes the old hour once after a crash in the new zone's first hour", () => {
      // UTC until 10:31:40, so the restart is inside a Kolkata hour (10:30 to 11:30 UTC).
      const { store, c: a } = withStore("UTC");
      pollRange(a, T0, T0 + 1900);
      store.saveCheckpoint(a.checkpoint()!);
      const make = () => new Collector({ periodClosed() {}, periodsClosed: (cl, cp) => store.periodsClosed(cl, cp), statsMinute() {}, marker() {} }, { timeZone: "Asia/Kolkata", hourlyCheckpoint: true });
      const b = make();
      b.restore(store.loadCheckpoint()!);
      b.closeOtherZone(T0 + 1950);
      // The 10:30 block closes at 10:40 (only the block part is saved, the hour runs on), then a crash.
      pollRange(b, T0 + 1950, T0 + 2500);
      const c = make();
      c.restore(store.loadCheckpoint()!);
      expect(c.closeOtherZone(T0 + 2600)).toBeUndefined();
      const open = c.checkpoint()!.open;
      // The new zone's hour and day carry on, not the old UTC ones.
      expect(open.hour!.state.start).toBe(Date.parse("2026-06-01T10:30:00Z") / 1000);
      expect(open.day!.state.start).toBe(Date.parse("2026-05-31T18:30:00Z") / 1000);
      pollRange(c, T0 + 7200, T0 + 7201); // past the old UTC hour's end
      const old = rowsOf(store).filter((r) => r.start === T0 || r.start === Date.parse("2026-06-01T00:00:00Z") / 1000);
      expect(old.map((r) => r.positions)).toEqual([1900, 1900]);
      store.close();
    });

    it("changes nothing when the zone is the same", () => {
      const r = new Recorder();
      const b = new Collector(r, { timeZone: "UTC" });
      b.restore(run());
      expect(b.closeOtherZone(T0 + 1300)).toBeUndefined();
      expect(r.periods).toEqual([]);
      expect(b.checkpoint()!.open.day!.state.positions).toBe(1200);
    });

    it("takes a checkpoint without a zone (older versions) as unchanged", () => {
      const r = new Recorder();
      const b = new Collector(r, { timeZone: "Asia/Kolkata" });
      b.restore({ ...run(), timeZone: "" });
      expect(b.closeOtherZone(T0 + 1300)).toBeUndefined();
      expect(r.periods).toEqual([]);
    });
  });

  it("notices a gain change made while it was stopped", () => {
    const r = new Recorder();
    const a = new Collector(r, { timeZone: "UTC" });
    a.aircraftPoll(T0, feed(T0, []));
    a.statsPoll(T0, { gainDb: 49.6 } as never);
    const cp = a.checkpoint()!;
    const b = new Collector(r, { timeZone: "UTC" });
    b.restore(JSON.parse(JSON.stringify(cp)));
    b.statsPoll(T0 + 600, { gainDb: 40.2 } as never);
    expect(r.markers).toEqual([{ kind: "gain", time: T0 + 600, fromDb: 49.6, toDb: 40.2 }]);
  });

});

describe("Saving that fails for a while (disk full, database busy)", () => {
  it("keeps what closed, and saves it once it can: the same database as never failing", () => {
    const data = polls(T0, T0 + 3 * 3600, 11);
    const end = T0 + 3 * 3600;
    // Receiver stats every minute, with the gain stepping every 10 minutes: markers too.
    const stats = (t: number) => ({ now: t, gainDb: 40 + (Math.floor((t - T0) / 600) % 3), noiseDbfs: -30 });
    const run = (c: Collector, recoverAt?: () => void) => {
      for (const d of data) {
        c.replay(d.t, d.p, d.q);
        if ((d.t - T0) % 60 === 0) c.statsPoll(d.t, stats(d.t));
        if (d.t === T0 + 4000) recoverAt?.();
      }
      c.advance(end);
    };
    const dump = (st: Store) => ({
      periods: st.db.prepare("SELECT tier, start, end, positions, unique_aircraft, polls_ok, writes FROM periods ORDER BY tier, start").all(),
      data: (st.db.prepare("SELECT tier, start FROM periods ORDER BY tier, start").all() as { tier: number; start: number }[]).map((p) =>
        st.readPeriod(p.tier, p.start),
      ),
      stats: st.db.prepare("SELECT * FROM stats ORDER BY time").all(),
      markers: st.db.prepare("SELECT time, kind, label FROM markers ORDER BY time, kind").all(),
    });

    const steady = new Store(join(dir, "a.sqlite"));
    run(new Collector(steady, { timeZone: "UTC", hourlyCheckpoint: true }));
    steady.writeStats();

    // From the start until 1:06:40 nothing can be written: three blocks, the first hour and many markers wait.
    const failing = new Store(join(dir, "b.sqlite"));
    failing.db.exec(`CREATE TRIGGER no_periods BEFORE INSERT ON period_data BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;
                     CREATE TRIGGER no_markers BEFORE INSERT ON markers BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;`);
    const errors: string[] = [];
    run(new Collector(failing, { timeZone: "UTC", hourlyCheckpoint: true, onSaveError: (e) => errors.push((e as Error).message) }), () =>
      failing.db.exec("DROP TRIGGER no_periods; DROP TRIGGER no_markers"),
    );
    failing.writeStats();

    expect(errors.length).toBeGreaterThan(5);
    expect(new Set(errors)).toEqual(new Set(["database or disk is full"]));
    expect(dump(failing)).toEqual(dump(steady));
    // The gain steps were saved too (changes within 30 minutes are one marker).
    expect(dump(failing).markers).toContainEqual(expect.objectContaining({ kind: "gain" }));
    steady.close();
    failing.close();
  });

  it("while it can't save for days, keeps the newest periods within a limit, hours and days before blocks", () => {
    let fail = true;
    const saved: { tier: Tier; start: number }[] = [];
    const sink: CollectorSink = {
      periodClosed(tier, snapshot) {
        if (fail) throw new Error("disk full");
        saved.push({ tier, start: snapshot.start });
      },
      statsMinute() {},
      marker() {},
    };
    const c = new Collector(sink, { timeZone: "UTC" });
    c.replay(T0, [], []);
    for (let t = T0; t <= T0 + 4 * 86400; t += 600) c.advance(t);
    expect(c.unsaved).toBe(true);
    fail = false;
    expect(c.retrySave()).toBe(true);
    const of = (tier: Tier) => saved.filter((s) => s.tier === tier);
    expect(of("block")).toHaveLength(72);
    expect(of("hour")).toHaveLength(48);
    expect(of("day")).toHaveLength(3);
    // The newest are kept.
    expect(of("block").at(-1)!.start).toBe(T0 + 4 * 86400 - 600);
  });
});

describe("Pause", () => {
  it("writes the open periods as they stand; a restart while paused doesn't count them twice", () => {
    const pauseAt = T0 + 300; // mid-block, mid-hour
    const resumeAt = T0 + 900;
    const end = T0 + 3600 + 1;
    const before = polls(T0, pauseAt, 5);
    const after = polls(resumeAt, T0 + 3600, 6);
    const positions = (st: Store) =>
      st.db.prepare("SELECT tier, start, positions FROM periods ORDER BY tier, start").all() as { tier: number; start: number; positions: number }[];

    // Never paused, the same positions: what the paused one must add up to.
    const steady = new Store(join(dir, "a.sqlite"));
    const a = new Collector(steady, { timeZone: "UTC", hourlyCheckpoint: true });
    for (const d of [...before, ...after]) a.replay(d.t, d.p, d.q);
    a.advance(end);

    const paused = new Store(join(dir, "b.sqlite"));
    const b = new Collector(paused, { timeZone: "UTC", hourlyCheckpoint: true });
    for (const d of before) b.replay(d.t, d.p, d.q);
    b.advance(pauseAt);
    b.flush(pauseAt);
    // Written now, not when recording resumes.
    const counted = before.reduce((n, d) => n + d.p.length, 0);
    expect(positions(paused).map((p) => p.positions)).toEqual([counted, counted, counted]);
    // Restarted while paused: the checkpoint has the same periods, empty.
    const cp = paused.loadCheckpoint()!;
    expect(cp.open.block!.state).toEqual(new Accumulator(T0, T0 + 600).toState());
    const c = new Collector(paused, { timeZone: "UTC", hourlyCheckpoint: true });
    c.restore(cp);
    for (const d of after) c.replay(d.t, d.p, d.q);
    c.advance(end);

    // The blocks and hour add up to the same; the day, still open in the never-paused one, has what it had at the pause.
    const blocksAndHour = (st: Store) => positions(st).filter((r) => r.tier < 2 && r.positions > 0);
    expect(blocksAndHour(paused)).toEqual(blocksAndHour(steady));
    expect(positions(paused).filter((r) => r.tier === 2).map((r) => r.positions)).toEqual([counted]);
    steady.close();
    paused.close();
  });
});
