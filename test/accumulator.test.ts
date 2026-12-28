import { describe, expect, it } from "vitest";
import { Accumulator } from "../src/collector/accumulator.ts";
import { bandOf, ringOf, sliceOf } from "../src/collector/grid.ts";
import type { Position } from "../src/collector/positions.ts";

function pos(over: Partial<Position>): Position {
  return { addr: 1, time: 0, distKm: 50, bearing: 90, altFt: 35000, rssi: -20, ...over };
}

describe("grid", () => {
  it("puts bearings in 5° slices clockwise from north", () => {
    expect(sliceOf(0)).toBe(0);
    expect(sliceOf(4.99)).toBe(0);
    expect(sliceOf(5)).toBe(1);
    expect(sliceOf(359.9)).toBe(71);
  });
  it("uses 10 km rings and three altitude bands", () => {
    expect(ringOf(9.9)).toBe(0);
    expect(ringOf(10)).toBe(1);
    expect([bandOf(null), bandOf(0), bandOf(9999), bandOf(10000), bandOf(29999), bandOf(30000)]).toEqual([null, 0, 0, 1, 1, 2]);
  });
});

describe("Accumulator", () => {
  it("fills cells with counts, unique aircraft, lowest altitude, RSSI and bands", () => {
    const acc = new Accumulator(0, 600);
    acc.add(pos({ addr: 1, distKm: 52, bearing: 92, altFt: 36000, rssi: -20 }));
    acc.add(pos({ addr: 1, distKm: 55, bearing: 93, altFt: 8000, rssi: -10 }));
    acc.add(pos({ addr: 2, distKm: 58, bearing: 94, altFt: null, rssi: null }));
    acc.add(pos({ addr: 3, distKm: 150, bearing: 270 }));

    const s = acc.snapshot();
    expect(s.positions).toBe(4);
    expect(s.uniqueAircraft).toBe(3);
    expect(s.cells).toEqual([
      { slice: 18, ring: 5, positions: 3, uniqueAircraft: 2, minAltFt: 8000, rssiSum: -30, rssiCount: 2, bandPositions: [1, 0, 1], aircraftSeconds: 0, messages: 0 },
      { slice: 54, ring: 15, positions: 1, uniqueAircraft: 1, minAltFt: 35000, rssiSum: -20, rssiCount: 1, bandPositions: [0, 0, 1], aircraftSeconds: 0, messages: 0 },
    ]);
  });

  it("works out 99.5% reach per slice, ignoring the farthest 0.5%", () => {
    const acc = new Accumulator(0, 600);
    // 1000 positions at 100 km, then 5 outliers at 400 km: exactly 0.5%.
    for (let i = 0; i < 995; i++) acc.add(pos({ distKm: 100.2 }));
    for (let i = 0; i < 5; i++) acc.add(pos({ distKm: 400 }));
    const all = acc.snapshot().reach.find((r) => r.slice === 18 && r.band === -1)!;
    expect(all.positions).toBe(1000);
    expect(all.maxKm).toBe(400);
    expect(all.p995Km).toBeCloseTo(100.2, 0);
  });

  it("gives reach per altitude band, and the max when there are few positions", () => {
    const acc = new Accumulator(0, 600);
    acc.add(pos({ distKm: 30, altFt: 5000 }));
    acc.add(pos({ distKm: 210, altFt: 38000 }));
    const reach = acc.snapshot().reach;
    expect(reach.map((r) => [r.band, r.positions, r.maxKm, r.p995Km])).toEqual([
      [-1, 2, 210, 210],
      [0, 1, 30, 30],
      [2, 1, 210, 210],
    ]);
  });

  it("adds aircraft time and messages to the cell the aircraft is in", () => {
    const acc = new Accumulator(0, 600);
    acc.addPresence({ addr: 1, distKm: 52, bearing: 92, seconds: 1, messages: 9 });
    acc.addPresence({ addr: 1, distKm: 53, bearing: 92, seconds: 1.02, messages: 11 });
    acc.add(pos({ distKm: 53, bearing: 92 }));
    const [c] = acc.snapshot().cells;
    expect(c).toMatchObject({ slice: 18, ring: 5, positions: 1, aircraftSeconds: 2.02, messages: 20 });
  });

  it("keeps cells where aircraft were present but no position arrived", () => {
    const acc = new Accumulator(0, 600);
    acc.addPresence({ addr: 1, distKm: 300, bearing: 10, seconds: 1, messages: 0 });
    expect(acc.snapshot().cells).toEqual([expect.objectContaining({ slice: 2, ring: 30, positions: 0, aircraftSeconds: 1 })]);
    expect(acc.snapshot().reach).toEqual([]);
  });
});
