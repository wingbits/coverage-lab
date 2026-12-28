import { describe, expect, it } from "vitest";
import { periodOf, utcOffset } from "../src/collector/periods.ts";

const at = (iso: string) => Date.parse(iso) / 1000;

describe("periodOf", () => {
  it("makes 10-minute blocks and hours on the clock", () => {
    expect(periodOf("block", at("2026-06-01T12:34:56Z"), "UTC")).toEqual({ start: at("2026-06-01T12:30:00Z"), end: at("2026-06-01T12:40:00Z") });
    expect(periodOf("hour", at("2026-06-01T12:34:56Z"), "UTC")).toEqual({ start: at("2026-06-01T12:00:00Z"), end: at("2026-06-01T13:00:00Z") });
  });

  it("follows local clock time in zones with odd offsets", () => {
    // Nepal is UTC+5:45, so local 18:20 is 12:35Z and the local hour starts at 12:15Z.
    expect(utcOffset(at("2026-06-01T12:35:00Z"), "Asia/Kathmandu")).toBe(5 * 3600 + 45 * 60);
    expect(periodOf("hour", at("2026-06-01T12:35:00Z"), "Asia/Kathmandu").start).toBe(at("2026-06-01T12:15:00Z"));
    expect(periodOf("block", at("2026-06-01T12:35:00Z"), "Asia/Kathmandu").start).toBe(at("2026-06-01T12:35:00Z"));
  });

  it("uses local days, including 23- and 25-hour days at DST changes", () => {
    const day = periodOf("day", at("2026-06-01T03:00:00Z"), "America/New_York");
    expect(day).toEqual({ start: at("2026-05-31T04:00:00Z"), end: at("2026-06-01T04:00:00Z") });

    // US clocks went forward on 8 March 2026 and back on 1 November 2026.
    const spring = periodOf("day", at("2026-03-08T18:00:00Z"), "America/New_York");
    expect(spring).toEqual({ start: at("2026-03-08T05:00:00Z"), end: at("2026-03-09T04:00:00Z") });
    const fall = periodOf("day", at("2026-11-01T18:00:00Z"), "America/New_York");
    expect(fall.end - fall.start).toBe(25 * 3600);
  });
});
