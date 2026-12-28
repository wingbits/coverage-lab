import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { PeriodData } from "../src/store/period-codec.ts";
import { decodeColumns, decodePeriod, encodePeriod, mergePeriods } from "../src/store/period-codec.ts";

const cell = (slice: number, ring: number, n: number, minAltFt: number | null = 1200) => ({
  slice,
  ring,
  positions: n,
  uniqueAircraft: Math.ceil(n / 3),
  minAltFt,
  rssiSum: -n * 12.345678901,
  rssiCount: n,
  bandPositions: [1, n - 2, 1] as [number, number, number],
  aircraftSeconds: n * 0.37,
  messages: n * 4,
});

const sample: PeriodData = {
  cells: [cell(71, 40, 9), cell(0, 1, 5, null), cell(0, 0, 3), cell(35, 650, 4_000_000)],
  reach: [
    { slice: 0, band: -1, positions: 8, maxKm: 15.123456789, p995Km: 14.9 },
    { slice: 0, band: 2, positions: 3, maxKm: 9.5, p995Km: 9.4 },
    { slice: 71, band: 0, positions: 9, maxKm: 405.25, p995Km: 404 },
  ],
  alt: [
    { dir: 7, ring: 40, altBin: 3, positions: 2 },
    { dir: 0, ring: 1, altBin: 45, positions: 6 },
  ],
};

describe("period records", () => {
  it("give back exactly what went in, sorted", () => {
    const back = decodePeriod(encodePeriod(sample));
    expect(back.cells).toEqual([...sample.cells].sort((a, b) => a.slice - b.slice || a.ring - b.ring));
    expect(back.reach).toEqual(sample.reach);
    expect(back.alt).toEqual([...sample.alt].reverse());
  });

  it("store an empty period", () => {
    expect(decodePeriod(encodePeriod({ cells: [], reach: [], alt: [] }))).toEqual({ cells: [], reach: [], alt: [] });
  });

  it("read from a buffer that doesn't start on an 8-byte boundary", () => {
    const blob = encodePeriod(sample);
    const shifted = new Uint8Array(blob.length + 3).subarray(3);
    shifted.set(blob);
    expect(decodePeriod(shifted)).toEqual(decodePeriod(blob));
  });

  it("refuse a damaged record", () => {
    const raw = new Uint8Array(16 + 8);
    new Uint32Array(raw.buffer, 0, 4).set([1, 1, 0, 0]);
    expect(() => decodeColumns(deflateRawSync(raw))).toThrow(/wrong length/);
    new Uint32Array(raw.buffer, 0, 1).set([9]);
    expect(() => decodeColumns(deflateRawSync(raw))).toThrow(/unknown period format/);
  });

  it("merge a period written twice: counts add, unique aircraft and reach keep the larger, altitude the lowest", () => {
    const a: PeriodData = { cells: [cell(0, 0, 3, 900)], reach: [{ slice: 0, band: -1, positions: 3, maxKm: 5, p995Km: 4 }], alt: [{ dir: 0, ring: 0, altBin: 1, positions: 3 }] };
    const b: PeriodData = {
      cells: [cell(0, 0, 6, 1500), cell(1, 2, 2)],
      reach: [{ slice: 0, band: -1, positions: 8, maxKm: 4, p995Km: 3.9 }],
      alt: [{ dir: 0, ring: 0, altBin: 1, positions: 6 }],
    };
    const m = mergePeriods(a, b);
    expect(m.cells[0]).toMatchObject({ positions: 9, uniqueAircraft: 2, minAltFt: 900, rssiCount: 9, bandPositions: [2, 5, 2], messages: 36 });
    expect(m.cells[0]!.aircraftSeconds).toBeCloseTo(9 * 0.37);
    expect(m.cells).toHaveLength(2);
    expect(m.reach).toEqual([{ slice: 0, band: -1, positions: 11, maxKm: 5, p995Km: 4 }]);
    expect(m.alt).toEqual([{ dir: 0, ring: 0, altBin: 1, positions: 9 }]);
    // The inputs are left alone.
    expect(a.cells[0]!.positions).toBe(3);
  });
});
