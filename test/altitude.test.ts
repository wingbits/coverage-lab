import { afterEach, describe, expect, it } from "vitest";
import { Accumulator } from "../src/collector/accumulator.ts";
import { ALT_BINS, altBinOf, dirOf } from "../src/collector/grid.ts";
import type { Position } from "../src/collector/positions.ts";
import { LOW_MIN_POSITIONS, altGrid, lowestLine } from "../src/server/altitude.ts";
import { History } from "../src/server/history.ts";
import { Store } from "../src/store/db.ts";

let store: Store;
afterEach(() => store?.close());

const pos = (over: Partial<Position>): Position => ({ addr: 1, time: 0, distKm: 55, bearing: 90, altFt: 35000, rssi: -20, ...over });

function period(start: number, end: number, list: Partial<Position>[]) {
  const acc = new Accumulator(start, end);
  for (const p of list) acc.add(pos(p));
  return acc.snapshot();
}

describe("grid: directions and altitude bins", () => {
  it("centres the 8 directions on the compass points", () => {
    expect(dirOf(0)).toBe(0);
    expect(dirOf(22.4)).toBe(0);
    expect(dirOf(22.5)).toBe(1);
    expect(dirOf(337.5)).toBe(0);
    expect(dirOf(337.4)).toBe(7);
    expect(dirOf(180)).toBe(4);
    expect(dirOf(359.9)).toBe(0);
  });

  it("skips unknown and on-the-ground altitudes, and caps high ones", () => {
    expect(altBinOf(null)).toBeNull();
    expect(altBinOf(0)).toBeNull();
    expect(altBinOf(-75)).toBe(0);
    expect(altBinOf(999)).toBe(0);
    expect(altBinOf(1000)).toBe(1);
    expect(altBinOf(60_000)).toBe(ALT_BINS - 1);
  });
});

describe("Accumulator altitude counts", () => {
  it("counts airborne positions by direction, ring and altitude", () => {
    const s = period(0, 3600, [
      { bearing: 90, distKm: 55, altFt: 3500 },
      { bearing: 91, distKm: 59, altFt: 3900 },
      { bearing: 270, distKm: 120, altFt: 12_000 },
      { bearing: 90, distKm: 55, altFt: 0 }, // on the ground
      { bearing: 90, distKm: 55, altFt: null },
    ]);
    expect(s.altHist).toEqual([
      { dir: 2, ring: 5, altBin: 3, positions: 2 },
      { dir: 6, ring: 12, altBin: 12, positions: 1 },
    ]);
  });
});

describe("lowestLine", () => {
  it("is the 1st percentile at each distance, interpolated in its bin", () => {
    // Ring 5: 100 positions, 1 at 2,000-3,000 ft and 99 at 10,000-11,000 ft: the 1st percentile is the top of the low one.
    const grid = [new Array(ALT_BINS).fill(0)];
    for (let r = 1; r <= 5; r++) grid.push(new Array(ALT_BINS).fill(0));
    grid[5]![2] = 1;
    grid[5]![10] = 99;
    const line = lowestLine(grid);
    expect(line).toEqual([{ distKm: 55, altFt: 3000, positions: 100 }]);
  });

  it("isn't swayed by one stray report when there are many positions", () => {
    const grid = [new Array(ALT_BINS).fill(0)];
    grid[0]![0] = 1; // one bogus low altitude
    grid[0]![20] = 999;
    expect(lowestLine(grid)[0]!.altFt).toBeGreaterThanOrEqual(20_000);
  });

  it("leaves out distances with too few positions", () => {
    const grid = [new Array(ALT_BINS).fill(0)];
    grid[0]![5] = LOW_MIN_POSITIONS - 1;
    expect(lowestLine(grid)).toEqual([]);
  });

  it("adds directions together for 'all'", () => {
    const { rings, grid } = altGrid(
      [
        { dir: 0, ring: 2, altBin: 4, positions: 3 },
        { dir: 5, ring: 2, altBin: 4, positions: 4 },
        { dir: 5, ring: 7, altBin: 9, positions: 1 },
      ],
      null,
    );
    expect(rings).toBe(8);
    expect(grid[2]![4]).toBe(7);
    expect(altGrid([{ dir: 0, ring: 2, altBin: 4, positions: 3 }], 5).rings).toBe(0);
  });
});

describe("History.altitude", () => {
  const T = 1_800_000_000 - (1_800_000_000 % 86400); // midnight UTC

  it("is stored for hours and days, not 10-minute blocks", () => {
    store = new Store(":memory:");
    store.periodClosed("block", period(T, T + 600, [{ altFt: 5000 }]));
    expect(store.readPeriod("block", T)!.alt).toEqual([]);
    store.periodClosed("hour", period(T, T + 3600, [{ altFt: 5000 }]));
    store.periodClosed("day", period(T, T + 86400, [{ altFt: 5000 }]));
    expect(store.readPeriod("hour", T)!.alt).toHaveLength(1);
    expect(store.readPeriod("day", T)!.alt).toHaveLength(1);
    expect(store.db.prepare("SELECT tier, has_alt FROM periods ORDER BY tier").all()).toEqual([
      { tier: 0, has_alt: 0 },
      { tier: 1, has_alt: 1 },
      { tier: 2, has_alt: 1 },
    ]);
  });

  it("adds up the hours mostly inside the window and says how much they cover", () => {
    store = new Store(":memory:");
    store.periodClosed("hour", period(T, T + 3600, [{ altFt: 5000 }, { altFt: 5200 }]));
    store.periodClosed("hour", period(T + 3600, T + 7200, [{ altFt: 5100 }]));
    store.periodClosed("hour", period(T + 7200, T + 10800, [{ altFt: 9000 }]));
    const h = new History(store.db, { now: () => T + 86400 });

    const r = h.altitude(T, T + 7200 + 1200); // the third hour is only a third inside
    expect(r.coveredSeconds).toBe(7200);
    expect(r.coveredFrom).toBe(T);
    expect(r.coveredTo).toBe(T + 7200);
    expect(r.inProgress).toBe(false);
    expect(r.cells).toEqual([{ dir: 2, ring: 5, altBin: 5, positions: 3 }]);

    // Too short to hold most of any hour.
    expect(h.altitude(T + 600, T + 1800).coveredSeconds).toBe(0);
  });

  it("gives a 1-hour window that doesn't line up with the clock its nearest hour", () => {
    store = new Store(":memory:");
    store.periodClosed("hour", period(T, T + 3600, [{ altFt: 5000 }]));
    store.periodClosed("hour", period(T + 3600, T + 7200, [{ altFt: 9000 }]));
    const h = new History(store.db, { now: () => T + 86400 });
    expect(h.altitude(T + 1200, T + 4800)).toMatchObject({ coveredFrom: T, coveredTo: T + 3600 });
    expect(h.altitude(T + 2400, T + 6000)).toMatchObject({ coveredFrom: T + 3600, coveredTo: T + 7200 });
    // Exactly halfway: the later hour, never both.
    expect(h.altitude(T + 1800, T + 5400)).toMatchObject({ coveredFrom: T + 3600, coveredTo: T + 7200, coveredSeconds: 3600 });
  });

  it("includes the hour in progress from the collector", () => {
    store = new Store(":memory:");
    store.periodClosed("hour", period(T, T + 3600, [{ altFt: 5000 }]));
    const open = { start: T + 3600, end: T + 7200, until: T + 6000, cells: [{ dir: 2, ring: 5, altBin: 5, positions: 4 }] };
    const h = new History(store.db, { now: () => T + 6000, openHour: () => open });
    const r = h.altitude(T + 3000, T + 6000);
    expect(r).toMatchObject({ coveredFrom: T + 3600, coveredTo: T + 6000, coveredSeconds: 2400, inProgress: true });
    expect(r.cells).toEqual([{ dir: 2, ring: 5, altBin: 5, positions: 4 }]);
    // A 2-hour window gets the stored hour and the open one added together.
    expect(h.altitude(T, T + 7200).cells).toEqual([{ dir: 2, ring: 5, altBin: 5, positions: 5 }]);
  });

  it("uses a day's row only when its hours are gone, so nothing counts twice", () => {
    store = new Store(":memory:");
    store.periodClosed("hour", period(T, T + 3600, [{ altFt: 5000 }]));
    store.periodClosed("day", period(T, T + 86400, [{ altFt: 5000 }]));
    store.periodClosed("day", period(T + 86400, T + 2 * 86400, [{ altFt: 7000 }, { altFt: 7000 }])); // hours pruned
    const r = new History(store.db, { now: () => T + 3 * 86400 }).altitude(T, T + 2 * 86400);
    expect(r.cells).toEqual([
      { dir: 2, ring: 5, altBin: 5, positions: 1 },
      { dir: 2, ring: 5, altBin: 7, positions: 2 },
    ]);
    expect(r.coveredSeconds).toBe(3600 + 86400);
  });

  it("reads a whole day from its daily row, counting as covered only the hours recorded in it", () => {
    store = new Store(":memory:");
    // A day with three hours recorded (the collector was off for the rest): the day row holds the same positions.
    for (let i = 0; i < 3; i++) store.periodClosed("hour", period(T + i * 3600, T + (i + 1) * 3600, [{ altFt: 5000 }]));
    store.periodClosed("day", period(T, T + 86400, [{ altFt: 5000 }, { altFt: 5000 }, { altFt: 5000 }]));
    const h = new History(store.db, { now: () => T + 2 * 86400 });
    const r = h.altitude(T, T + 86400);
    expect(r.cells).toEqual([{ dir: 2, ring: 5, altBin: 5, positions: 3 }]);
    expect(r.coveredSeconds).toBe(3 * 3600);
    // Its hours aren't read as well: drop them and the answer is the same.
    store.db.prepare("DELETE FROM period_data WHERE tier = 1").run();
    expect(h.altitude(T, T + 86400).cells).toEqual(r.cells);
  });

  it("adds a period written twice (a restart mid-hour)", () => {
    store = new Store(":memory:");
    store.periodClosed("hour", period(T, T + 3600, [{ altFt: 5000 }]));
    store.periodClosed("hour", period(T, T + 3600, [{ altFt: 5000 }]));
    expect(new History(store.db, { now: () => T + 7200 }).altitude(T, T + 3600).cells[0]!.positions).toBe(2);
  });
});
