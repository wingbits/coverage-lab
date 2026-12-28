import { afterEach, describe, expect, it } from "vitest";
import { Accumulator } from "../src/collector/accumulator.ts";
import type { Position } from "../src/collector/positions.ts";
import { History } from "../src/server/history.ts";
import { pair, splitEvenly } from "../src/server/pair.ts";
import { Store } from "../src/store/db.ts";
import { GREENWICH } from "./helpers.ts";

let stores: Store[] = [];
afterEach(() => {
  for (const s of stores) s.close();
  stores = [];
});

const pos = (over: Partial<Position>): Position => ({ addr: 1, time: 0, distKm: 50, bearing: 90, altFt: 35000, rssi: -20, ...over });
const T = 1_800_000_000 - (1_800_000_000 % 3600); // on an hour

function station(): Store {
  const s = new Store(":memory:");
  stores.push(s);
  return s;
}

/** A 10-minute block with n positions at a distance. */
function block(s: Store, start: number, n: number, distKm = 50) {
  const acc = new Accumulator(start, start + 600);
  for (let i = 0; i < n; i++) acc.add(pos({ addr: i + 1, distKm }));
  s.periodClosed("block", acc.snapshot(), { pollsOk: 600, pollsFailed: 0 });
}

describe("pair", () => {
  it("counts only the blocks both stations recorded, for both", () => {
    const a = station();
    const b = station();
    // A records all six blocks of the hour; B was down for the third.
    for (let i = 0; i < 6; i++) block(a, T + i * 600, 10);
    for (let i = 0; i < 6; i++) if (i !== 2) block(b, T + i * 600, 12);
    const r = pair(new History(a.db), new History(b.db), T, T + 3600, { a: null, b: null });
    expect(r).toMatchObject({ blocksInWindow: 6, sharedBlocks: 5, onlyA: 1, onlyB: 0, apartM: null });
    // A's block that B missed isn't counted.
    expect(r.a.positions).toBe(50);
    expect(r.b.positions).toBe(60);
    expect(r.chunks).toHaveLength(5);
    expect(r.chunks.map((c) => c.a.positions)).toEqual([10, 10, 10, 10, 10]);
    expect(r.chunks[2]!.from).toBe(T + 1800);
    // Cells and reach add up to the whole.
    expect(r.a.cells.reduce((n, c) => n + c.positions, 0)).toBe(50);
    expect(r.b.reach.find((x) => x.band === -1)!.positions).toBe(60);
  });

  it("uses a stored hour in place of its six blocks when both have all six", () => {
    const a = station();
    const b = station();
    for (const s of [a, b]) {
      const hour = new Accumulator(T, T + 3600);
      for (let i = 0; i < 6; i++) {
        block(s, T + i * 600, 5, 80);
        for (let j = 0; j < 5; j++) hour.add(pos({ addr: j + 1, distKm: 80 }));
      }
      s.periodClosed("hour", hour.snapshot(), { pollsOk: 3600, pollsFailed: 0 });
    }
    const h = new History(a.db);
    expect(h.over([T, T + 600, T + 1200, T + 1800, T + 2400, T + 3000], []).positions).toBe(30);
    const r = pair(h, new History(b.db), T, T + 3600, { a: null, b: null });
    expect(r.a.positions).toBe(30);
    expect(r.b.positions).toBe(30);
  });

  it("says how far apart the receivers are, to 10 m, and never where", () => {
    const a = station();
    const b = station();
    block(a, T, 3);
    block(b, T, 3);
    // About 22 m north of Greenwich.
    const r = pair(new History(a.db), new History(b.db), T, T + 600, { a: GREENWICH, b: { lat: GREENWICH.lat + 0.0002, lon: GREENWICH.lon } });
    expect(r.apartM).toBe(20);
    expect(JSON.stringify(r)).not.toMatch(/51\.47|"lat"/);
  });

  it("splits the shared time into chunks of about equal length", () => {
    const blocks = Array.from({ length: 20 }, (_, i) => ({ start: T + i * 600, kind: "block" as const }));
    const runs = splitEvenly(blocks, 8);
    expect(runs).toHaveLength(8);
    expect(runs.flat()).toHaveLength(20);
    expect(Math.max(...runs.map((r) => r.length)) - Math.min(...runs.map((r) => r.length))).toBeLessThanOrEqual(1);
    expect(splitEvenly(blocks.slice(0, 3), 8)).toHaveLength(3);
    expect(splitEvenly([], 8)).toEqual([]);
  });
});
