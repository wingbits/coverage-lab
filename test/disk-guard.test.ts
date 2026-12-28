import { describe, expect, it } from "vitest";
import { DiskGuard, floorFor, marginFor } from "../src/stations/disk-guard.ts";

const GB = 1024 ** 3;
const MB = 1024 ** 2;

function guard(total: number, opts: { floorBytes?: number } = {}) {
  const state = { free: total / 2, fail: null as string | null, t: 1000 };
  const logs: string[] = [];
  const g = new DiskGuard("/unused", {
    ...opts,
    log: (m) => logs.push(m),
    now: () => state.t,
    read: () => {
      if (state.fail) throw new Error(state.fail);
      return { totalBytes: total, freeBytes: state.free };
    },
  });
  return { g, state, logs };
}

describe("DiskGuard", () => {
  it("keeps 1 GB or 5% of the drive free, whichever is larger", () => {
    expect(floorFor(16 * GB)).toBe(GB);
    expect(floorFor(200 * GB)).toBe(10 * GB);
    expect(marginFor(16 * GB)).toBe(256 * MB);
    expect(marginFor(500 * GB)).toBe(2 * GB);
  });

  it("stops below the floor and starts again only with room above it", () => {
    const { g, state, logs } = guard(32 * GB);
    expect(g.saving()).toBe(true);
    state.free = 1.5 * GB; // floor 1.6 GB
    g.check();
    expect(g.status()).toMatchObject({ stopped: true, since: 1000 });
    expect(logs.at(-1)).toMatch(/only 1\.5 GB free, under 1\.6 GB/);
    state.free = 1.7 * GB; // above the floor, under floor + 327 MB
    g.check();
    expect(g.saving()).toBe(false);
    state.free = 2 * GB;
    g.check();
    expect(g.saving()).toBe(true);
    expect(logs.at(-1)).toMatch(/free again/);
  });

  it("reads the drive again when asked after a few seconds, not on every write", () => {
    const { g, state } = guard(32 * GB);
    let reads = 0;
    const g2 = new DiskGuard("/unused", { now: () => state.t, read: () => (reads++, { totalBytes: 32 * GB, freeBytes: state.free }) });
    g2.saving();
    g2.saving();
    expect(reads).toBe(1);
    state.t += 11;
    g2.saving();
    expect(reads).toBe(2);
    expect(g.saving()).toBe(true);
  });

  it("uses MIN_FREE_MB when set", () => {
    const { g, state } = guard(32 * GB, { floorBytes: 20 * GB });
    state.free = 19 * GB;
    expect(g.saving()).toBe(false);
  });

  it("saves regardless when the drive can't be read, and says so once", () => {
    const { g, state, logs } = guard(32 * GB);
    state.fail = "not supported";
    expect(g.saving()).toBe(true);
    state.t += 20;
    g.saving();
    expect(logs.filter((l) => l.includes("can't read"))).toHaveLength(1);
    expect(g.status()).toBeNull();
  });
});
