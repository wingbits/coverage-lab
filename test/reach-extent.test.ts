import { describe, expect, it } from "vitest";
import { positionsByRing, reachExtent } from "../src/collector/grid.ts";

const rings = (o: Record<number, number>) => new Map(Object.entries(o).map(([k, v]) => [Number(k), v]));

describe("reachExtent", () => {
  it("is nothing when nothing was heard", () => {
    expect(reachExtent(new Map())).toEqual({ km: 0, stray: 0 });
  });

  it("reaches the outer edge of the farthest ring when the rings run on", () => {
    expect(reachExtent(rings({ 0: 500, 1: 400, 2: 300, 39: 0, 3: 20 }))).toEqual({ km: 40, stray: 0 });
  });

  it("leaves out a few positions far beyond a gap", () => {
    // 1,000 positions out to 400 km; 3 garbled ones at 900 km.
    const m = new Map<number, number>();
    for (let r = 0; r < 40; r++) m.set(r, 25);
    m.set(90, 3);
    expect(reachExtent(m)).toEqual({ km: 400, stray: 3 });
  });

  it("keeps a far group holding many of the positions (a quiet window)", () => {
    // Few aircraft: some close, most 140 to 320 km out.
    expect(reachExtent(rings({ 1: 5, 14: 20, 20: 30, 31: 10 })).km).toBe(320);
  });

  it("keeps far positions reached without a gap (ducting)", () => {
    const m = new Map<number, number>();
    for (let r = 0; r < 40; r++) m.set(r, 100);
    for (let r = 40; r < 70; r += 4) m.set(r, 1); // sparse, but no 50 km gap
    expect(reachExtent(m)).toEqual({ km: 690, stray: 0 });
  });

  it("needs a gap of 50 km", () => {
    const m = rings({ 0: 1000, 5: 1 }); // 40 km of nothing
    expect(reachExtent(m).km).toBe(60);
    m.delete(5);
    m.set(6, 1); // 50 km
    expect(reachExtent(m)).toEqual({ km: 10, stray: 1 });
  });
});

describe("positionsByRing", () => {
  it("sums over directions", () => {
    const m = positionsByRing(
      [
        { ring: 1, n: 2 },
        { ring: 1, n: 3 },
        { ring: 4, n: 1 },
      ],
      (r) => r.n,
    );
    expect([...m]).toEqual([
      [1, 5],
      [4, 1],
    ]);
  });
});
