// Low-altitude steps: each 5° × 10 km cell's airborne positions below 10,000 ft by 1,000 ft,
// kept in their own record (period_low) so only the 3D view reads them.

import Database from "better-sqlite3";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Accumulator, type LowRow } from "../src/collector/accumulator.ts";
import { History } from "../src/server/history.ts";
import { Store } from "../src/store/db.ts";
import { decodeLow, encodeLow, mergeLow } from "../src/store/period-codec.ts";

let store: Store | undefined;
afterEach(() => {
  store?.close();
  store = undefined;
});

const pos = (time: number, bearing: number, distKm: number, altFt: number | null, addr = 1) => ({ addr, time, bearing, distKm, altFt, rssi: -20 });

/** One period with positions at the given altitudes, all in one cell (east, 50–60 km), plus one north. */
function period(start: number, end: number, alts: (number | null)[]) {
  const acc = new Accumulator(start, end);
  alts.forEach((a, i) => acc.add(pos(start + i, 92, 55, a, i)));
  acc.add(pos(start, 2, 15, 4500));
  return acc;
}

describe("low-altitude steps", () => {
  it("count airborne positions below 10,000 ft by 1,000 ft, per 5° cell", () => {
    const acc = period(6000, 6600, [0, null, -200, 400, 999, 1000, 5500, 9999, 10000, 35000]);
    const low = acc.snapshot().low!;
    // Ground (0), unknown and 10,000 ft and up aren't counted; below 0 is the first step, as in the altitude chart.
    expect(low).toEqual([
      { slice: 0, ring: 1, steps: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0] },
      { slice: 18, ring: 5, steps: [3, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
    ]);
    // They're part of the below-10k band, which also counts ground positions.
    const cell = acc.snapshot().cells.find((c) => c.slice === 18)!;
    expect(low[1]!.steps.reduce((a, b) => a + b, 0)).toBe(cell.bandPositions[0] - 1);
  });

  it("carry on across a restart, and an older checkpoint without them still loads", () => {
    const acc = period(6000, 6600, [500, 2500]);
    const back = Accumulator.fromState(JSON.parse(JSON.stringify(acc.toState())));
    back.add(pos(6100, 92, 55, 2600));
    expect(back.snapshot().low!.find((r) => r.slice === 18)!.steps.slice(0, 3)).toEqual([1, 0, 2]);
    // A period under way when steps started being counted: its steps would cover only part of it, so none.
    const { low: _gone, lowComplete: _too, ...old } = acc.toState();
    const upgraded = Accumulator.fromState(old);
    upgraded.add(pos(6100, 92, 55, 2600));
    expect(upgraded.snapshot().low).toBeUndefined();
    // ...and that stays so through another restart before it closes.
    expect(Accumulator.fromState(JSON.parse(JSON.stringify(upgraded.toState()))).snapshot().low).toBeUndefined();
  });

  it("come back exactly from their record, and add up when merged", () => {
    const rows: LowRow[] = [
      { slice: 71, ring: 300, steps: [1, 2, 3, 4, 5, 6, 7, 8, 9, 4_000_000_000] },
      { slice: 0, ring: 0, steps: [9, 0, 0, 0, 0, 0, 0, 0, 0, 1] },
    ];
    expect(decodeLow(encodeLow(rows))).toEqual([rows[1], rows[0]]);
    expect(decodeLow(encodeLow([]))).toEqual([]);
    expect(mergeLow(rows, [{ slice: 0, ring: 0, steps: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1] }])[0]!.steps).toEqual([10, 1, 1, 1, 1, 1, 1, 1, 1, 2]);
    expect(() => encodeLow([{ slice: 0, ring: 0, steps: [1, 2] }])).toThrow(/2 low-altitude steps/);
  });

  it("are stored apart from the period's record, merged when written twice, and pruned with it", () => {
    store = new Store(":memory:");
    store.periodClosed("block", period(6000, 6600, [500, 1500]).snapshot());
    store.periodClosed("block", period(6000, 6600, [600]).snapshot());
    expect(store.readLow("block", 6000).find((r) => r.slice === 18)!.steps.slice(0, 2)).toEqual([2, 1]);
    // Nothing below 10,000 ft: no record at all.
    store.periodClosed("block", (() => {
      const a = new Accumulator(6600, 7200);
      a.add(pos(6600, 92, 300, 36000));
      return a.snapshot();
    })());
    expect(store.db.prepare("SELECT count(*) AS n FROM period_low").get()).toEqual({ n: 1 });
    expect(store.readLow("block", 6600)).toEqual([]);
    expect(store.db.prepare("SELECT has_low FROM periods WHERE start = 6600").get()).toEqual({ has_low: 1 });
    store.prune(6000 + 2 * 86400, { block: 1, hour: 365, day: 0 });
    expect(store.db.prepare("SELECT count(*) AS n FROM period_low").get()).toEqual({ n: 0 });
  });

  it("add up over a window from the same days, hours and blocks as its coverage", () => {
    store = new Store(":memory:");
    const T = 1_796_000_400 - (1_796_000_400 % 3600);
    // An hour, and its six blocks, then two more blocks: a window of the hour and the next two blocks
    // uses the hour and two blocks, as window() does.
    const hour = new Accumulator(T, T + 3600);
    for (let b = 0; b < 6; b++) {
      const block = period(T + b * 600, T + b * 600 + 600, [1500]);
      store.periodClosed("block", block.snapshot());
      hour.add(pos(T + b * 600, 92, 55, 1500, b));
    }
    store.periodClosed("hour", hour.snapshot());
    for (let b = 6; b < 8; b++) store.periodClosed("block", period(T + b * 600, T + b * 600 + 600, [7500]).snapshot());
    const h = new History(store.db, { now: () => T + 86400 });
    const low = h.low(T, T + 4800);
    expect(low).toMatchObject({ seconds: 4800, secondsWithSteps: 4800, stepFt: 1000 });
    expect(low.cells.find((c) => c.slice === 18)!.steps).toEqual([0, 6, 0, 0, 0, 0, 0, 2, 0, 0]);
    // The same cells as the coverage window, positions below 10,000 ft.
    const below = h.window(T, T + 4800).cells.find((c) => c.slice === 18)!.bandPositions[0];
    expect(below).toBe(8);
  });

  it("say how much of a window had them, leaving out periods without (before the upgrade, or under way at it)", () => {
    store = new Store(":memory:");
    // Block 1 from before steps (none counted), block 2 under way at the upgrade (partial), block 3 after.
    const before = period(6000, 6600, [1500]).snapshot();
    store.periodClosed("block", { ...before, low: undefined });
    const { low: _l, lowComplete: _c, ...old } = period(6600, 7200, [1500]).toState();
    const partial = Accumulator.fromState(old);
    partial.add(pos(6700, 92, 55, 1500));
    store.periodClosed("block", partial.snapshot());
    store.periodClosed("block", period(7200, 7800, [1500, 2500]).snapshot());
    expect(store.db.prepare("SELECT start, has_low FROM periods ORDER BY start").all()).toEqual([
      { start: 6000, has_low: 0 },
      { start: 6600, has_low: 0 },
      { start: 7200, has_low: 1 },
    ]);
    expect(store.db.prepare("SELECT start FROM period_low").all()).toEqual([{ start: 7200 }]);
    const low = new History(store.db, { now: () => 90000 }).low(6000, 7800);
    expect(low).toMatchObject({ seconds: 1800, secondsWithSteps: 600 });
    expect(low.cells.find((c) => c.slice === 18)!.steps.slice(0, 3)).toEqual([0, 1, 1]);
    // A damaged record: that period counts as without, the window still answers.
    store.db.prepare("UPDATE period_low SET data = x'00'").run();
    expect(new History(store.db, { now: () => 90000 }).low(6000, 7800)).toMatchObject({ seconds: 1800, secondsWithSteps: 0, cells: [] });
  });

  it("start with version 6: an older database gets the table, keeps a copy, and its periods have none", () => {
    const dir = mkdtempSync(join(tmpdir(), "coverage-lab-"));
    const path = join(dir, "coverage-lab.sqlite");
    store = new Store(path);
    store.periodClosed("block", period(6000, 6600, [500]).snapshot());
    store.close();
    store = undefined;
    const old = new Database(path);
    old.exec("DROP TABLE period_low; ALTER TABLE periods DROP COLUMN has_low");
    old.pragma("user_version = 5");
    old.close();

    store = new Store(path);
    expect(store.db.pragma("user_version", { simple: true })).toBe(6);
    expect(readdirSync(dir).filter((f) => f.includes("backup"))).toEqual(["coverage-lab.sqlite.backup-v5"]);
    expect(store.readLow("block", 6000)).toEqual([]);
    expect(store.db.prepare("SELECT has_low FROM periods WHERE start = 6000").get()).toEqual({ has_low: 0 });
    expect(store.readPeriod("block", 6000)!.cells.length).toBe(2);
    store.periodClosed("block", period(6600, 7200, [500]).snapshot());
    expect(store.readLow("block", 6600)).toHaveLength(2);
    store.close();
    store = undefined;
    rmSync(dir, { recursive: true });
  });
});
