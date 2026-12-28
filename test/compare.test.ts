import { describe, expect, it } from "vitest";
import { STATION_MEASURES, judge, judgePair, placePair, placeWindows, placementNotes, receiver, totals, type Measure, type Totals } from "../web/src/compare.ts";
import type { CellRow, ReachRow } from "../web/src/api.ts";

const H = 3600;
const D = 86400;
// 2026-06-01 10:07 UTC: not on a block.
const AT = Date.UTC(2026, 5, 1, 10, 7) / 1000;

describe("placeWindows", () => {
  it("puts After on the next block after the change plus the gap, Before a day earlier", () => {
    const w = placeWindows({ at: AT, len: H, gap: 300, before: "day" });
    expect(w.after.from).toBe(Date.UTC(2026, 5, 1, 10, 20) / 1000);
    expect(w.after.to - w.after.from).toBe(H);
    expect(w.before.from).toBe(w.after.from - D);
    // The reference is a day before Before.
    expect(w.reference.from).toBe(w.before.from - D);
  });

  it("just before: Before ends on the block the change is in", () => {
    const w = placeWindows({ at: AT, len: H, gap: 0, before: "just" });
    expect(w.before.to).toBe(Date.UTC(2026, 5, 1, 10, 0) / 1000);
    expect(w.after.from).toBe(Date.UTC(2026, 5, 1, 10, 10) / 1000);
    expect(w.reference.to).toBeLessThanOrEqual(w.before.from);
  });

  it("week before, and a chosen Before, rounded to blocks", () => {
    expect(placeWindows({ at: AT, len: H, gap: 0, before: "week" }).before.from).toBe(Date.UTC(2026, 4, 25, 10, 10) / 1000);
    const chosen = placeWindows({ at: AT, len: H, gap: 0, before: "chosen", beforeFrom: Date.UTC(2026, 4, 30, 17, 4) / 1000 });
    expect(chosen.before.from).toBe(Date.UTC(2026, 4, 30, 17, 0) / 1000);
    expect(chosen.reference.to).toBeLessThanOrEqual(chosen.before.from);
  });

  it("After can be moved by hand", () => {
    const w = placeWindows({ at: AT, len: H, gap: 0, before: "day", afterFrom: Date.UTC(2026, 5, 1, 16, 0) / 1000 });
    expect(w.after.from).toBe(Date.UTC(2026, 5, 1, 16, 0) / 1000);
    expect(w.before.from).toBe(w.after.from - D);
  });

  it("says when a placement is off", () => {
    const w = placeWindows({ at: AT, len: 2 * H, gap: 0, before: "chosen", beforeFrom: AT - H });
    const notes = placementNotes(w, AT, AT + 30 * 60);
    expect(notes).toContain("Before includes the change itself.");
    expect(notes).toContain("Before and After overlap.");
    expect(notes).toContain("After runs past now: it's still filling.");
  });
});

const cell = (slice: number, ring: number, positions: number, aircraftSeconds: number): CellRow => ({
  slice,
  ring,
  positions,
  uniqueAircraft: 1,
  minAltFt: null,
  rssiSum: -20 * positions,
  rssiCount: positions,
  bandPositions: [0, positions, 0],
  aircraftSeconds,
  messages: positions * 4,
});
const reach = (slice: number, p995Km: number, positions = 50): ReachRow => ({ slice, band: -1, positions, maxKm: p995Km + 10, p995Km });

describe("totals", () => {
  it("adds up a window and keeps the middle reach of slices with enough data", () => {
    const t = totals([cell(0, 5, 300, 400), cell(36, 2, 100, 100)], [reach(0, 100), reach(1, 200), reach(2, 300), reach(3, 999, 5)], -1, 600);
    expect(t.positions).toBe(400);
    expect(t.aircraftSeconds).toBe(500);
    expect(t.reachKm).toBe(200);
    expect(t.farthestKm).toBe(1009);
  });

  it("an area counts only its own cells, and its share is of the whole window", () => {
    const t = totals([cell(0, 5, 300, 400), cell(36, 2, 100, 100)], [], -1, 600, (slice) => slice === 36);
    expect(t.positions).toBe(100);
    expect(t.windowPositions).toBe(400);
  });
});

describe("judge", () => {
  const perMinute = STATION_MEASURES.find((m) => m.key === "perMinute")!;
  const rate = STATION_MEASURES.find((m) => m.key === "rate")!;
  const t = (positions: number, aircraftSeconds = 10_000): Totals => ({
    positions,
    allPositions: positions,
    aircraftSeconds,
    messages: 0,
    rssiSum: 0,
    rssiCount: 0,
    windowPositions: positions,
    reachKm: null,
    farthestKm: null,
    seconds: 3600,
  });

  it("calls a change better only when it's bigger than the reference's own difference", () => {
    // Before to reference: 30%. After is 25% up: within normal variation.
    expect(judge(perMinute, t(1300), t(1625), t(1000)).kind).toBe("same");
    // After is 60% up: better.
    expect(judge(perMinute, t(1300), t(2080), t(1000)).kind).toBe("better");
    expect(judge(perMinute, t(1300), t(500), t(1000)).kind).toBe("worse");
  });

  it("without a reference, uses the floor", () => {
    expect(judge(perMinute, t(1000), t(1050), null).kind).toBe("same");
    expect(judge(perMinute, t(1000), t(1200), null).kind).toBe("better");
  });

  it("says there's too little traffic rather than guessing", () => {
    expect(judge(perMinute, t(50), t(150), null).kind).toBe("thin");
    expect(judge(rate, t(500, 100), t(500, 10_000), null).kind).toBe("thin");
  });

  it("says higher or lower for measures with no better side", () => {
    const signal: Measure<number> = { key: "s", label: "s", value: (x) => x, better: null, relative: false, floor: 0.5, enough: () => true };
    expect(judge(signal, -20, -18, null)).toEqual({ kind: "higher", amount: 2 });
    expect(judge(signal, -20, -20.3, null).kind).toBe("same");
  });
});

describe("receiver", () => {
  it("averages the stats inside the window", () => {
    const p = (time: number, gainDb: number) => ({ time, gainDb, signalDbfs: -10, noiseDbfs: -30, strongSignals: 5, messagesValid: 100 });
    const r = receiver([p(0, 40), p(60, 42), p(120, 49)], { from: 0, to: 120 });
    expect(r.gainDb).toBe(41);
    expect(r.strongShare).toBeCloseTo(0.05);
  });
});

describe("two stations", () => {
  // A plain measure on a number, so the chunk values can be set directly.
  const m: Measure<number> = { key: "x", label: "x", value: (t) => t, better: "up", relative: true, floor: 0.03, enough: () => true };
  const chunks = (pairs: [number, number][]) => pairs.map(([a, b]) => ({ a, b }));

  it("calls a steady difference better, even a small one", () => {
    // B hears 6 to 8% more in every chunk.
    const c = chunks([[100, 107], [120, 128], [90, 96], [110, 118], [100, 106], [130, 140]]);
    expect(judgePair(m, 650, 695, c)).toMatchObject({ kind: "better" });
  });

  it("calls a difference that flips from chunk to chunk normal variation", () => {
    const c = chunks([[100, 125], [120, 100], [90, 110], [110, 95], [100, 120], [130, 120]]);
    expect(judgePair(m, 650, 670, c)).toMatchObject({ kind: "same" });
  });

  it("never calls a difference within the floor, and says when there's too little to judge", () => {
    const steady = chunks([[100, 102], [100, 102], [100, 102], [100, 102]]);
    expect(judgePair(m, 400, 408, steady)).toMatchObject({ kind: "same" });
    expect(judgePair({ ...m, enough: (t) => t > 500 }, 400, 600, steady)).toEqual({ kind: "thin" });
    // With fewer than three chunks, only the floor applies.
    expect(judgePair(m, 100, 110, chunks([[50, 70], [50, 40]]))).toMatchObject({ kind: "better" });
  });

  it("places the window on whole blocks, ending now or at a chosen time", () => {
    const now = Date.UTC(2026, 5, 1, 10, 7) / 1000;
    expect(placePair(H, null, now)).toEqual({ from: Date.UTC(2026, 5, 1, 9, 0) / 1000, to: Date.UTC(2026, 5, 1, 10, 0) / 1000 });
    expect(placePair(6 * H, Date.UTC(2026, 5, 1, 8, 4) / 1000, now).to).toBe(Date.UTC(2026, 5, 1, 8, 0) / 1000);
  });
});
