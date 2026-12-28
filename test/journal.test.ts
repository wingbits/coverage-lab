import { appendFileSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Position, Presence } from "../src/collector/positions.ts";
import { LiveJournal } from "../src/server/journal.ts";
import { LiveState } from "../src/server/live.ts";

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** One simulated poll per second. */
function polls(from: number, to: number, seed = 7): { t: number; p: Position[]; q: Presence[] }[] {
  const rand = rng(seed);
  const out = [];
  for (let t = from; t < to; t++) {
    const p: Position[] = [];
    const n = Math.floor(rand() * 4);
    for (let k = 0; k < n; k++) {
      p.push({
        addr: 1 + Math.floor(rand() * 30),
        time: t,
        distKm: rand() * 400,
        bearing: rand() * 360,
        altFt: rand() < 0.1 ? null : Math.round(rand() * 40000),
        rssi: rand() < 0.1 ? null : -3 - rand() * 30,
      });
    }
    const q: Presence[] = [{ addr: 1, distKm: rand() * 400, bearing: rand() * 360, seconds: 1, messages: Math.floor(rand() * 10) }];
    out.push({ t, p, q });
  }
  return out;
}

const T0 = 1_800_000_000; // a 10-minute boundary

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "journal-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("LiveJournal", () => {
  it("gives back what was written, poll by poll", () => {
    const j = new LiveJournal(dir, { keepSeconds: 3600 });
    const data = polls(T0, T0 + 900);
    for (const d of data) j.append(d.t, d.p, d.q);
    j.flush(T0 + 900);

    const back = new LiveJournal(dir, { keepSeconds: 3600 }).load(T0 + 900);
    const withData = data.filter((d) => d.p.length + d.q.length > 0);
    expect(back.map((b) => b.t)).toEqual(withData.map((d) => d.t));
    // Every record, to within the journal's steps (distance, bearing and altitude rounded down): 20 m, 0.01°, 5 ft, 0.01 dB, 1 ms.
    back.forEach((r, i) => {
      const d = withData[i]!;
      expect(r.positions).toHaveLength(d.p.length);
      expect(r.presence).toHaveLength(d.q.length);
      r.positions.forEach((x, k) => {
        const p = d.p[k]!;
        expect(x.addr).toBe(p.addr);
        expect(x.time).toBe(d.t);
        expect(p.distKm - x.distKm).toBeGreaterThanOrEqual(0);
        expect(p.distKm - x.distKm).toBeLessThan(0.02);
        expect(p.bearing - x.bearing).toBeGreaterThanOrEqual(0);
        expect(p.bearing - x.bearing).toBeLessThan(0.01);
        // The same cell, always.
        expect([Math.floor(x.bearing / 5), Math.floor(x.distKm / 10)]).toEqual([Math.floor(p.bearing / 5), Math.floor(p.distKm / 10)]);
        if (p.altFt === null) expect(x.altFt).toBeNull();
        else expect(p.altFt - x.altFt!).toBeGreaterThanOrEqual(0), expect(p.altFt - x.altFt!).toBeLessThan(5);
        if (p.rssi === null) expect(x.rssi).toBeNull();
        else expect(Math.abs(x.rssi! - p.rssi)).toBeLessThanOrEqual(0.0051);
      });
      r.presence.forEach((x, k) => {
        const q = d.q[k]!;
        expect(x.addr).toBe(q.addr);
        expect(x.messages).toBe(q.messages);
        expect(Math.abs(x.seconds - q.seconds)).toBeLessThanOrEqual(0.0005);
      });
    });
    // Two 10-minute files.
    expect(readdirSync(dir).sort()).toEqual([`${T0}.bin`, `${T0 + 600}.bin`]);
  });

  it("keeps only the last hour", () => {
    const j = new LiveJournal(dir, { keepSeconds: 3600 });
    for (const d of polls(T0, T0 + 3 * 3600)) {
      j.append(d.t, d.p, d.q);
      if (d.t % 10 === 0) j.flush(d.t);
    }
    j.flush(T0 + 3 * 3600);
    // An hour plus the segment still partly inside it.
    expect(readdirSync(dir).length).toBeLessThanOrEqual(7);
    const back = j.load(T0 + 3 * 3600);
    expect(back[0]!.t).toBeGreaterThanOrEqual(T0 + 2 * 3600);
  });

  it("cuts off half a record left by a crash, and carries on appending", () => {
    const j = new LiveJournal(dir, { keepSeconds: 3600 });
    const data = polls(T0, T0 + 60);
    for (const d of data) j.append(d.t, d.p, d.q);
    j.flush(T0 + 60);
    const file = join(dir, `${T0}.bin`);
    const size = statSync(file).size;
    appendFileSync(file, Buffer.from([1, 2, 3, 4, 5]));

    const j2 = new LiveJournal(dir, { keepSeconds: 3600 });
    const n = j2.load(T0 + 60).length;
    expect(statSync(file).size).toBe(size);
    const more = polls(T0 + 60, T0 + 120, 9);
    for (const d of more) j2.append(d.t, d.p, d.q);
    j2.flush(T0 + 120);
    expect(j2.load(T0 + 120).length).toBe(n + more.filter((d) => d.p.length + d.q.length > 0).length);
  });
});

describe("LiveJournal upgrade", () => {
  it("rewrites version 1 files so they're read back and appended to as version 2", () => {
    const data = polls(T0, T0 + 120);
    // Written the way version 1 did: 29-byte records, each with the poll time.
    const v1 = (t: number, p: Position[], q: Presence[]) => {
      const b = Buffer.alloc((p.length + q.length) * 29);
      let o = 0;
      for (const x of p) {
        b.writeUInt8(1, o); b.writeDoubleLE(t, o + 1); b.writeUInt32LE(x.addr, o + 9); b.writeFloatLE(x.distKm, o + 13); b.writeFloatLE(x.bearing, o + 17);
        b.writeInt32LE(x.altFt === null ? -2147483648 : x.altFt, o + 21); b.writeFloatLE(x.rssi === null ? Number.NaN : x.rssi, o + 25); o += 29;
      }
      for (const x of q) {
        b.writeUInt8(2, o); b.writeDoubleLE(t, o + 1); b.writeUInt32LE(x.addr, o + 9); b.writeFloatLE(x.distKm, o + 13); b.writeFloatLE(x.bearing, o + 17);
        b.writeFloatLE(x.seconds, o + 21); b.writeUInt32LE(x.messages, o + 25); o += 29;
      }
      return b;
    };
    const head = Buffer.alloc(8);
    head.writeUInt32LE(0x4a4c4257, 0);
    head.writeUInt32LE(1, 4);
    appendFileSync(join(dir, `${T0}.bin`), Buffer.concat([head, ...data.map((d) => v1(d.t, d.p, d.q))]));
    const oldSize = statSync(join(dir, `${T0}.bin`)).size;

    const j = new LiveJournal(dir, { keepSeconds: 3600 });
    expect(statSync(join(dir, `${T0}.bin`)).size).toBeLessThan(oldSize * 0.6);
    const more = polls(T0 + 120, T0 + 180, 11);
    for (const d of more) j.append(d.t, d.p, d.q);
    j.flush(T0 + 180);
    const back = j.load(T0 + 180);
    const withData = [...data, ...more].filter((d) => d.p.length + d.q.length > 0);
    expect(back.map((b) => b.t)).toEqual(withData.map((d) => d.t));
    expect(back.map((b) => b.positions.length)).toEqual(withData.map((d) => d.p.length));
  });
});

describe("LiveState restore", () => {
  it("after a restart shows the same windows as if it had never stopped, apart from the stop itself", () => {
    const data = polls(T0, T0 + 4000);
    const stopAt = T0 + 3000;
    const restartAt = T0 + 3030;

    // Never stopped, but with nothing received while the other one was down.
    const steady = new LiveState();
    for (const d of data) if (d.t < stopAt || d.t >= restartAt) steady.addPositions(d.t, d.p, d.q);

    const j = new LiveJournal(dir, { keepSeconds: 3600 });
    const before = new LiveState();
    for (const d of data.filter((d) => d.t < stopAt)) {
      before.addPositions(d.t, d.p, d.q);
      j.append(d.t, d.p, d.q);
    }
    j.flush(stopAt);

    const after = new LiveState();
    after.restore(new LiveJournal(dir, { keepSeconds: 3600 }).load(restartAt));
    for (const d of data.filter((d) => d.t >= restartAt)) after.addPositions(d.t, d.p, d.q);

    const now = T0 + 3999;
    for (const w of [600, 1800, 3600]) {
      const a = after.snapshot(now, w);
      const b = steady.snapshot(now, w);
      expect(a.window.positions).toBe(b.window.positions);
      expect(a.window.uniqueAircraft).toBe(b.window.uniqueAircraft);
      // Every position lands in the same cell; the journal keeps distances to 20 m (rounded down), so reach can be that much less.
      expect(a.window.reach).toHaveLength(b.window.reach.length);
      a.window.reach.forEach((r, i) => {
        const s = b.window.reach[i]!;
        expect([r.slice, r.band, r.positions]).toEqual([s.slice, s.band, s.positions]);
        expect(s.maxKm - r.maxKm).toBeGreaterThanOrEqual(0);
        expect(s.maxKm - r.maxKm).toBeLessThan(0.02);
        expect(Math.abs(r.p995Km - s.p995Km)).toBeLessThan(0.02);
      });
      expect(a.window.cells.map((c) => [c.slice, c.ring, c.positions, c.bandPositions])).toEqual(b.window.cells.map((c) => [c.slice, c.ring, c.positions, c.bandPositions]));
      expect(a.filledSeconds).toBe(w);
    }
    const lastBefore = data.filter((d) => d.t < stopAt && d.p.length + d.q.length > 0).at(-1)!.t;
    const firstAfter = data.find((d) => d.t >= restartAt)!.t;
    expect(after.snapshot(now, 3600).gap).toEqual({ from: lastBefore, to: firstAfter });
    // The stop is more than 10 minutes back, so the 10-minute window doesn't mention it.
    expect(after.snapshot(now, 600).gap).toBeNull();
  });

  it("restarted while paused, the gap stays a pause after resuming", () => {
    const pauseAt = T0 + 1000;
    const resumeAt = T0 + 1600;
    const j = new LiveJournal(dir, { keepSeconds: 3600 });
    for (const d of polls(T0, pauseAt)) j.append(d.t, d.p, d.q);
    j.flush(pauseAt);

    const live = new LiveState();
    live.restore(new LiveJournal(dir, { keepSeconds: 3600 }).load(T0 + 1300));
    live.setPaused();
    live.resumed(pauseAt, resumeAt);
    for (const d of polls(resumeAt, resumeAt + 60)) live.addPositions(d.t, d.p, d.q);
    expect(live.snapshot(resumeAt + 60, 3600).gap).toEqual({ from: pauseAt, to: resumeAt, paused: true });
  });
});
