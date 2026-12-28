// The Timeline's tick marks, in a zone with daylight saving.
process.env.TZ = "America/New_York";
import { describe, expect, it } from "vitest";
import { ticks } from "../web/src/time.ts";

const at = (iso: string) => Date.parse(iso) / 1000;

describe("ticks", () => {
  it("stay on round local hours across the end of daylight saving", () => {
    // US daylight saving ends on Sun 1 Nov 2026 at 2:00 local.
    const view = { from: at("2026-10-31T12:00:00-04:00"), to: at("2026-11-02T12:00:00-05:00") };
    const { step, list } = ticks(view, 800);
    expect(step).toBe(6 * 3600);
    const hours = list.map((x) => new Date(x.t * 1000).getHours());
    expect(new Set(hours)).toEqual(new Set([0, 6, 12, 18]));
    // Both midnights are there, and marked.
    expect(list.filter((x) => x.major)).toHaveLength(2);
  });

  it("stay on round local hours across the start of daylight saving", () => {
    // Starts on Sun 8 Mar 2026 at 2:00 local.
    const view = { from: at("2026-03-07T00:00:00-05:00"), to: at("2026-03-09T00:00:00-04:00") };
    const { list } = ticks(view, 1600);
    const hours = new Set(list.map((x) => new Date(x.t * 1000).getHours() % 3));
    expect(hours).toEqual(new Set([0]));
    expect(list.filter((x) => x.major).length).toBeGreaterThanOrEqual(2);
  });

  it("marks local midnights with day steps, and 10-minute steps on round minutes", () => {
    const week = ticks({ from: at("2026-10-28T00:00:00-04:00"), to: at("2026-11-04T00:00:00-05:00") }, 600);
    expect(week.step).toBeGreaterThanOrEqual(86400);
    for (const x of week.list) expect(new Date(x.t * 1000).getHours()).toBe(0);
    const hour = ticks({ from: at("2026-11-01T01:00:00-04:00"), to: at("2026-11-01T02:30:00-05:00") }, 1000);
    for (const x of hour.list) expect(new Date(x.t * 1000).getMinutes() % 10).toBe(0);
  });
});
