import { describe, expect, it } from "vitest";
import { locate } from "../src/collector/feed.ts";
import { distanceBearing, validLatLon } from "../src/collector/geo.ts";
import { GREENWICH, ac, feed } from "./helpers.ts";

describe("distanceBearing", () => {
  it("gives distance and bearing on the compass points", () => {
    const north = distanceBearing({ lat: 0, lon: 0 }, { lat: 1, lon: 0 });
    expect(north.km).toBeCloseTo(111.2, 1);
    expect(north.bearing).toBeCloseTo(0, 6);
    expect(distanceBearing({ lat: 0, lon: 0 }, { lat: 0, lon: 1 }).bearing).toBeCloseTo(90, 6);
    expect(distanceBearing({ lat: 0, lon: 0 }, { lat: -1, lon: 0 }).bearing).toBeCloseTo(180, 6);
    expect(distanceBearing({ lat: 0, lon: 0 }, { lat: 0, lon: -1 }).bearing).toBeCloseTo(270, 6);
  });

  it("matches a known distance: Greenwich to the Eiffel Tower", () => {
    const r = distanceBearing(GREENWICH, { lat: 48.858222, lon: 2.2945 });
    expect(r.km).toBeGreaterThan(330);
    expect(r.km).toBeLessThan(338);
    expect(r.bearing).toBeGreaterThan(145);
    expect(r.bearing).toBeLessThan(152);
  });
});

describe("validLatLon", () => {
  it("treats 0,0 and out-of-range values as unset", () => {
    expect(validLatLon(0, 0)).toBeNull();
    expect(validLatLon(91, 0)).toBeNull();
    expect(validLatLon("51", 0)).toBeNull();
    expect(validLatLon(51.5, -0.1)).toEqual({ lat: 51.5, lon: -0.1 });
  });
});

describe("locate", () => {
  it("works out r_dst and r_dir from the position, replacing the feed's", () => {
    const f = locate(feed(100, [ac("a1b2c3", { lat: GREENWICH.lat + 1, lon: GREENWICH.lon, r_dst: 999, r_dir: 45 })]), GREENWICH);
    expect(f.aircraft[0]!.r_dst! * 1.852).toBeCloseTo(111.2, 1);
    expect(f.aircraft[0]!.r_dir).toBeCloseTo(0, 6);
  });

  it("keeps the feed's own values without a receiver position", () => {
    const f = locate(feed(100, [ac("a1b2c3", { lat: 52, lon: 0, r_dst: 12, r_dir: 45 })]), null);
    expect(f.aircraft[0]).toMatchObject({ r_dst: 12, r_dir: 45 });
  });
});
