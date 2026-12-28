import { afterEach, describe, expect, it } from "vitest";
import { Accumulator } from "../src/collector/accumulator.ts";
import type { Position } from "../src/collector/positions.ts";
import { estimateStation } from "../src/stations/estimate.ts";
import { Store } from "../src/store/db.ts";

let store: Store;
afterEach(() => store?.close());

const D = 1_800_000_000 - (1_800_000_000 % 86400); // a UTC midnight
const pos = (i: number): Position => ({ addr: i, time: 0, distKm: 20 + (i % 30) * 10, bearing: (i * 37) % 360, altFt: 30000, rssi: -20 });

function period(start: number, end: number, n: number) {
  const acc = new Accumulator(start, end);
  for (let i = 0; i < n; i++) acc.add({ ...pos(i), time: start + 1 });
  return acc.snapshot();
}

/** Some days of data: every block, hour and day, a few cells each. */
function fill(days: number) {
  store = new Store(":memory:");
  for (let d = 0; d < days; d++) {
    const day = D + d * 86400;
    for (let b = 0; b < 144; b++) store.periodClosed("block", period(day + b * 600, day + b * 600 + 600, 5), { pollsOk: 600, pollsFailed: 0 });
    for (let h = 0; h < 24; h++) store.periodClosed("hour", period(day + h * 3600, day + h * 3600 + 3600, 10));
    store.periodClosed("day", period(day, day + 86400, 20));
  }
  return D + days * 86400;
}

describe("estimateStation", () => {
  it("scales with the limits, and gives growth per year for data kept forever", () => {
    const now = fill(4);
    const a = estimateStation(store.db, { block: 30, hour: 365, day: 0 }, 0, now);
    const b = estimateStation(store.db, { block: 60, hour: 365, day: 0 }, 0, now);
    const c = estimateStation(store.db, { block: 30, hour: 365, day: 365 }, 0, now);
    expect(a.daysOfData).toBeCloseTo(4, 5);
    expect(a.rough).toBe(false);
    // Twice the 10-minute limit adds another 30 days of blocks.
    const blocks30 = b.fullBytes - a.fullBytes;
    expect(blocks30).toBeGreaterThan(0);
    expect(a.fullBytes).toBeGreaterThan(blocks30);
    // Days kept forever: growth per year; given a limit, none.
    expect(a.perYearBytes).toBeGreaterThan(0);
    expect(c.perYearBytes).toBe(0);
    expect(c.fullBytes).toBeGreaterThan(a.fullBytes);
  });

  it("is rough with only a little data, and counts overhead", () => {
    const now = fill(1);
    const a = estimateStation(store.db, { block: 30, hour: 365, day: 0 }, 0, now);
    const b = estimateStation(store.db, { block: 30, hour: 365, day: 0 }, 5_000_000, now);
    expect(a.rough).toBe(true);
    expect(b.fullBytes - a.fullBytes).toBe(5_000_000);
  });

  it("says nothing much about an empty station", () => {
    store = new Store(":memory:");
    const e = estimateStation(store.db, { block: 30, hour: 365, day: 0 }, 0, D);
    expect(e.daysOfData).toBe(0);
    expect(e.rough).toBe(true);
  });
});
