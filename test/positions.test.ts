import { describe, expect, it } from "vitest";
import { NM_TO_KM } from "../src/collector/feed.ts";
import { PositionTracker, parseAddr } from "../src/collector/positions.ts";
import { ac, feed } from "./helpers.ts";

describe("parseAddr", () => {
  it("parses ICAO and non-ICAO addresses", () => {
    expect(parseAddr("abc123")).toBe(0xabc123);
    expect(parseAddr("~00a1b2")).toBe(0x1000000 | 0x00a1b2);
    expect(parseAddr("zzz")).toBeNull();
  });
});

describe("PositionTracker", () => {
  it("counts a position once, even when it stays in the feed", () => {
    const t = new PositionTracker();
    expect(t.poll(feed(100, [ac("abc123", { seen_pos: 0.3 })])).positions).toHaveLength(1);
    // One second later, same position (seen_pos grew by the same second).
    expect(t.poll(feed(101, [ac("abc123", { seen_pos: 1.3 })])).positions).toHaveLength(0);
    // A new position arrives.
    expect(t.poll(feed(102, [ac("abc123", { seen_pos: 0.1 })])).positions).toHaveLength(1);
  });

  it("allows for seen_pos rounding", () => {
    const t = new PositionTracker();
    t.poll(feed(100.04, [ac("abc123", { seen_pos: 0.3 })]));
    expect(t.poll(feed(101.0, [ac("abc123", { seen_pos: 1.2 })])).positions).toHaveLength(0);
  });

  it("converts NM to km and keeps bearing, altitude and RSSI", () => {
    const [p] = new PositionTracker().poll(feed(100, [ac("abc123", { r_dst: 10, r_dir: 359.9, alt_baro: "ground", rssi: -5 })])).positions;
    expect(p).toMatchObject({ addr: 0xabc123, distKm: 10 * NM_TO_KM, bearing: 359.9, altFt: 0, rssi: -5 });
    expect(p!.time).toBeCloseTo(99.9);
  });

  it("skips positions this receiver didn't decode itself", () => {
    const t = new PositionTracker();
    const out = t.poll(
      feed(100, [ac("a00001", { type: "mlat" }), ac("a00002", { type: "tisb_icao" }), ac("a00003", { type: "adsr_icao" }), ac("a00004")]),
    ).positions;
    expect(out.map((p) => p.addr)).toEqual([0xa00004]);
  });

  it("skips aircraft without a position, and stale positions seen for the first time", () => {
    const t = new PositionTracker();
    const out = t.poll(
      feed(100, [ac("a00001", { r_dst: undefined, r_dir: undefined, seen_pos: undefined }), ac("a00002", { seen_pos: 45 })]),
    ).positions;
    expect(out).toHaveLength(0);
  });

  it("carries on when the receiver's clock is set back", () => {
    const t = new PositionTracker();
    for (let s = 0; s < 3; s++) t.poll(feed(10_000 + s, [ac("abc123", { seen_pos: 0, messages: 100 + s })]));
    // Set back an hour: a new position, and time in view after one poll to take the new baseline.
    expect(t.poll(feed(6400, [ac("abc123", { seen_pos: 0, messages: 110 })])).positions).toHaveLength(1);
    const r = t.poll(feed(6401, [ac("abc123", { seen_pos: 0, messages: 115 })]));
    expect(r.positions).toHaveLength(1);
    expect(r.presence[0]).toMatchObject({ seconds: 1, messages: 5 });
  });

  it("treats a small step back as the same snapshot", () => {
    const t = new PositionTracker();
    t.poll(feed(100, [ac("abc123", { seen_pos: 0, messages: 100 })]));
    const r = t.poll(feed(98, [ac("abc123", { seen_pos: 0, messages: 101 })]));
    expect(r.positions).toHaveLength(0);
    expect(r.presence).toHaveLength(0);
  });

  it("forgets aircraft that leave the feed", () => {
    const t = new PositionTracker();
    t.poll(feed(100, [ac("abc123", { seen_pos: 0 })]));
    t.poll(feed(101, []));
    // Back with the same position time: counted again, since we forgot it.
    expect(t.poll(feed(102, [ac("abc123", { seen_pos: 2 })])).positions).toHaveLength(1);
  });

  describe("presence", () => {
    it("reports time and messages since the previous poll, once there's a baseline", () => {
      const t = new PositionTracker();
      expect(t.poll(feed(100, [ac("abc123", { messages: 50 })])).presence).toEqual([]);
      const { presence } = t.poll(feed(101, [ac("abc123", { messages: 58, seen_pos: 0.4, r_dst: 10, r_dir: 45 })]));
      expect(presence).toEqual([{ addr: 0xabc123, distKm: 10 * NM_TO_KM, bearing: 45, seconds: 1, messages: 8 }]);
    });

    it("counts an aircraft with a stale position as present, with no new positions", () => {
      const t = new PositionTracker();
      t.poll(feed(100, [ac("abc123", { messages: 50, seen_pos: 20 })]));
      const r = t.poll(feed(101, [ac("abc123", { messages: 51, seen_pos: 21 })]));
      expect(r.positions).toHaveLength(0);
      expect(r.presence).toHaveLength(1);
      // Over a minute without a position: no longer counted as present.
      t.poll(feed(140, [ac("abc123", { messages: 52, seen_pos: 60 })]));
      expect(t.poll(feed(141, [ac("abc123", { messages: 52, seen_pos: 61 })])).presence).toHaveLength(0);
    });

    it("skips intervals after missed polls and repeated snapshots", () => {
      const t = new PositionTracker();
      t.poll(feed(100, [ac("abc123", { messages: 50 })]));
      // 20 s gap: messages would pile into one interval.
      expect(t.poll(feed(120, [ac("abc123", { messages: 200 })])).presence).toEqual([]);
      // Same feed time again: readsb hadn't rewritten the file.
      expect(t.poll(feed(120, [ac("abc123", { messages: 200 })])).presence).toEqual([]);
      expect(t.poll(feed(121, [ac("abc123", { messages: 207 })])).presence[0]).toMatchObject({ seconds: 1, messages: 7 });
    });

    it("doesn't pile up the messages heard while an aircraft had no position", () => {
      const t = new PositionTracker();
      t.poll(feed(100, [ac("abc123", { messages: 50 })]));
      // Position lost for two polls (readsb dropped lat/lon), then MLAT only; messages keep coming.
      t.poll(feed(101, [ac("abc123", { messages: 60, r_dst: undefined, r_dir: undefined, seen_pos: undefined })]));
      t.poll(feed(102, [ac("abc123", { messages: 70, r_dst: undefined, r_dir: undefined, seen_pos: undefined })]));
      t.poll(feed(103, [ac("abc123", { messages: 80, type: "mlat" })]));
      // ADS-B position back: only this second's messages count, not the 30 since.
      expect(t.poll(feed(104, [ac("abc123", { messages: 88 })])).presence[0]).toMatchObject({ seconds: 1, messages: 8 });
    });

    it("starts afresh when an aircraft's message count goes down", () => {
      const t = new PositionTracker();
      t.poll(feed(100, [ac("abc123", { messages: 500 })]));
      expect(t.poll(feed(101, [ac("abc123", { messages: 3 })])).presence).toEqual([]);
      expect(t.poll(feed(102, [ac("abc123", { messages: 9 })])).presence[0]).toMatchObject({ messages: 6 });
    });

    it("leaves out MLAT and other positions this receiver didn't decode", () => {
      const t = new PositionTracker();
      t.poll(feed(100, [ac("abc123", { type: "mlat", messages: 1 })]));
      expect(t.poll(feed(101, [ac("abc123", { type: "mlat", messages: 5 })])).presence).toEqual([]);
    });
  });
});
