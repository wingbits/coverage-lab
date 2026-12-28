import { describe, expect, it } from "vitest";
import { LiveState } from "../src/server/live.ts";
import { ac, feed } from "./helpers.ts";

const pos = (addr: number, distKm = 50) => ({ addr, time: 0, distKm, bearing: 90, altFt: 35000, rssi: -20 });

describe("LiveState", () => {
  it("keeps a rolling 10-minute window and counts the last minute", () => {
    const live = new LiveState();
    live.addPositions(1000, [pos(1), pos(2)]);
    live.addPositions(1500, [pos(3)]);
    live.addPositions(1590, [pos(4, 120)]);

    let s = live.snapshot(1595);
    expect(s.window.positions).toBe(4);
    expect(s.positionsLastMinute).toBe(1); // only t=1590 is within 60 s of 1595

    s = live.snapshot(1650); // the two positions from t=1000 are now older than 10 minutes
    expect(s.window.positions).toBe(2);
    expect(s.window.uniqueAircraft).toBe(2);
    expect(s.window.reach.find((r) => r.band === -1)!.maxKm).toBe(120);
  });

  it("shows aircraft heard in the last 30 s, with callsigns", () => {
    const live = new LiveState();
    live.setAircraft(feed(100, [ac("abc123", { flight: "TEST1", seen_pos: 2 }), ac("abc124", { seen_pos: 45 }), ac("abc125", { r_dst: undefined })]));
    const s = live.snapshot(100, undefined, { aircraft: true });
    expect(s.aircraftCount).toBe(1);
    expect(s.aircraft).toHaveLength(1);
    expect(s.aircraft![0]).toMatchObject({ hex: "abc123", flight: "TEST1", age: 2 });
    // Unless asked for, only the count.
    const plain = live.snapshot(100);
    expect(plain.aircraftCount).toBe(1);
    expect(plain).not.toHaveProperty("aircraft");
  });

  it("tracks when the feed started failing", () => {
    const live = new LiveState();
    live.setStatus(100, true);
    live.setStatus(101, false, "timeout");
    live.setStatus(102, false, "timeout");
    expect(live.snapshot(103).feed).toEqual({ ok: false, lastOk: 100, failingSince: 101, reason: "timeout" });
    live.setStatus(104, true);
    expect(live.snapshot(105).feed).toEqual({ ok: true, lastOk: 104 });
  });
});
