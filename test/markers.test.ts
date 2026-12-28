import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { createAppServer } from "../src/server/http.ts";
import { markersCsv } from "../src/server/markers-api.ts";
import type { Stations } from "../src/stations/manager.ts";
import type { Store } from "../src/store/db.ts";
import { makeStations } from "./helpers.ts";

const NOW = 1_800_000_000;
let store: Store;
let stations: Stations;
let dir: string;
let server: Server;
let base: string;
let host: string;

beforeAll(async () => {
  ({ stations, dir } = await makeStations([{ id: "aaaaaaaa", name: "Test" }]));
  store = stations.feed("aaaaaaaa")!.store;
  server = createAppServer({ stations, webDir: "/nonexistent", now: () => NOW });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `http://${host}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await stations.close();
  rmSync(dir, { recursive: true, force: true });
});

const json = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, {
    method,
    headers: { "content-type": "application/json", origin: base, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

describe("markers API", () => {
  it("adds, lists, edits and deletes a manual marker", async () => {
    let res = await json("POST", "/api/markers", { time: NOW - 60, kind: "antenna", label: "  moved antenna up 2 m ", notes: "on the chimney mast" });
    expect(res.status).toBe(201);
    const m = await res.json();
    expect(m).toMatchObject({ source: "manual", kind: "antenna", label: "moved antenna up 2 m", notes: "on the chimney mast", time: NOW - 60 });

    res = await fetch(base + "/api/markers");
    expect((await res.json()).map((x: { id: number }) => x.id)).toContain(m.id);

    res = await json("PATCH", `/api/markers/${m.id}`, { label: "moved antenna up 3 m", notes: "" });
    expect(await res.json()).toMatchObject({ label: "moved antenna up 3 m", notes: null, kind: "antenna" });

    res = await json("DELETE", `/api/markers/${m.id}`);
    expect(res.status).toBe(204);
    res = await json("DELETE", `/api/markers/${m.id}`);
    expect(res.status).toBe(404);
  });

  it("lets an automatic marker's label and notes change, but not its time or kind", async () => {
    store.marker({ kind: "gain", time: NOW - 100, fromDb: 42.1, toDb: 49.6 });
    const auto = store.listMarkers().find((x) => x.source === "auto")!;
    const res = await json("PATCH", `/api/markers/${auto.id}`, { time: NOW, kind: "other", notes: "tried for night traffic" });
    expect(await res.json()).toMatchObject({ time: NOW - 100, kind: "gain", notes: "tried for night traffic", data: { fromDb: 42.1, toDb: 49.6 } });
  });

  it("checks what it's given", async () => {
    const bad = async (body: unknown) => (await json("POST", "/api/markers", body)).status;
    expect(await bad({ time: NOW, kind: "nonsense", label: "x" })).toBe(400);
    expect(await bad({ time: NOW, kind: "gain", label: "   " })).toBe(400);
    expect(await bad({ time: NOW, kind: "gain", label: "x".repeat(121) })).toBe(400);
    expect(await bad({ time: NOW + 2 * 86400, kind: "gain", label: "x" })).toBe(400);
    expect(await bad({ time: "soon", kind: "gain", label: "x" })).toBe(400);
    expect(await bad([1, 2])).toBe(400);
    expect((await json("PATCH", "/api/markers/999999", { label: "x" })).status).toBe(404);
  });

  it("refuses writes from other websites", async () => {
    const body = { time: NOW, kind: "gain", label: "x" };
    expect((await json("POST", "/api/markers", body, { origin: "https://evil.example" })).status).toBe(403);
    expect((await json("POST", "/api/markers", body, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    // A plain HTML form post (no JSON) is refused too.
    const form = await fetch(base + "/api/markers", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "label=x" });
    expect(form.status).toBe(415);
  });

  it("exports CSV with formulas neutralized", () => {
    const csv = markersCsv([{ id: 1, time: 0, source: "manual", kind: "other", label: '=HYPERLINK("x")', notes: 'say "hi"', data: null }]);
    expect(csv).toBe('id,time_utc,time_epoch,source,kind,label,notes\r\n"1","1970-01-01T00:00:00.000Z","0","manual","other","\'=HYPERLINK(""x"")","say ""hi"""\r\n');
  });

  it("serves exports as downloads", async () => {
    const res = await fetch(base + "/api/markers/export.csv");
    expect(res.headers.get("content-disposition")).toMatch(/attachment/);
    expect((await res.text()).split("\r\n")[0]).toBe("id,time_utc,time_epoch,source,kind,label,notes");
  });
});

describe("markers API with LOCK_SETTINGS", () => {
  it("reads and exports markers but refuses to add, change or delete them", async () => {
    const { stations: locked, dir: lockedDir } = await makeStations([{ id: "bbbbbbbb", name: "Locked" }], { lockSettings: true });
    const lockedStore = locked.feed("bbbbbbbb")!.store;
    const m = lockedStore.addMarker({ time: NOW - 60, kind: "antenna", label: "moved antenna", notes: null });
    const srv = createAppServer({ stations: locked, webDir: "/nonexistent", now: () => NOW });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const at = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const send = (method: string, path: string, body?: unknown) =>
      fetch(at + path, { method, headers: { "content-type": "application/json", origin: at }, body: body === undefined ? undefined : JSON.stringify(body) });
    try {
      expect((await fetch(at + "/api/markers")).status).toBe(200);
      expect((await fetch(at + "/api/markers/export.csv")).status).toBe(200);
      expect((await fetch(at + "/api/markers/export.json")).status).toBe(200);

      let res = await send("POST", "/api/markers", { time: NOW - 30, kind: "antenna", label: "x" });
      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/LOCK_SETTINGS/);
      res = await send("PATCH", `/api/markers/${m.id}`, { label: "changed" });
      expect(res.status).toBe(403);
      res = await send("DELETE", `/api/markers/${m.id}`);
      expect(res.status).toBe(403);
      expect(lockedStore.listMarkers()).toEqual([expect.objectContaining({ id: m.id, label: "moved antenna" })]);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      await locked.close();
      rmSync(lockedDir, { recursive: true, force: true });
    }
  });
});

describe("security headers", () => {
  it("are on every response: API, page and errors", async () => {
    for (const path of ["/api/markers", "/", "/api/nope", "/api/history/window?from=x"]) {
      const res = await fetch(base + path);
      expect(res.headers.get("content-security-policy"), path).toMatch(/default-src 'self'.*frame-ancestors 'none'/);
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    }
  });
});

describe("unexpected errors", () => {
  it("give the page a generic message and the log the detail", async () => {
    const { stations: st, dir: d } = await makeStations([{ id: "cccccccc", name: "Broken" }]);
    const logged: string[] = [];
    const srv = createAppServer({ stations: st, webDir: "/nonexistent", now: () => NOW, log: (m) => logged.push(m) });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const at = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      // The database goes away under the API.
      st.feed("cccccccc")!.store.db.close();
      const res = await fetch(at + "/api/markers");
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "Something went wrong; the server log says what" });
      expect(logged.join("\n")).toMatch(/markers API GET \/api\/markers failed: .*database connection is not open/);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(d, { recursive: true, force: true });
    }
  });
});
