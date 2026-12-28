import { describe, expect, it } from "vitest";
import type { PeriodSnapshot } from "../src/collector/accumulator.ts";
import { Collector, type AutoMarker, type CollectorSink, type Uptime } from "../src/collector/collector.ts";
import type { StatsMinute } from "../src/collector/feed.ts";
import type { Tier } from "../src/collector/periods.ts";
import { ac, feed } from "./helpers.ts";

class Recorder implements CollectorSink {
  periods: { tier: Tier; snapshot: PeriodSnapshot; uptime?: Uptime }[] = [];
  markers: AutoMarker[] = [];
  stats = 0;
  lastStats: StatsMinute | undefined;
  periodClosed(tier: Tier, snapshot: PeriodSnapshot, uptime?: Uptime) {
    this.periods.push({ tier, snapshot, uptime });
  }
  statsMinute(_t: number, s: StatsMinute) {
    this.stats++;
    this.lastStats = s;
  }
  marker(m: AutoMarker) {
    this.markers.push(m);
  }
}

const T0 = Date.parse("2026-06-01T12:00:00Z") / 1000;

describe("Collector", () => {
  it("closes a block when time passes its end, with uptime", () => {
    const r = new Recorder();
    const c = new Collector(r, { timeZone: "UTC" });
    c.aircraftPoll(T0 + 1, feed(T0 + 1, [ac("abc123", { seen_pos: 0.5 })]));
    c.pollFailed(T0 + 2, "timeout");
    c.aircraftPoll(T0 + 3, feed(T0 + 3, [ac("abc123", { seen_pos: 0.2 })]));
    expect(r.periods).toHaveLength(0);

    c.aircraftPoll(T0 + 601, feed(T0 + 601, []));
    expect(r.periods).toHaveLength(1);
    const [{ tier, snapshot, uptime }] = r.periods as [(typeof r.periods)[0]];
    expect(tier).toBe("block");
    expect(snapshot.start).toBe(T0);
    expect(snapshot.positions).toBe(2);
    expect(snapshot.uniqueAircraft).toBe(1);
    expect(uptime).toEqual({ pollsOk: 2, pollsFailed: 1 });

    c.flush();
    expect(r.periods.map((p) => p.tier)).toEqual(["block", "block", "hour", "day"]);
    // The hour saw both positions too.
    expect(r.periods[2]!.snapshot.positions).toBe(2);
  });

  it("marks gain changes, but not the first gain it sees", () => {
    const r = new Recorder();
    const c = new Collector(r, { timeZone: "UTC" });
    c.statsPoll(T0, { now: T0, gainDb: 42.1 });
    c.statsPoll(T0 + 60, { now: T0 + 60, gainDb: 42.1 });
    c.statsPoll(T0 + 120, { now: T0 + 120, gainDb: 49.6 });
    expect(r.stats).toBe(3);
    expect(r.markers).toEqual([{ kind: "gain", time: T0 + 120, fromDb: 42.1, toDb: 49.6 }]);
  });

  it("counts aircraft with a position itself when stats.json doesn't (dump1090-fa)", () => {
    const r = new Recorder();
    const c = new Collector(r, { timeZone: "UTC" });
    c.aircraftPoll(T0, feed(T0, [ac("abc123", { seen_pos: 1 }), ac("abc124", { seen_pos: 90 }), ac("abc125", { r_dst: undefined, seen_pos: undefined })]));
    c.statsPoll(T0 + 1, { now: T0 + 1 });
    expect(r.lastStats?.aircraftWithPos).toBe(1);
    // readsb's own count wins.
    c.statsPoll(T0 + 2, { now: T0 + 2, aircraftWithPos: 7 });
    expect(r.lastStats?.aircraftWithPos).toBe(7);
    // Not a stale count after the feed fails.
    c.pollFailed(T0 + 3, "timeout");
    c.statsPoll(T0 + 4, { now: T0 + 4 });
    expect(r.lastStats?.aircraftWithPos).toBeUndefined();
  });

  it("marks a readsb restart when the message counter goes down", () => {
    const r = new Recorder();
    const c = new Collector(r, { timeZone: "UTC" });
    c.aircraftPoll(T0, feed(T0, [], 5000));
    c.aircraftPoll(T0 + 1, feed(T0 + 1, [], 5100));
    c.aircraftPoll(T0 + 2, feed(T0 + 2, [], 12));
    expect(r.markers).toEqual([{ kind: "restart", time: T0 + 2 }]);
  });

  it("doesn't take binCraft's wrapping message total for a restart, and reads restarts from stats.json", () => {
    const r = new Recorder();
    const c = new Collector(r, { timeZone: "UTC" });
    const bin = (t: number, messages: number) => ({ ...feed(t, [], messages), messagesTotalUnreliable: true });
    c.statsPoll(T0, { now: T0, startedAt: T0 - 86400 });
    c.aircraftPoll(T0, bin(T0, 2 ** 32 - 100));
    c.aircraftPoll(T0 + 1, bin(T0 + 1, 400)); // wrapped
    expect(r.markers).toEqual([]);
    c.statsPoll(T0 + 60, { now: T0 + 60, startedAt: T0 - 86400 });
    expect(r.markers).toEqual([]);
    // readsb restarted: a new start time.
    c.statsPoll(T0 + 120, { now: T0 + 120, startedAt: T0 + 100 });
    expect(r.markers).toEqual([{ kind: "restart", time: T0 + 120 }]);
  });

  it("marks one restart when both the message total and stats.json show it", () => {
    const r = new Recorder();
    const c = new Collector(r, { timeZone: "UTC" });
    c.statsPoll(T0, { now: T0, startedAt: T0 - 86400 });
    c.aircraftPoll(T0, feed(T0, [], 5000));
    c.aircraftPoll(T0 + 2, feed(T0 + 2, [], 12));
    c.statsPoll(T0 + 60, { now: T0 + 60, startedAt: T0 + 1 });
    expect(r.markers).toEqual([{ kind: "restart", time: T0 + 2 }]);
  });

  it("marks the feed down after 30 s of failures, and up when it returns", () => {
    const r = new Recorder();
    const c = new Collector(r, { timeZone: "UTC" });
    c.aircraftPoll(T0, feed(T0, []));
    for (let s = 1; s <= 10; s++) c.pollFailed(T0 + s, "timeout");
    c.aircraftPoll(T0 + 11, feed(T0 + 11, []));
    expect(r.markers).toEqual([]); // a 10 s blip isn't marked

    for (let s = 20; s <= 60; s++) c.pollFailed(T0 + s, "connection refused");
    c.aircraftPoll(T0 + 61, feed(T0 + 61, []));
    expect(r.markers).toEqual([
      { kind: "feed_down", time: T0 + 20, reason: "connection refused" },
      { kind: "feed_up", time: T0 + 61, downSeconds: 41 },
    ]);
  });

  it("forgets an outage on a pause or address change: no feed back after the whole pause, no feed down dated before it", () => {
    const r = new Recorder();
    const c = new Collector(r, { timeZone: "UTC" });
    c.aircraftPoll(T0, feed(T0, []));
    // Down and marked, then paused for 3 days.
    for (let s = 1; s <= 40; s++) c.pollFailed(T0 + s, "timeout");
    expect(r.markers).toEqual([{ kind: "feed_down", time: T0 + 1, reason: "timeout" }]);
    c.resetFeedState();
    c.aircraftPoll(T0 + 3 * 86400, feed(T0 + 3 * 86400, []));
    expect(r.markers).toHaveLength(1);

    // Failing but not yet marked, then paused: failures after resuming are counted afresh.
    for (let s = 1; s <= 20; s++) c.pollFailed(T0 + 3 * 86400 + s, "timeout");
    c.resetFeedState();
    const back = T0 + 4 * 86400;
    for (let s = 0; s <= 10; s++) c.pollFailed(back + s, "refused");
    expect(r.markers).toHaveLength(1); // 10 s of failures, not a day
    for (let s = 11; s <= 30; s++) c.pollFailed(back + s, "refused");
    expect(r.markers.at(-1)).toEqual({ kind: "feed_down", time: back, reason: "refused" });
  });
});
