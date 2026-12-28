import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { createAppServer } from "../src/server/http.ts";
import type { Stations } from "../src/stations/manager.ts";
import { DiskGuard } from "../src/stations/disk-guard.ts";
import { Registry } from "../src/stations/registry.ts";
import { Store } from "../src/store/db.ts";
import { GREENWICH, makeStations } from "./helpers.ts";

// Stand-in receivers. A and B sit at the same site (a few metres apart, as two
// receivers on one roof would), so only their decoder start times tell them apart.
// /a-tailscale/ is receiver A again under another address.
const receiver = (startedAt: number, pos = GREENWICH) => ({
  "receiver.json": { version: "readsb test build", readsb: true, refresh: 1000, ...pos },
  "aircraft.json": () => ({ now: Date.now() / 1000, messages: 1000, aircraft: [{ hex: "abc123", lat: 51.9, lon: 0, seen_pos: 0.1, type: "adsb_icao" }] }),
  "stats.json": () => ({ now: Date.now() / 1000, gain_db: 43.9, total: { start: startedAt, end: Date.now() / 1000 } }),
});
const sites: Record<string, Record<string, unknown>> = {
  a: receiver(1_790_000_000.1),
  "a-tailscale": receiver(1_790_000_000.1),
  b: receiver(1_796_000_000.7, { lat: GREENWICH.lat + 0.00003, lon: GREENWICH.lon }),
  c: receiver(1_799_000_000.3),
};

let feedServer: Server;
let feedHost: string;
beforeAll(async () => {
  feedServer = createServer((req, res) => {
    const [, site, file] = (req.url ?? "").split("/");
    const body = sites[site ?? ""]?.[file ?? ""];
    if (body === undefined) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.end(JSON.stringify(typeof body === "function" ? body() : body));
  });
  await new Promise<void>((r) => feedServer.listen(0, "127.0.0.1", r));
  feedHost = `127.0.0.1:${(feedServer.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => feedServer.close(() => r())));

const addr = (site: string) => `http://${feedHost}/${site}/`;

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

async function setup(...args: Parameters<typeof makeStations>) {
  const made = await makeStations(...args);
  const server = createAppServer({ stations: made.stations, webDir: "/nonexistent" });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanup.push(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await made.stations.close();
    rmSync(made.dir, { recursive: true, force: true });
  });
  const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", origin: base, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> };
  };
  return { ...made, api, base };
}

async function until(check: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

// A station's first feed shares its id.
const feedOf = (stations: Stations, id: string) => stations.feed(id)!;
const state = (stations: Stations, id: string) => feedOf(stations, id).status().state;

describe("stations", () => {
  it("starts with none, and says so instead of failing", async () => {
    const { api } = await setup();
    expect((await api("GET", "/api/stations")).body).toMatchObject({ locked: false, stations: [] });
    expect(await api("GET", "/api/live")).toEqual({ status: 404, body: { error: "no stations yet", noStations: true } });
  });

  it("tests an address without saying where the receiver is", async () => {
    const { api } = await setup();
    const r = await api("POST", "/api/stations/test", { address: addr("a") });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, check: { software: "readsb", receiverPosition: "exact" } });
    expect(JSON.stringify(r.body)).not.toMatch(/startedAt|51\.47|"lat"/);
    const bad = await api("POST", "/api/stations/test", { address: "not a host" });
    expect(bad.body).toMatchObject({ ok: false, hints: [expect.stringMatching(/doesn't look like/)] });
  });

  it("adds a station, starts recording it, and serves its data by id", async () => {
    const { api, stations } = await setup();
    const r = await api("POST", "/api/stations", { name: "  Roof  ", address: addr("a") });
    expect(r.status).toBe(201);
    // Found when tested, so it's recording by the time the page hears back.
    expect(r.body).toMatchObject({ name: "Roof", pinned: false, feeds: [{ type: "adsb", state: "recording" }] });
    const id = r.body.id as string;
    expect(r.body.feeds[0].id).toBe(id);
    await until(() => state(stations, id) === "recording" && feedOf(stations, id).status().feed.ok);
    const s = feedOf(stations, id).status();
    expect(s).toMatchObject({ software: "readsb", format: "json", location: `${addr("a")}data/`.replace("/data/", "/") });
    expect((await api("GET", `/api/live?station=${id}`)).status).toBe(200);
    expect((await api("GET", `/api/live?station=${id}&feed=adsb`)).status).toBe(200);
    expect(await api("GET", `/api/live?station=${id}&feed=vdl2`)).toEqual({ status: 404, body: { error: "no such feed" } });
    expect((await api("GET", "/api/live?station=zzzzzzzz")).status).toBe(404);
    expect((await api("POST", "/api/stations", { name: "roof", address: addr("b") })).body.error).toMatch(/already a station called/);
  });

  it("spots the same receiver under a second address, but not a neighbour a few metres away", async () => {
    const { api } = await setup();
    await api("POST", "/api/stations", { name: "Roof", address: addr("a") });
    const dup = await api("POST", "/api/stations", { name: "Roof via Tailscale", address: addr("a-tailscale") });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ error: "This looks like Roof, already added", test: { duplicateOf: { name: "Roof" } } });
    expect((await api("POST", "/api/stations", { name: "Roof via Tailscale", address: addr("a-tailscale"), allowDuplicate: true })).status).toBe(201);
    expect((await api("POST", "/api/stations", { name: "Mast", address: addr("b") })).status).toBe(201);
  });

  it("won't add an address with no receiver, and says why", async () => {
    const { api } = await setup();
    const r = await api("POST", "/api/stations", { name: "Nowhere", address: addr("nothing") });
    expect(r.status).toBe(422);
    expect(r.body.test.tried.length).toBeGreaterThan(0);
  });

  it("pauses and resumes, with markers, and remembers a pause across restarts", async () => {
    const { api, stations, dir } = await setup();
    const id = (await api("POST", "/api/stations", { name: "Roof", address: addr("a") })).body.id as string;
    await until(() => feedOf(stations, id).status().feed.ok);
    const p = await api("POST", `/api/stations/${id}/feeds/adsb/pause`, {});
    expect(p.body.feeds[0]).toMatchObject({ state: "paused", aircraft: 0, feed: { ok: false } });
    expect(JSON.parse(readFileSync(join(dir, "stations.json"), "utf8")).stations[0].feeds[0]).toMatchObject({ recording: false, pausedAt: expect.any(Number) });
    expect((await api("GET", `/api/live?station=${id}`)).body.feed).toMatchObject({ paused: true });

    const r = await api("POST", `/api/stations/${id}/feeds/adsb/resume`, {});
    expect(r.body.feeds[0].state).toBe("recording");
    await until(() => feedOf(stations, id).status().feed.ok);
    const kinds = feedOf(stations, id).store.listMarkers().map((m) => [m.kind, m.label]);
    expect(kinds).toEqual([
      ["resumed", expect.stringMatching(/^recording resumed after \d+ s$/)],
      ["paused", "recording paused"],
    ]);
    const live = (await api("GET", `/api/live?station=${id}&window=600`)).body;
    expect(live.gap).toMatchObject({ paused: true });
  });

  it("stops saving history when the drive is nearly full, says so, and starts again by itself", async () => {
    const GB = 1024 ** 3;
    let free = 50 * GB;
    const guard = new DiskGuard("/unused", { read: () => ({ totalBytes: 100 * GB, freeBytes: free }) });
    const { api, stations } = await setup([], { diskGuard: guard });
    expect((await api("GET", "/api/stations")).body.saving).toMatchObject({ stopped: false, floorBytes: 5 * GB });
    const id = (await api("POST", "/api/stations", { name: "Roof", address: addr("a") })).body.id as string;
    await until(() => feedOf(stations, id).status().feed.ok);
    const feed = feedOf(stations, id);

    free = 4 * GB;
    guard.check();
    expect((await api("GET", "/api/stations")).body.saving).toMatchObject({ stopped: true, since: expect.any(Number), freeBytes: 4 * GB });
    // Pausing saves the open periods: not now.
    await api("POST", `/api/stations/${id}/feeds/adsb/pause`, {});
    expect(feed.store.loadCheckpoint()).toBeNull();
    // Noticed by the pause or by a poll just before it.
    expect(feed.store.listMarkers().map((m) => m.kind).sort()).toEqual(["history_stopped", "paused"]);
    // Live still answers.
    expect((await api("GET", `/api/live?station=${id}`)).status).toBe(200);

    // A little room isn't enough to start again (it would flip on and off)...
    free = 5.1 * GB;
    guard.check();
    expect(guard.saving()).toBe(false);
    // ...room above the floor and its margin is.
    free = 7 * GB;
    guard.check();
    await api("POST", `/api/stations/${id}/feeds/adsb/resume`, {});
    await until(() => feedOf(stations, id).status().feed.ok);
    await api("POST", `/api/stations/${id}/feeds/adsb/pause`, {});
    expect(feed.store.loadCheckpoint()).not.toBeNull();
    // "Saved again" is written by whichever write comes first after the room is back: the order varies.
    const marks = feed.store.listMarkers().map((m) => [m.kind, m.label]);
    expect(marks).toHaveLength(5);
    expect(marks).toEqual(expect.arrayContaining([
      ["history_saved", expect.stringMatching(/^history saved again after \d+ s$/)],
      ["paused", "recording paused"],
      ["resumed", expect.any(String)],
      ["history_stopped", "history not saved: drive nearly full"],
      ["paused", "recording paused"],
    ]));
    expect((await api("GET", "/api/stations")).body.saving.stopped).toBe(false);
  });

  it("after a restart, carries on a stretch of not saving: no second start, and an end once there's room", async () => {
    const GB = 1024 ** 3;
    let free = 1 * GB;
    const guard = () => new DiskGuard("/unused", { read: () => ({ totalBytes: 100 * GB, freeBytes: free }) });
    const first = await setup([], { diskGuard: guard() });
    const id = (await first.api("POST", "/api/stations", { name: "Roof", address: addr("a") })).body.id as string;
    await first.api("POST", `/api/stations/${id}/feeds/adsb/pause`, {});
    await first.stations.close();

    // The same folder, opened again: still full, then room again.
    const kinds = () => {
      const db = new Database(join(first.dir, "stations", id, "coverage-lab.sqlite"), { readonly: true });
      const k = (db.prepare("SELECT kind FROM markers ORDER BY kind").all() as { kind: string }[]).map((r) => r.kind);
      db.close();
      return k;
    };
    const { Stations: Manager } = await import("../src/stations/manager.ts");
    const again = new Manager({ dataDir: first.dir, timeZone: "UTC", liveJournal: false, lockSettings: false, env: [], log: () => {}, diskGuard: guard() });
    again.start();
    await again.close(); // closing saves the checkpoint: a write, which would start a second stretch
    expect(kinds()).toEqual(["history_stopped", "paused"]);
    free = 50 * GB;
    const third = new Manager({ dataDir: first.dir, timeZone: "UTC", liveJournal: false, lockSettings: false, env: [], log: () => {}, diskGuard: guard() });
    third.start();
    await third.close(); // closing saves the checkpoint: a write, so it notices
    expect(kinds()).toEqual(["history_saved", "history_stopped", "paused"]);
  });

  it("says when history can't be saved, keeps the last checkpoint meanwhile, and clears once it can", async () => {
    const { api, stations } = await setup();
    const id = (await api("POST", "/api/stations", { name: "Roof", address: addr("a") })).body.id as string;
    await until(() => feedOf(stations, id).status().feed.ok);
    const feed = feedOf(stations, id);
    await api("POST", `/api/stations/${id}/feeds/adsb/pause`, {});
    const before = feed.store.loadCheckpoint();
    expect(before).not.toBeNull();
    // The database refuses writes, as with a full disk.
    feed.store.db.exec("CREATE TRIGGER full BEFORE INSERT ON markers BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;");
    feed.store.db.exec("CREATE TRIGGER full2 BEFORE INSERT ON checkpoint_parts BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;");
    feed.store.db.exec("CREATE TRIGGER full3 BEFORE UPDATE ON checkpoint_parts BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;");
    await api("POST", `/api/stations/${id}/feeds/adsb/resume`, {});
    await until(() => feed.status().feed.ok);
    await api("POST", `/api/stations/${id}/feeds/adsb/pause`, {});
    const row = (await api("GET", "/api/stations")).body.stations[0].feeds[0];
    expect(row.saveError).toMatchObject({ since: expect.any(Number), message: "database or disk is full" });
    expect(feed.store.loadCheckpoint()).toEqual(before);
    feed.store.db.exec("DROP TRIGGER full; DROP TRIGGER full2; DROP TRIGGER full3");
    await api("POST", `/api/stations/${id}/feeds/adsb/resume`, {});
    await until(() => feed.status().feed.ok);
    await api("POST", `/api/stations/${id}/feeds/adsb/pause`, {});
    expect((await api("GET", "/api/stations")).body.stations[0].feeds[0].saveError).toBeUndefined();
    expect(feed.store.loadCheckpoint()!.time).toBeGreaterThan(before!.time);
  });

  it("gives the aircraft in view only when asked for, and never with SHOW_AIRCRAFT off", async () => {
    for (const showAircraft of [true, false]) {
      const { api, stations } = await setup([], { showAircraft });
      expect((await api("GET", "/api/stations")).body.showAircraft).toBe(showAircraft);
      const id = (await api("POST", "/api/stations", { name: "Roof", address: addr("a") })).body.id as string;
      await until(() => feedOf(stations, id).live.aircraftNow > 0);
      const plain = (await api("GET", `/api/live?station=${id}`)).body;
      expect(plain.aircraftCount).toBe(1);
      expect(plain).not.toHaveProperty("aircraft");
      const asked = (await api("GET", `/api/live?station=${id}&aircraft=1`)).body;
      expect(asked.aircraftCount).toBe(1);
      if (showAircraft) expect(asked.aircraft).toMatchObject([{ hex: "abc123" }]);
      else {
        expect(asked).not.toHaveProperty("aircraft");
        expect(JSON.stringify(asked)).not.toContain("abc123");
      }
    }
  });

  it("keeps a station paused after a restart, without polling it", async () => {
    const { stations, dir } = await makeStations([{ id: "bbbbbbbb", name: "Barn", address: "http://192.0.2.10/", recording: false }]);
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    expect(stations.feed("bbbbbbbb")!.status()).toMatchObject({ state: "paused", search: undefined });
    await stations.close();
  });

  it("changes an address and carries on, unless it's another station's receiver", async () => {
    const { api, stations } = await setup();
    const id = (await api("POST", "/api/stations", { name: "Roof", address: addr("a") })).body.id as string;
    await api("POST", "/api/stations", { name: "Mast", address: addr("b") });
    // The same receiver at another address.
    const feedPath = `/api/stations/${id}/feeds/adsb`;
    let r = await api("PATCH", feedPath, { address: addr("a-tailscale") });
    expect(r.status).toBe(200);
    expect(r.body.feeds[0].address).toBe(addr("a-tailscale"));
    // And it's polling the new address, not still the old one.
    expect(feedOf(stations, id).status().location).toContain("/a-tailscale/");
    // Another station's receiver: refused.
    r = await api("PATCH", feedPath, { address: addr("b") });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/That's Mast/);
    // A receiver that restarted since (a power cut and a new DHCP lease): just carries on.
    r = await api("PATCH", feedPath, { address: addr("c") });
    expect(r.status).toBe(200);
    expect(r.body.feeds[0]).toMatchObject({ address: addr("c") });
    expect(feedOf(stations, id).status().location).toContain("/c/");
    await until(() => feedOf(stations, id).status().feed.ok);
    // The name is the station's; the address is the feed's.
    r = await api("PATCH", `/api/stations/${id}`, { name: "Roof 2" });
    expect(r.body).toMatchObject({ name: "Roof 2" });
    expect((await api("PATCH", `/api/stations/${id}`, { address: addr("a") })).status).toBe(400);
  });

  it("removes a station and its data", async () => {
    const { api, dir, stations } = await setup();
    const id = (await api("POST", "/api/stations", { name: "Roof", address: addr("a") })).body.id as string;
    await until(() => feedOf(stations, id).status().feed.ok);
    expect(existsSync(join(dir, "stations", id))).toBe(true);
    const listed = (await api("GET", "/api/stations")).body.stations[0];
    expect(listed.feeds[0].diskBytes).toBeGreaterThan(0);
    const r = await api("DELETE", `/api/stations/${id}`);
    expect(r.body.freedBytes).toBeGreaterThan(0);
    expect(existsSync(join(dir, "stations", id))).toBe(false);
    expect((await api("GET", "/api/stations")).body.stations).toEqual([]);
  });

  it("refuses changes from other sites", async () => {
    const { api } = await setup();
    const r = await api("POST", "/api/stations", { name: "Roof", address: addr("a") }, { origin: "http://evil.example" });
    expect(r.status).toBe(403);
    const t = await api("POST", "/api/stations/test", { address: addr("a") }, { origin: "http://evil.example" });
    expect(t.status).toBe(403);
  });

  it("with LOCK_SETTINGS, lists stations but changes nothing", async () => {
    const { api } = await setup([{ id: "cccccccc", name: "Roof" }], { lockSettings: true });
    expect((await api("GET", "/api/stations")).body).toMatchObject({ locked: true, stations: [{ name: "Roof" }] });
    for (const [m, p, b] of [
      ["POST", "/api/stations/test", { address: addr("a") }],
      ["POST", "/api/stations", { name: "X", address: addr("a") }],
      ["POST", "/api/stations/cccccccc/feeds/adsb/resume", {}],
      ["PATCH", "/api/stations/cccccccc/feeds/adsb", { address: addr("a") }],
      ["PATCH", "/api/stations/cccccccc", { name: "Y" }],
      ["DELETE", "/api/stations/cccccccc", undefined],
      ["DELETE", "/api/stations/backups", { confirm: "DELETE" }],
    ] as const) {
      expect((await api(m, p, b)).status, `${m} ${p}`).toBe(403);
    }
  });

  it("pins stations from the environment: they can be paused but not readdressed or removed", async () => {
    const { api, stations } = await setup([], {
      env: [
        { key: "FEED", name: "Station", type: "adsb", address: addr("a") },
        { key: "FEEDS:Mast", name: "Mast", type: "adsb", address: addr("b") },
      ],
    });
    const [s, mast] = stations.statuses();
    expect(s).toMatchObject({ name: "Station", pinned: true, pinnedBy: "FEED", feeds: [{ pinned: true }] });
    // FEED gives only an address, so its station can be named on the page.
    expect((await api("PATCH", `/api/stations/${s!.id}`, { name: "Roof" })).body).toMatchObject({ name: "Roof" });
    expect((await api("PATCH", `/api/stations/${s!.id}/feeds/adsb`, { address: addr("c") })).status).toBe(403);
    expect((await api("PATCH", `/api/stations/${mast!.id}`, { name: "Pole" })).status).toBe(403);
    expect((await api("DELETE", `/api/stations/${s!.id}`)).status).toBe(403);
    expect((await api("DELETE", `/api/stations/${s!.id}/feeds/adsb`)).status).toBe(403);
    expect((await api("POST", `/api/stations/${s!.id}/feeds/adsb/pause`, {})).body.feeds[0].state).toBe("paused");
  });

  it("allows one feed of each type per station: the device has one signing identity", async () => {
    const { api } = await setup();
    const id = (await api("POST", "/api/stations", { name: "Roof", address: addr("a") })).body.id as string;
    const again = await api("POST", `/api/stations/${id}/feeds`, { type: "adsb", address: addr("b") });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/already has an ADS-B feed/);
    // Types this version can't read are refused, not stored.
    expect((await api("POST", `/api/stations/${id}/feeds`, { type: "vdl2", address: addr("b") })).status).toBe(400);
    expect((await api("POST", "/api/stations", { name: "Boat", type: "vdl2", address: addr("b") })).status).toBe(400);
    // The last feed goes with the station, never on its own.
    expect((await api("DELETE", `/api/stations/${id}/feeds/adsb`)).status).toBe(409);
    expect((await api("DELETE", `/api/stations/${id}/feeds/vdl2`)).status).toBe(404);
    expect((await api("GET", "/api/stations")).body.stations[0].feeds).toHaveLength(1);
  });
});

describe("address tests from the page", () => {
  it("refuse addresses with control characters", async () => {
    const { stations: st, dir: d } = await makeStations([]);
    try {
      await expect(st.pageTest("192.0.2.10\nfake log line")).rejects.toMatchObject({ status: 400 });
      await expect(st.add({ name: "Roof", address: "/run/readsb\u0000" })).rejects.toMatchObject({ status: 400 });
    } finally {
      await st.close();
      rmSync(d, { recursive: true, force: true });
    }
    const saved = { FEED: process.env.FEED, FEEDS: process.env.FEEDS };
    try {
      delete process.env.FEEDS;
      process.env.FEED = "192.0.2.10\r\nx";
      expect(() => loadConfig("/nonexistent.env")).toThrow(/control characters/);
      delete process.env.FEED;
      process.env.FEEDS = "Roof@192.0.2.10\u0007";
      expect(() => loadConfig("/nonexistent.env")).toThrow(/control characters/);
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("refuse a folder outside /run, without looking at it", async () => {
    const { stations: st, dir: d } = await makeStations([]);
    try {
      for (const folder of ["/etc", "/run/../etc", d]) {
        const r = await st.pageTest(folder);
        expect(r).toMatchObject({ ok: false, tried: [] });
        expect(r.hints[0]).toMatch(/has to be under \/run/);
      }
      await expect(st.add({ name: "Roof", address: "/etc" })).rejects.toMatchObject({ status: 422 });
    } finally {
      await st.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("are limited to 10 a minute, counting adds", async () => {
    const { stations: st, dir: d } = await makeStations([]);
    try {
      for (let i = 0; i < 9; i++) expect((await st.pageTest("not an address!")).ok).toBe(false);
      await expect(st.add({ name: "Roof", address: "not an address!" })).rejects.toMatchObject({ status: 422 });
      await expect(st.pageTest("not an address!")).rejects.toMatchObject({ status: 429 });
      await expect(st.add({ name: "Roof", address: "not an address!" })).rejects.toMatchObject({ status: 429 });
    } finally {
      await st.close();
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("Registry", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("moves a database from before stations into the first station's folder", () => {
    dir = mkdtempSync(join(tmpdir(), "reg-"));
    const old = new Store(join(dir, "coverage-lab.sqlite"));
    old.marker({ kind: "restart", time: 1000 });
    old.close();
    mkdirSync(join(dir, "live"));
    writeFileSync(join(dir, "live", "x"), "journal");
    const reg = new Registry(dir);
    const notes = reg.load([{ key: "FEED", name: "Station", type: "adsb", address: "192.0.2.10" }], 5000);
    const [s] = reg.stations;
    expect(s!.feeds[0]!.id).toBe(s!.id);
    expect(notes).toContain("Station: moved the existing database into its station folder");
    expect(existsSync(join(dir, "coverage-lab.sqlite"))).toBe(false);
    const moved = new Store(join(dir, "stations", s!.id, "coverage-lab.sqlite"));
    expect(moved.listMarkers()).toHaveLength(1);
    moved.close();
    expect(readFileSync(join(dir, "stations", s!.id, "live", "x"), "utf8")).toBe("journal");
  });

  it("finishes a move a crash cut short, keeping the station's id, and adds to a journal already there", () => {
    dir = mkdtempSync(join(tmpdir(), "reg-"));
    const old = new Store(join(dir, "coverage-lab.sqlite"));
    old.marker({ kind: "restart", time: 1000 });
    old.close();
    // A first start saved the record, staged the journal, then stopped.
    let reg = new Registry(dir);
    reg.load([], 5000);
    const id = reg.stations[0]!.id;
    mkdirSync(join(dir, "stations", ".moving-legacy", "live"), { recursive: true });
    writeFileSync(join(dir, "stations", ".moving-legacy", "live", "a"), "staged");
    // (Simulated: move the database back to where it was, as if the crash came before it moved.)
    const moved = join(dir, "stations", id, "coverage-lab.sqlite");
    writeFileSync(join(dir, "coverage-lab.sqlite"), readFileSync(moved));
    rmSync(moved);
    mkdirSync(join(dir, "stations", id, "live"), { recursive: true });
    writeFileSync(join(dir, "stations", id, "live", "b"), "there already");

    reg = new Registry(dir);
    expect(reg.load([], 6000)).toContain("Station: moved the existing database into its station folder");
    expect(reg.stations.map((s) => s.id)).toEqual([id]);
    expect(existsSync(join(dir, "coverage-lab.sqlite"))).toBe(false);
    expect(existsSync(join(dir, "stations", ".moving-legacy"))).toBe(false);
    expect(readFileSync(join(dir, "stations", id, "live", "a"), "utf8")).toBe("staged");
    expect(readFileSync(join(dir, "stations", id, "live", "b"), "utf8")).toBe("there already");
    const st = new Store(moved);
    expect(st.listMarkers()).toHaveLength(1);
    st.close();
  });

  it("finishes a move that stopped after the database went in", () => {
    dir = mkdtempSync(join(tmpdir(), "reg-"));
    const reg = new Registry(dir);
    reg.load([{ key: "FEED", name: "Station", type: "adsb", address: "192.0.2.10" }], 5000);
    const id = reg.stations[0]!.id;
    const folder = join(dir, "stations", id);
    mkdirSync(folder, { recursive: true });
    new Store(join(folder, "coverage-lab.sqlite")).close();
    mkdirSync(join(dir, "stations", ".moving-legacy"), { recursive: true });
    writeFileSync(join(dir, "stations", ".moving-legacy", "coverage-lab.sqlite-shm"), "");
    expect(() => new Registry(dir).load([{ key: "FEED", name: "Station", type: "adsb", address: "192.0.2.10" }], 6000)).not.toThrow();
    expect(existsSync(join(dir, "stations", ".moving-legacy"))).toBe(false);
    expect(existsSync(join(folder, "coverage-lab.sqlite-shm"))).toBe(true);
  });

  it("follows FEED and FEEDS: updates addresses, and unpins stations taken out", () => {
    dir = mkdtempSync(join(tmpdir(), "reg-"));
    let reg = new Registry(dir);
    reg.load(
      [
        { key: "FEED", name: "Station", type: "adsb", address: "192.0.2.10" },
        { key: "FEEDS:Barn", name: "Barn", type: "adsb", address: "192.0.2.11" },
      ],
      1,
    );
    const ids = reg.stations.map((s) => s.id);
    reg = new Registry(dir);
    const notes = reg.load([{ key: "FEED", name: "Station", type: "adsb", address: "192.0.2.20" }], 2);
    expect(reg.stations.map((s) => s.id)).toEqual(ids);
    expect(reg.stations[0]).toMatchObject({ envKey: "FEED", feeds: [{ address: "192.0.2.20", pinned: true }] });
    expect(reg.stations[1]!.envKey).toBeUndefined();
    expect(reg.stations[1]!.feeds[0]!.pinned).toBeUndefined();
    expect(notes.join(" ")).toMatch(/Barn: no longer set by the environment/);
  });

  it("moves a version 1 list to stations with feeds, keeping every id and folder, and the old list", () => {
    dir = mkdtempSync(join(tmpdir(), "reg-"));
    const v1 = {
      version: 1,
      stations: [
        { id: "aaaaaaaa", name: "Roof", address: "192.0.2.10", recording: true, receiverStartedAt: 1_790_000_000.1, envKey: "FEEDS:Roof", addedAt: 10 },
        { id: "bbbbbbbb", name: "Barn", address: "http://192.0.2.11/tar1090/", recording: false, pausedAt: 500, addedAt: 20 },
      ],
    };
    writeFileSync(join(dir, "stations.json"), JSON.stringify(v1));
    const reg = new Registry(dir);
    const notes = reg.load([{ key: "FEEDS:Roof", name: "Roof", type: "adsb", address: "192.0.2.10" }], 1000);
    expect(notes.join(" ")).toMatch(/version 2/);
    expect(reg.stations).toEqual([
      {
        id: "aaaaaaaa",
        name: "Roof",
        envKey: "FEEDS:Roof",
        addedAt: 10,
        feeds: [{ id: "aaaaaaaa", type: "adsb", address: "192.0.2.10", recording: true, receiverStartedAt: 1_790_000_000.1, pinned: true, addedAt: 10 }],
      },
      { id: "bbbbbbbb", name: "Barn", addedAt: 20, feeds: [{ id: "bbbbbbbb", type: "adsb", address: "http://192.0.2.11/tar1090/", recording: false, pausedAt: 500, addedAt: 20 }] },
    ]);
    expect(reg.folderOf("bbbbbbbb")).toBe(join(dir, "stations", "bbbbbbbb"));
    expect(JSON.parse(readFileSync(join(dir, "stations.json"), "utf8")).version).toBe(2);
    expect(JSON.parse(readFileSync(join(dir, "stations.json.v1"), "utf8"))).toEqual(v1);
    // Loading again leaves it as it is.
    const again = new Registry(dir);
    again.load([{ key: "FEEDS:Roof", name: "Roof", type: "adsb", address: "192.0.2.10" }], 2000);
    expect(again.stations).toEqual(reg.stations);
  });

  it("refuses a list from a newer version", () => {
    dir = mkdtempSync(join(tmpdir(), "reg-"));
    writeFileSync(join(dir, "stations.json"), JSON.stringify({ version: 3, stations: [] }));
    expect(() => new Registry(dir).load([], 1)).toThrow(/isn't a station list this version understands/);
  });
});

describe("config", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("counts in UTC when this machine reports no zone, and says when TIME_ZONE was given", () => {
    delete process.env.TIME_ZONE;
    process.env.TZ = "";
    expect(loadConfig("/nonexistent.env")).toMatchObject({ timeZone: "UTC", timeZoneSet: false });
    process.env.TIME_ZONE = "Europe/London";
    expect(loadConfig("/nonexistent.env")).toMatchObject({ timeZone: "Europe/London", timeZoneSet: true });
    process.env.TIME_ZONE = "Mars/Olympus";
    expect(() => loadConfig("/nonexistent.env")).toThrow(/Unknown time zone/);
  });

  it("makes the demo unless DEMO is off", () => {
    delete process.env.DEMO;
    expect(loadConfig("/nonexistent.env").demo).toBe(true);
    process.env.DEMO = "off";
    expect(loadConfig("/nonexistent.env").demo).toBe(false);
    process.env.DEMO = "maybe";
    expect(() => loadConfig("/nonexistent.env")).toThrow(/DEMO must be on or off/);
  });

  it("reads FEED, FEEDS and LOCK_SETTINGS, and runs with none of them", () => {
    delete process.env.FEED;
    delete process.env.FEEDS;
    delete process.env.LOCK_SETTINGS;
    expect(loadConfig("/nonexistent.env")).toMatchObject({ envStations: [], lockSettings: false });
    process.env.FEED = "192.0.2.10";
    process.env.FEEDS = "Roof@192.0.2.11, Barn @ http://192.0.2.12/tar1090/";
    process.env.LOCK_SETTINGS = "on";
    expect(loadConfig("/nonexistent.env")).toMatchObject({
      lockSettings: true,
      envStations: [
        { key: "FEED", name: "Station", type: "adsb", address: "192.0.2.10" },
        { key: "FEEDS:Roof", name: "Roof", type: "adsb", address: "192.0.2.11" },
        { key: "FEEDS:Barn", name: "Barn", type: "adsb", address: "http://192.0.2.12/tar1090/" },
      ],
    });
    process.env.FEEDS = "no-at-sign";
    expect(() => loadConfig("/nonexistent.env")).toThrow(/name@address/);
    process.env.FEEDS = "Roof:adsb@192.0.2.11";
    expect(loadConfig("/nonexistent.env").envStations[1]).toEqual({ key: "FEEDS:Roof", name: "Roof", type: "adsb", address: "192.0.2.11" });
    process.env.FEEDS = "Roof@192.0.2.11,Roof:adsb@192.0.2.12";
    expect(() => loadConfig("/nonexistent.env")).toThrow(/Roof's adsb feed twice/);
    process.env.FEEDS = "Roof:vdl2@192.0.2.11";
    expect(() => loadConfig("/nonexistent.env")).toThrow(/unknown feed type "vdl2"/);
  });

  it("checks numbers strictly and FEEDS names as the page does", () => {
    delete process.env.FEED;
    delete process.env.FEEDS;
    const bad: [string, string, RegExp][] = [
      ["RETENTION_BLOCK_DAYS", "30days", /whole number, got "30days"/],
      ["RETENTION_HOUR_DAYS", "1.5", /whole number/],
      ["RETENTION_DAY_DAYS", "-1", /from 0 to 36500/],
      ["PORT", "0", /PORT must be from 1 to 65535/],
      ["PORT", "70000", /PORT must be from 1 to 65535/],
      ["MIN_FREE_MB", "-5", /from 0/],
    ];
    for (const [name, value, error] of bad) {
      process.env[name] = value;
      expect(() => loadConfig("/nonexistent.env"), `${name}=${value}`).toThrow(error);
      delete process.env[name];
    }
    process.env.PORT = " 8080 ";
    process.env.MIN_FREE_MB = "2048";
    expect(loadConfig("/nonexistent.env")).toMatchObject({ port: 8080, minFreeBytes: 2048 * 1024 * 1024 });

    process.env.FEEDS = `${"x".repeat(41)}@192.0.2.11`;
    expect(() => loadConfig("/nonexistent.env")).toThrow(/40 characters/);
    process.env.FEEDS = "Ro\u0007of@192.0.2.11";
    expect(() => loadConfig("/nonexistent.env")).toThrow(/can't be shown/);
    process.env.FEEDS = "Roof@192.0.2.11,roof:adsb@192.0.2.12";
    expect(() => loadConfig("/nonexistent.env")).toThrow(/two stations called Roof and roof/);
    process.env.FEEDS = "Big   Roof@192.0.2.11";
    expect(loadConfig("/nonexistent.env").envStations[0]!.name).toBe("Big Roof");
  });

  it("refuses a FEEDS name a station on the page already has", () => {
    const dir = mkdtempSync(join(tmpdir(), "reg-"));
    try {
      const reg = new Registry(dir);
      reg.load([], 1000);
      reg.add({ id: "aaaaaaaa", name: "Roof", addedAt: 1000, feeds: [] });
      expect(() => new Registry(dir).load([{ key: "FEEDS:roof", name: "roof", type: "adsb", address: "192.0.2.11" }], 2000)).toThrow(/already a station called Roof \(added on the page\)/);
      // The same FEEDS station on the next start is fine.
      const again = new Registry(dir);
      again.load([{ key: "FEEDS:Barn", name: "Barn", type: "adsb", address: "192.0.2.12" }], 2000);
      expect(() => new Registry(dir).load([{ key: "FEEDS:Barn", name: "Barn", type: "adsb", address: "192.0.2.12" }], 3000)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("This device", () => {
  it("reports the disk and each station's size now and at its limits", async () => {
    const { api, stations } = await setup();
    const id = (await api("POST", "/api/stations", { name: "Roof", address: addr("a") })).body.id as string;
    await until(() => feedOf(stations, id).status().feed.ok);
    const r = await api("GET", "/api/stations/system");
    expect(r.status).toBe(200);
    expect(r.body.disk.totalBytes).toBeGreaterThan(r.body.disk.freeBytes);
    expect(r.body.retentionDays).toEqual({ block: 30, hour: 365, day: 0 });
    expect(r.body.stations).toMatchObject([{ id, stationId: id, name: "Roof", type: "adsb", rough: true }]);
    expect(r.body.stations[0].nowBytes).toBeGreaterThan(0);
    // Nothing stored yet, so no estimate.
    expect(r.body.stations[0].fullBytes).toBeNull();
    // It says nothing about where the data is.
    expect(JSON.stringify(r.body)).not.toMatch(/stations-|\/tmp/);
  });
});

describe("backups from before an update", () => {
  it("are listed apart from the station's size, and deleted only with DELETE typed", async () => {
    const { api, stations, dir } = await setup();
    const id = (await api("POST", "/api/stations", { name: "Roof", address: addr("a") })).body.id as string;
    await until(() => feedOf(stations, id).status().feed.ok);
    // As an upgrade leaves it: a copy beside the database.
    const folder = join(dir, "stations", id);
    writeFileSync(join(folder, "coverage-lab.sqlite.backup-v4"), Buffer.alloc(300_000));
    writeFileSync(join(folder, "notes.txt"), "not a backup");
    const r = await api("GET", "/api/stations/system");
    expect(r.body.backups).toMatchObject([{ stationId: id, name: "Roof", type: "adsb", fromVersion: 4, bytes: 300_000 }]);
    expect(r.body.stations[0].nowBytes).toBeLessThan(300_000);
    expect(JSON.stringify(r.body.backups)).not.toMatch(/stations-|\/tmp|sqlite/);

    expect((await api("DELETE", "/api/stations/backups", {})).status).toBe(400);
    expect((await api("DELETE", "/api/stations/backups", { confirm: "delete" })).status).toBe(400);
    expect(existsSync(join(folder, "coverage-lab.sqlite.backup-v4"))).toBe(true);
    const d = await api("DELETE", "/api/stations/backups", { confirm: "DELETE" });
    expect(d).toMatchObject({ status: 200, body: { deleted: 1, freedBytes: 300_000 } });
    expect(existsSync(join(folder, "coverage-lab.sqlite.backup-v4"))).toBe(false);
    // Only backups are ever deleted.
    expect(existsSync(join(folder, "notes.txt"))).toBe(true);
    expect(existsSync(join(folder, "coverage-lab.sqlite"))).toBe(true);
    expect((await api("GET", "/api/stations/system")).body.backups).toEqual([]);
  });
});

describe("the server stays up", () => {
  const raw = (base: string, path: string, host?: string) =>
    new Promise<number>((resolve, reject) => {
      const u = new URL(base);
      const req = request({ host: u.hostname, port: u.port, path, headers: host ? { host } : {} }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });

  it("answers a malformed address with 400 and carries on", async () => {
    const { base } = await setup();
    expect(await raw(base, "/%")).toBe(400);
    expect(await raw(base, "/%E0%A4%A")).toBe(400);
    expect(await raw(base, "/api/stations")).toBe(200);
  });

  it("answers only names that can't belong to someone else's website", async () => {
    const { base } = await setup();
    const port = new URL(base).port;
    expect(await raw(base, "/api/stations", `evil.example:${port}`)).toBe(403);
    expect(await raw(base, "/api/stations", `192.168.1.20:${port}`)).toBe(200);
    expect(await raw(base, "/api/stations", `[fd7a:115c:a1e0::1]:${port}`)).toBe(200);
    expect(await raw(base, "/api/stations", `raspberrypi.local:${port}`)).toBe(200);
    expect(await raw(base, "/api/stations", `pi:${port}`)).toBe(200);
  });

  it("starts with a station whose data can't be opened, lists it, and lets it be removed", async () => {
    const id = "cccccccccccc";
    // An empty install, then a station whose database is damaged, opened afresh.
    const { stations, dir, logs } = await makeStations([], {});
    await stations.close();
    mkdirSync(join(dir, "stations", id), { recursive: true });
    writeFileSync(join(dir, "stations", id, "coverage-lab.sqlite"), "this is not a database, just text long enough to be read as one");
    writeFileSync(join(dir, "stations.json"), JSON.stringify({ version: 1, stations: [{ id, name: "Damaged", address: "", recording: true, addedAt: 0 }] }));
    const { Stations } = await import("../src/stations/manager.ts");
    const m = new Stations({ dataDir: dir, timeZone: "UTC", liveJournal: false, lockSettings: false, env: [], log: (l) => logs.push(l) });
    m.start();
    cleanup.push(async () => {
      await m.close();
      rmSync(dir, { recursive: true, force: true });
    });
    expect(m.statuses()).toMatchObject([{ id, name: "Damaged", feeds: [{ id, state: "broken" }] }]);
    expect(logs.join("\n")).toMatch(/Damaged\] couldn't open its ADS-B data/);
    await m.remove(id);
    expect(m.statuses()).toEqual([]);
    expect(existsSync(join(dir, "stations", id))).toBe(false);
  });
});

describe("responses", () => {
  it("gzips big JSON when the browser accepts it, and leaves small JSON alone", async () => {
    const { sendJson } = await import("../src/server/send.ts");
    const { gunzipSync } = await import("node:zlib");
    const big = { cells: Array.from({ length: 500 }, (_, i) => ({ slice: i % 72, ring: i % 50, positions: i })) };
    const server = createServer((req, res) => sendJson(req, res, 200, req.url === "/big" ? big : { ok: true }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as AddressInfo).port;
    const get = (path: string, enc?: string) =>
      new Promise<{ headers: Record<string, unknown>; body: Buffer }>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path, headers: enc ? { "accept-encoding": enc } : {} }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.on("error", reject);
        req.end();
      });
    const plain = await get("/big");
    const zipped = await get("/big", "gzip, deflate, br");
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(zipped.headers["content-encoding"]).toBe("gzip");
    expect(JSON.parse(gunzipSync(zipped.body).toString())).toEqual(big);
    expect(zipped.body.byteLength).toBeLessThan(plain.body.byteLength / 3);
    expect((await get("/small", "gzip")).headers["content-encoding"]).toBeUndefined();
  });
});
