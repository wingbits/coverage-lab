import { zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { decodeBinCraft, decodeBinCraftZstd } from "../src/collector/bincraft.ts";
import { FeedError, locate } from "../src/collector/feed.ts";
import { PositionTracker } from "../src/collector/positions.ts";
import { GREENWICH, encodeBinCraft } from "./helpers.ts";

const NOW = 1_800_000_000.25;

describe("decodeBinCraft", () => {
  for (const version of [20230101, 20240218, 20250403]) {
    it(`reads the fields we use (layout ${version})`, () => {
      const buf = encodeBinCraft({ now: NOW, messages: 123456, receiver: GREENWICH, version }, [
        { hex: "a1b2c3", lat: 51.6, lon: 0.2, seenPos: 0.4, altBaro: 35000, rssi: -12.3, messages: 4242, flight: "TEST12", type: 0 },
        { hex: "~00beef", altBaro: 1000, type: 5, messages: 7 },
        { hex: "a1b2c4", lat: 51.5, lon: -0.1, ground: true, type: 0 },
      ]);
      const f = decodeBinCraft(buf);
      expect(f.now).toBeCloseTo(NOW, 3);
      expect(f.messages).toBe(123456);
      expect(f.version).toBe(version);
      expect(f.receiver!.lat).toBeCloseTo(GREENWICH.lat, 6);
      expect(f.receiver!.lon).toBeCloseTo(GREENWICH.lon, 6);
      expect(f.messageCounterBits).toBe(16);
      const [a, b, c] = f.aircraft;
      expect(a).toMatchObject({ hex: "a1b2c3", type: "adsb_icao", alt_baro: 35000, messages: 4242, flight: "TEST12" });
      expect(a!.lat).toBeCloseTo(51.6, 6);
      expect(a!.lon).toBeCloseTo(0.2, 6);
      expect(a!.seen_pos).toBeCloseTo(0.4, 6);
      // binCraft keeps RSSI in about 0.2 dB steps (older layouts: coarser at low levels).
      expect(Math.abs(a!.rssi! - -12.3)).toBeLessThan(version >= 20250403 ? 0.15 : 0.3);
      expect(b).toMatchObject({ hex: "~00beef", type: "mlat", lat: undefined, seen_pos: undefined, messages: 7 });
      expect(c!.alt_baro).toBe("ground");
    });
  }

  it("decompresses zstd, and says plainly when it isn't", () => {
    const buf = encodeBinCraft({ now: NOW, messages: 1, version: 20250403 }, [{ hex: "a1b2c3", lat: 51.6, lon: 0.2 }]);
    const f = decodeBinCraftZstd(zstdCompressSync(buf));
    expect(f.aircraft).toHaveLength(1);
    expect(f.receiver).toBeNull();
    expect(() => decodeBinCraftZstd(new Uint8Array([1, 2, 3, 4]))).toThrow(FeedError);
  });

  it("leaves the message counter out when the snapshot holds message rates instead", () => {
    const f = decodeBinCraft(encodeBinCraft({ now: NOW, messages: 1, version: 20250403, messageRate: true }, [{ hex: "a1b2c3", messages: 55 }]));
    expect(f.aircraft[0]!.messages).toBeUndefined();
    expect(f.messageCounterBits).toBeUndefined();
  });

  it("refuses a record size it doesn't know", () => {
    expect(() => decodeBinCraft(encodeBinCraft({ now: NOW, messages: 1, version: 20250403, stride: 60 }, []))).toThrow(/record size/);
  });

  it("feeds the tracker the same positions as aircraft.json would, including across a counter wrap", () => {
    const tracker = new PositionTracker();
    const snap = (now: number, seenPos: number, messages: number) =>
      locate(
        decodeBinCraft(encodeBinCraft({ now, messages: 1, receiver: GREENWICH, version: 20250403 }, [{ hex: "a1b2c3", lat: 51.9, lon: -0.0005, seenPos, altBaro: 30000, messages }])),
        GREENWICH,
      );
    tracker.poll(snap(NOW, 0.1, 65530));
    const r = tracker.poll(snap(NOW + 1, 0.2, 4));
    expect(r.positions).toHaveLength(1);
    expect(r.positions[0]!.distKm).toBeCloseTo(47.0, 0); // 0.423° of latitude due north
    expect(r.positions[0]!.bearing).toBeCloseTo(0, 3);
    // 65530 -> 4 is a wrap of the 16-bit counter: 10 messages, not a restart.
    expect(r.presence).toEqual([expect.objectContaining({ messages: 10, seconds: 1 })]);
  });
});

describe("decodeBinCraftZstd limits", () => {
  it("refuses a small file that would unpack to more than 32 MB", () => {
    const bomb = zstdCompressSync(Buffer.alloc(64 * 1024 * 1024));
    expect(bomb.byteLength).toBeLessThan(100_000);
    expect(() => decodeBinCraftZstd(bomb)).toThrow(/unpacks to more than 32 MB/);
  });
});
