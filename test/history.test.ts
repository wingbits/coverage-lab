import { afterEach, describe, expect, it } from "vitest";
import { Accumulator, type CellRow } from "../src/collector/accumulator.ts";
import type { Position } from "../src/collector/positions.ts";
import { History, quantilesKm, reachFromCells } from "../src/server/history.ts";
import { timeSpan } from "../src/server/http.ts";
import { Store } from "../src/store/db.ts";

let store: Store;
afterEach(() => store?.close());

const pos = (over: Partial<Position>): Position => ({ addr: 1, time: 0, distKm: 50, bearing: 90, altFt: 35000, rssi: -20, ...over });

function period(start: number, end: number, list: Partial<Position>[]) {
  const acc = new Accumulator(start, end);
  for (const p of list) acc.add(pos(p));
  return acc.snapshot();
}

const cell = (ring: number, positions: number, slice = 18): CellRow => ({
  slice,
  ring,
  positions,
  uniqueAircraft: 1,
  minAltFt: null,
  rssiSum: 0,
  rssiCount: 0,
  bandPositions: [0, 0, positions],
  aircraftSeconds: 0,
  messages: 0,
});

describe("reachFromCells", () => {
  it("finds the ring holding the 99.5th percentile and interpolates inside it", () => {
    // 995 positions in ring 10 (100-110 km), 5 in ring 30: the percentile is the last of ring 10.
    const r = reachFromCells([cell(10, 995), cell(30, 5)], new Map([[18 * 10 + 0, 305]]));
    const all = r.find((x) => x.band === -1)!;
    expect(all.positions).toBe(1000);
    expect(all.maxKm).toBe(305);
    expect(all.p995Km).toBeCloseTo(110, 5);
  });

  it("never reports more than the farthest position seen", () => {
    const r = reachFromCells([cell(5, 3)], new Map([[18 * 10 + 0, 52]]));
    expect(r.find((x) => x.band === -1)!.p995Km).toBeLessThanOrEqual(52);
  });
});

describe("History", () => {
  const T = 1_800_000_000 - (1_800_000_000 % 3600); // on an hour

  it("adds up a window across blocks, with exact farthest and at-least unique aircraft", () => {
    store = new Store(":memory:");
    store.periodClosed("block", period(T, T + 600, [{ addr: 1, distKm: 50 }, { addr: 2, distKm: 52 }]), { pollsOk: 600, pollsFailed: 0 });
    store.periodClosed("block", period(T + 600, T + 1200, [{ addr: 1, distKm: 55 }, { addr: 3, distKm: 180 }]), { pollsOk: 600, pollsFailed: 0 });
    const h = new History(store.db);

    const w = h.window(T, T + 1200);
    expect(w.positions).toBe(4);
    expect(w.uniqueAircraft).toBe(2);
    expect(w.uniqueExact).toBe(false);
    expect(w.blocksWithData).toBe(2);
    expect(w.blocksInWindow).toBe(2);
    expect(w.reachSource).toBe("cells");
    expect(w.cells.find((c) => c.ring === 5)).toMatchObject({ positions: 3, uniqueAircraft: 2 });
    expect(w.reach.find((r) => r.band === -1)!.maxKm).toBe(180);
  });

  it("uses a stored period's exact numbers when the window is exactly that period", () => {
    store = new Store(":memory:");
    store.periodClosed("block", period(T, T + 600, [{ addr: 1, distKm: 50.3 }]), { pollsOk: 600, pollsFailed: 0 });
    const w = new History(store.db).window(T, T + 600);
    expect(w.uniqueExact).toBe(true);
    expect(w.reachSource).toBe("stored");
    expect(w.reach.find((r) => r.band === -1)!.p995Km).toBeCloseTo(50.3, 5);
  });

  it("reads whole hours from the hour tier and the rest from blocks", () => {
    store = new Store(":memory:");
    // Hour T..T+3600 stored as an hour (and its blocks); one more block after it.
    store.periodClosed("block", period(T, T + 600, [{ distKm: 50 }]), { pollsOk: 600, pollsFailed: 0 });
    store.periodClosed("hour", period(T, T + 3600, [{ distKm: 50 }, { distKm: 60 }]));
    store.periodClosed("block", period(T + 3600, T + 4200, [{ distKm: 70 }]), { pollsOk: 600, pollsFailed: 0 });
    const w = new History(store.db).window(T, T + 4200);
    // Cells: the hour's two positions plus the later block's one, not the hour's block counted again.
    expect(w.cells.reduce((n, c) => n + c.positions, 0)).toBe(3);
  });

  it("counts positions and aircraft from hours and days once their blocks are gone", () => {
    store = new Store(":memory:");
    const D = T - (T % 86400); // a UTC midnight
    // A whole day stored as a day, and one hour of the next day as an hour; no blocks (pruned).
    store.periodClosed("day", period(D, D + 86400, [{ addr: 1 }, { addr: 2 }, { addr: 3 }]));
    store.periodClosed("hour", period(D + 86400, D + 90000, [{ addr: 1 }, { addr: 4 }]));
    const w = new History(store.db).window(D, D + 90000);
    expect(w.positions).toBe(5);
    expect(w.uniqueAircraft).toBe(3);
    expect(w.cells.reduce((n, c) => n + c.positions, 0)).toBe(5);
    expect(w.blocksWithData).toBe(150);
    expect(w.blocksInWindow).toBe(150);
  });

  it("reports range, block series, stats and markers", () => {
    store = new Store(":memory:");
    store.periodClosed("block", period(T, T + 600, [{}]), { pollsOk: 590, pollsFailed: 10 });
    store.statsMinute(T + 60, { now: T + 60, gainDb: 42.1, strongSignals: 10, messagesValid: 1000 });
    store.marker({ kind: "gain", time: T + 120, fromDb: 42.1, toDb: 49.6 });
    const h = new History(store.db, { now: () => T + 10_000, heldStats: () => store.pendingStats });
    expect(h.range()).toEqual({ first: T, last: T + 600 });
    // A block saved part-way through doesn't stretch the range past now.
    expect(new History(store.db, { now: () => T + 300 }).range()).toEqual({ first: T, last: T + 300 });
    const s = h.series(T, T + 600);
    expect(s.blocks).toEqual([{ start: T, end: T + 600, positions: 1, uniqueAircraft: 1, pollsOk: 590, pollsFailed: 10, maxKm: 50 }]);
    expect(s.stats).toEqual([
      {
        time: T + 60,
        gainDb: 42.1,
        signalDbfs: null,
        noiseDbfs: null,
        peakDbfs: null,
        strongSignals: 10,
        messagesValid: 1000,
        messageMinutes: 1,
        aircraft: null,
        typicalAircraft: null,
      },
    ]);
    expect(s.markers.map((m) => m.label)).toEqual(["gain 42.1 to 49.6"]);
    // The same once the held stats are written.
    store.writeStats();
    expect(h.series(T, T + 600).stats).toEqual(s.stats);
  });

  it("averages stats over buckets the same whether written yet or not", () => {
    store = new Store(":memory:");
    const h = new History(store.db, { now: () => T + 10 * 86400, heldStats: () => store.pendingStats });
    // A week: buckets of several minutes. Half the minutes written, half still held.
    for (let i = 0; i < 7 * 1440; i++) {
      store.statsMinute(T + i * 60, { now: T + i * 60, gainDb: 40 + (i % 7), noiseDbfs: i % 3 === 0 ? undefined : -30 - (i % 5), strongSignals: i % 4, messagesValid: 100 + i });
      if (i === 7 * 720) store.writeStats();
    }
    // Rows are written 15 at a time even without a block, so only the last few are still held here.
    expect(store.pendingStats.length).toBeGreaterThan(0);
    const before = h.series(T, T + 7 * 86400).stats;
    store.writeStats();
    const after = h.series(T, T + 7 * 86400).stats;
    // Buckets of 7 minutes over a week (at most 1,500 points), each on a whole bucket.
    expect(after.length).toBeGreaterThanOrEqual(1440);
    expect(after.length).toBeLessThanOrEqual(1441);
    expect(after.every((p) => p.time % 420 === 0)).toBe(true);
    expect(before).toHaveLength(after.length);
    before.forEach((b, i) => {
      const a = after[i]!;
      expect(b.time).toBe(a.time);
      expect(b.gainDb).toBeCloseTo(a.gainDb!, 9);
      expect(b.noiseDbfs).toBeCloseTo(a.noiseDbfs!, 9);
      expect(b.strongSignals).toBe(a.strongSignals);
      expect(b.messagesValid).toBe(a.messagesValid);
    });
  });

  it("gives the typical aircraft count at each time of day from the week before", () => {
    store = new Store(":memory:");
    const h = new History(store.db, { now: () => T + 10 * 86400, heldStats: () => store.pendingStats });
    // 8 days, a minute apart: 100 aircraft at T + 1 h every day, 50 otherwise; and 200 at that hour on the last day.
    for (let i = 0; i < 8 * 1440; i++) {
      const t = T + i * 60;
      const hourOfDay = Math.floor(((t - T) % 86400) / 3600);
      const n = hourOfDay === 1 ? (i >= 7 * 1440 ? 200 : 100) : 50;
      store.statsMinute(t, { now: t, aircraftWithPos: n, messagesValid: n * 300 });
    }
    store.writeStats();
    const day = h.series(T + 7 * 86400, T + 8 * 86400).stats;
    const at1h = day.find((p) => p.time === T + 7 * 86400 + 3600)!;
    expect(at1h.aircraft).toBe(200);
    expect(at1h.typicalAircraft).toBe(100);
    expect(at1h.messagesValid! / (at1h.messageMinutes * 60) / at1h.aircraft!).toBeCloseTo(5, 9);
    expect(day.find((p) => p.time === T + 7 * 86400 + 7200)!.typicalAircraft).toBe(50);
    // With only 2 days before, there's no typical yet.
    expect(h.series(T + 2 * 86400, T + 3 * 86400).stats.every((p) => p.typicalAircraft === null)).toBe(true);
  });

  it("gives the distance quartiles of each stored period, by time in view", () => {
    store = new Store(":memory:");
    // An aircraft in view for a minute in each of the first four rings; many positions from the nearest,
    // which don't count for more: it's time in view that does.
    const acc = new Accumulator(T, T + 600);
    for (const km of [5, 15, 25, 35]) acc.addPresence({ addr: km, distKm: km, bearing: 90, seconds: 60, messages: 300 });
    for (let i = 0; i < 50; i++) acc.add(pos({ distKm: 5 }));
    store.periodClosed("block", acc.snapshot());
    store.periodClosed("block", period(T + 600, T + 1200, []));
    const h = new History(store.db, { now: () => T + 10_000 });
    const d = h.distance(T, T + 1200);
    expect(d.tier).toBe("block");
    // Each ring's time is taken as spread evenly across it: a quarter is in by 10 km, half by 20.
    expect(d.points).toEqual([{ time: T, seconds: 600, positions: 50, p25: 10, p50: 20, p75: 30 }]);
  });

  it("works out distance quantiles from positions per ring", () => {
    expect(quantilesKm([0, 10], 10, [0.5])).toEqual([15]);
    expect(quantilesKm([4, 0, 4], 8, [0.25, 0.5, 0.75])).toEqual([5, 10, 25]);
    expect(quantilesKm([undefined, 2], 2, [0, 1])).toEqual([10, 20]);
  });
});

describe("timeSpan", () => {
  const u = (q: string) => new URL(`http://x/api/history/window?${q}`);
  it("accepts a valid span and rejects bad ones", () => {
    expect(timeSpan(u("from=100&to=700"))).toEqual({ from: 100, to: 700 });
    expect(timeSpan(u("from=700&to=100"))).toHaveProperty("error");
    expect(timeSpan(u("from=abc&to=100"))).toHaveProperty("error");
    expect(timeSpan(u("to=100"))).toHaveProperty("error");
    expect(timeSpan(u(`from=0&to=${500 * 86400}`))).toHaveProperty("error");
  });
});
