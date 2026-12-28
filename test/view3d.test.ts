import { describe, expect, it } from "vitest";
import type { AltitudeResult, CellRow, LowResult } from "../web/src/api.ts";
import { blocksOf, clearViewFt, floorStep, rateBin } from "../web/src/view3d.ts";

const cell = (slice: number, ring: number, positions: number, minAltFt: number | null, bands: [number, number, number] = [0, 0, 0]): CellRow => ({
  slice,
  ring,
  positions,
  uniqueAircraft: 1,
  minAltFt,
  rssiSum: 0,
  rssiCount: 0,
  bandPositions: bands,
  aircraftSeconds: 0,
  messages: 0,
});
const steps = (...n: number[]) => [...n, ...Array(10 - n.length).fill(0)];
const low = (cells: { slice: number; ring: number; steps: number[] }[]): LowResult => ({ from: 0, to: 3600, seconds: 3600, secondsWithSteps: 3600, stepFt: 1000, cells });

describe("floorStep", () => {
  it("is the lowest step holding 1% of the positions, so one odd report doesn't set it", () => {
    expect(floorStep(steps(1, 0, 0, 500, 499))).toBe(3);
    expect(floorStep(steps(0, 20, 980))).toBe(1);
  });
  it("takes a single position when there are few", () => {
    expect(floorStep(steps(0, 0, 1))).toBe(2);
  });
  it("is null with no steps", () => {
    expect(floorStep(steps())).toBeNull();
  });
});

describe("blocksOf", () => {
  const cells = [cell(0, 1, 100, 1500), cell(10, 5, 50, 22_000), cell(20, 3, 5, null)];
  const l = low([{ slice: 0, ring: 1, steps: steps(0, 2, 98) }]);

  it("floor: the steps' floor where there are steps, else the lowest heard; nothing without an altitude", () => {
    const b = blocksOf(cells, l, "floor");
    expect(b.map((x) => [x.a0 / 5, x.ring, x.lo, x.hi, x.n])).toEqual([
      [0, 1, 1000, 2000, 100],
      [10, 5, 22_000, 23_000, 50],
    ]);
  });
  it("floor without any steps falls back to the lowest heard everywhere", () => {
    expect(blocksOf(cells, null, "floor").map((x) => x.lo)).toEqual([1500, 22_000]);
  });
  it("layers: one block per step with positions", () => {
    const b = blocksOf(cells, l, "layers");
    expect(b.map((x) => [x.lo, x.hi, x.n])).toEqual([
      [1000, 2000, 2],
      [2000, 3000, 98],
    ]);
    expect(blocksOf(cells, null, "layers")).toEqual([]);
  });
});

describe("blocksOf, by direction", () => {
  it("by 45°: one block per direction, ring and 1,000 ft, centred on the compass point", () => {
    const alt = { from: 0, to: 3600, coveredSeconds: 3600, coveredFrom: 0, coveredTo: 3600, inProgress: false, cells: [{ dir: 0, ring: 3, altBin: 35, positions: 90 }, { dir: 2, ring: 4, altBin: 2, positions: 0 }] } satisfies AltitudeResult;
    expect(blocksOf([], null, "dirs", alt)).toEqual([{ a0: -22.5, a1: 22.5, dir: 0, ring: 3, lo: 35_000, hi: 36_000, n: 90, per: 9, steps: undefined }]);
  });
});

describe("clearViewFt", () => {
  it("is 0 within the radio horizon", () => {
    // 10 m antenna: horizon 4.12 × √10 ≈ 13 km.
    expect(clearViewFt(10, 10)).toBe(0);
  });
  it("matches d = 4.12 (√h₁ + √h₂) beyond it", () => {
    const ft = clearViewFt(100, 10);
    const h2 = ft * 0.3048;
    expect(4.12 * (Math.sqrt(10) + Math.sqrt(h2))).toBeCloseTo(100, 6);
  });
  it("comes down as the antenna goes up", () => {
    expect(clearViewFt(100, 100)).toBeLessThan(clearViewFt(100, 10));
  });
});

describe("rateBin", () => {
  it("puts each rate in the bin its lower edge starts", () => {
    expect([0.1, 0.5, 0.9, 1, 4.9, 10, 29, 30, 500].map(rateBin)).toEqual([0, 1, 1, 2, 3, 5, 5, 6, 6]);
  });
});
