import { describe, expect, it } from "vitest";
import { FeedError, parseAircraftFeed, parseStats } from "../src/collector/feed.ts";

describe("parseAircraftFeed", () => {
  it("keeps the fields we use and skips entries without a hex", () => {
    const f = parseAircraftFeed({
      now: 1700000000.5,
      messages: 42,
      aircraft: [
        { hex: "abc123", type: "adsb_icao", r_dst: 12.3, r_dir: 271.4, alt_baro: "ground", rssi: -9.1, seen_pos: 0.2, flight: "TEST1   " },
        { type: "mode_s" },
        { hex: "abc124", alt_baro: "bogus" },
      ],
    });
    expect(f.now).toBe(1700000000.5);
    expect(f.messages).toBe(42);
    expect(f.aircraft).toHaveLength(2);
    expect(f.aircraft[0]).toMatchObject({ hex: "abc123", r_dst: 12.3, r_dir: 271.4, alt_baro: "ground", rssi: -9.1, seen_pos: 0.2 });
    expect(f.aircraft[1]!.alt_baro).toBeUndefined();
  });

  it("rejects things that aren't an aircraft.json", () => {
    expect(() => parseAircraftFeed(null)).toThrow(FeedError);
    expect(() => parseAircraftFeed({ aircraft: [] })).toThrow(/now/);
    expect(() => parseAircraftFeed({ now: 1 })).toThrow(/aircraft/);
  });
});

describe("parseStats", () => {
  it("reads gain and the last-minute numbers", () => {
    const s = parseStats({
      now: 1700000060,
      gain_db: 43.9,
      aircraft_with_pos: 30,
      last1min: {
        messages_valid: 50000,
        position_count_total: 4000,
        max_distance: 300000,
        local: { signal: -20.1, noise: -36.5, peak_signal: -2.4, strong_signals: 12 },
      },
    });
    expect(s).toEqual({
      now: 1700000060,
      gainDb: 43.9,
      signalDbfs: -20.1,
      noiseDbfs: -36.5,
      peakSignalDbfs: -2.4,
      strongSignals: 12,
      messagesValid: 50000,
      positions: 4000,
      maxDistanceM: 300000,
      aircraftWithPos: 30,
    });
  });

  it("finds dump1090-fa's gain in the period's local section, or under adaptive", () => {
    expect(parseStats({ now: 5, last1min: { local: { gain_db: 42.1, signal: -20 } } }).gainDb).toBe(42.1);
    expect(parseStats({ now: 5, adaptive: { gain_db: 38.6 } }).gainDb).toBe(38.6);
    expect(parseStats({ now: 5, gain_db: 49.6, last1min: { local: { gain_db: 1 } } }).gainDb).toBe(49.6);
  });

  it("tolerates missing sections", () => {
    expect(parseStats({ now: 5 })).toEqual({ now: 5 });
  });
});
