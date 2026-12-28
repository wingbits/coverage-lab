import { describe, expect, it } from "vitest";
import { Accumulator } from "../src/collector/accumulator.ts";
import type { Position, Presence } from "../src/collector/positions.ts";
import { SlidingWindows } from "../src/server/sliding.ts";

/** Small deterministic random numbers, so the test is repeatable. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const f32 = (x: number) => Math.fround(x);

describe("SlidingWindows", () => {
  it("matches a fresh total over the same positions, for every window, as time moves on", () => {
    const rand = rng(42);
    const sw = new SlidingWindows([600, 1800, 3600]);
    const history: { t: number; p: Position[]; q: Presence[] }[] = [];
    const T0 = 1_800_000_000;

    for (let t = T0; t < T0 + 7200; t += 1) {
      const p: Position[] = [];
      const q: Presence[] = [];
      const n = Math.floor(rand() * 6);
      for (let k = 0; k < n; k++) {
        p.push({
          addr: 1 + Math.floor(rand() * 40),
          time: t,
          distKm: rand() * 420,
          bearing: rand() * 360,
          altFt: rand() < 0.1 ? null : Math.round(rand() * 40000),
          rssi: rand() < 0.1 ? null : -3 - rand() * 30,
        });
      }
      for (let k = 0; k < 3; k++) q.push({ addr: k, distKm: rand() * 400, bearing: rand() * 360, seconds: 1, messages: Math.floor(rand() * 12) });
      sw.add(t, p, q);
      history.push({ t, p, q });

      if ((t - T0) % 1777 === 0 && t > T0 + 100) {
        for (const len of [600, 1800, 3600]) {
          const got = sw.snapshot(t, len);
          // Reference: a fresh Accumulator over the same records, with values rounded as the windows store them.
          const acc = new Accumulator(t - len, t);
          for (const h of history) {
            if (h.t < t - len) continue;
            for (const x of h.p) acc.add({ ...x, distKm: f32(x.distKm), bearing: f32(x.bearing), rssi: x.rssi === null ? null : f32(x.rssi) });
            for (const x of h.q) acc.addPresence(x);
          }
          const want = acc.snapshot();
          expect(got.positions).toBe(want.positions);
          expect(got.uniqueAircraft).toBe(want.uniqueAircraft);
          expect(got.cells.length).toBe(want.cells.length);
          for (let i = 0; i < want.cells.length; i++) {
            const a = got.cells[i]!;
            const b = want.cells[i]!;
            expect([a.slice, a.ring, a.positions, a.uniqueAircraft, a.rssiCount, a.messages]).toEqual([b.slice, b.ring, b.positions, b.uniqueAircraft, b.rssiCount, b.messages]);
            expect(a.bandPositions).toEqual(b.bandPositions);
            expect(a.aircraftSeconds).toBeCloseTo(b.aircraftSeconds, 6);
            expect(a.rssiSum).toBeCloseTo(b.rssiSum, 0); // stored to 0.1 dB per position
            // Lowest altitude is kept to the nearest 100 ft.
            if (b.minAltFt === null) expect(a.minAltFt).toBeNull();
            else expect(Math.abs(a.minAltFt! - b.minAltFt)).toBeLessThan(100);
          }
          expect(got.reach.length).toBe(want.reach.length);
          for (let i = 0; i < want.reach.length; i++) {
            const a = got.reach[i]!;
            const b = want.reach[i]!;
            expect([a.slice, a.band, a.positions]).toEqual([b.slice, b.band, b.positions]);
            // Farthest and 99.5% reach are exact to the 0.5 km bin.
            expect(Math.abs(a.maxKm - b.maxKm)).toBeLessThanOrEqual(0.5);
            expect(Math.abs(a.p995Km - b.p995Km)).toBeLessThanOrEqual(0.5);
          }
        }
      }
    }
  });

  it("empties completely once everything has aged out", () => {
    const sw = new SlidingWindows([600, 3600]);
    sw.add(1000, [{ addr: 1, time: 1000, distKm: 50, bearing: 10, altFt: 1000, rssi: -10 }], [{ addr: 1, distKm: 50, bearing: 10, seconds: 1, messages: 5 }]);
    expect(sw.snapshot(1100, 600).cells).toHaveLength(1);
    expect(sw.snapshot(1700, 600)).toEqual({ positions: 0, uniqueAircraft: 0, cells: [], reach: [] });
    expect(sw.snapshot(1700, 3600).positions).toBe(1);
    expect(sw.snapshot(4700, 3600)).toEqual({ positions: 0, uniqueAircraft: 0, cells: [], reach: [] });
  });

  it("counts recent positions", () => {
    const sw = new SlidingWindows([600]);
    for (let t = 0; t < 120; t++) sw.add(t, [{ addr: 1, time: t, distKm: 5, bearing: 0, altFt: null, rssi: null }], []);
    expect(sw.countSince(60)).toBe(60);
  });
});
