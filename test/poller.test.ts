import { describe, expect, it } from "vitest";
import type { Collector } from "../src/collector/collector.ts";
import type { AircraftFeed } from "../src/collector/feed.ts";
import { Poller } from "../src/service/poller.ts";
import type { FeedReader } from "../src/service/reader.ts";

describe("Poller", () => {
  it("counts only the receiver's failures as failed polls, not trouble saving what it sent", async () => {
    const calls: string[] = [];
    const statuses: boolean[] = [];
    const logs: string[] = [];
    let receiverDown = false;
    const reader = {
      refreshReceiver: async () => {},
      aircraft: async (t: number): Promise<AircraftFeed> => {
        if (receiverDown) throw new Error("connection refused");
        return { now: t, messages: 1, aircraft: [] };
      },
      stats: async () => ({ now: 0 }),
    } as unknown as FeedReader;
    const collector = {
      aircraftPoll: () => {
        calls.push("poll");
        throw new Error("database or disk is full");
      },
      pollFailed: () => calls.push("failed"),
      statsPoll: () => {
        throw new Error("database or disk is full");
      },
    } as unknown as Collector;
    const poller = new Poller(reader, collector, { onStatus: (_t, ok) => statuses.push(ok), log: (m) => logs.push(m), now: () => 1000 });
    await poller.tick();
    expect(calls).toEqual(["poll"]);
    expect(statuses).toEqual([true]);
    expect(logs).toEqual(["couldn't count a poll: database or disk is full", "couldn't count the receiver stats: database or disk is full"]);
    receiverDown = true;
    await poller.tick();
    expect(calls).toEqual(["poll", "failed"]);
    expect(statuses).toEqual([true, false]);
  });
});
