import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FeedReader } from "../src/service/reader.ts";
import { FolderSource, HttpSource, candidateUrls, checkFeed, discover, errorForLog, httpsUpgrade, isLinkLocal, isLoopback, pageMayUseFolder, parseInput, printable, SourceError } from "../src/service/source.ts";
import { GREENWICH, encodeBinCraft } from "./helpers.ts";

// Stand-in receivers serving made-up data. Positions are around the Royal Observatory, Greenwich.
const NOW = 1_800_000_000;
const readsbAircraft = { now: NOW, messages: 5, aircraft: [{ hex: "abc123", lat: 51.9, lon: 0, seen_pos: 0.2, r_dst: 10, r_dir: 45 }] };
const bin = zstdCompressSync(encodeBinCraft({ now: NOW, messages: 5, receiver: GREENWICH, version: 20250403 }, [{ hex: "abc123", lat: 51.9, lon: 0, seenPos: 0.2 }]));
const files: Record<string, unknown> = {
  // readsb with tar1090, offering the compressed feed
  "/tar1090/data/receiver.json": { refresh: 1000, version: "readsb test build", readsb: true, binCraft: true, zstd: true, ...GREENWICH },
  "/tar1090/data/aircraft.json": readsbAircraft,
  "/tar1090/data/aircraft.binCraft.zst": bin,
  "/tar1090/data/stats.json": { now: NOW, gain_db: 43.9 },
  // dump1090-fa: no r_dst, gain in last1min.local, position rounded to 2 decimals
  "/skyaware/data/receiver.json": { version: "9.0", refresh: 1000, history: 120, lat: 51.48, lon: -0.01 },
  "/skyaware/data/aircraft.json": { now: NOW, messages: 9, aircraft: [{ hex: "abc123", lat: 51.9, lon: 0, seen_pos: 0.2, type: "adsb_icao" }] },
  "/skyaware/data/stats.json": { now: NOW, last1min: { local: { gain_db: 42.1 } } },
  // readsb without its position set
  "/nopos/receiver.json": { version: "readsb", readsb: true },
  "/nopos/aircraft.json": { now: NOW, aircraft: [{ hex: "abc123", lat: 51.9, lon: 0, seen_pos: 1 }] },
  // the web server can't read the files
  "/locked/receiver.json": 403,
  "/locked/aircraft.json": 403,
  // offers binCraft but serves junk for it
  "/badbin/receiver.json": { version: "readsb", readsb: true, binCraft: true, zstd: true, ...GREENWICH },
  "/badbin/aircraft.json": readsbAircraft,
  "/badbin/aircraft.binCraft.zst": Buffer.from("not zstd"),
  // a version with a line break in it, and far too long
  "/oddversion/receiver.json": { version: "readsb\n[evil] fake log line\u0007" + "x".repeat(200), readsb: true, ...GREENWICH },
  "/oddversion/aircraft.json": readsbAircraft,
  // a web page, not a receiver
  "/page/receiver.json": "<html>",
  "/page/aircraft.json": "<html>",
};

let server: Server;
let host: string;
let requested: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    requested.push(req.url ?? "");
    const body = files[req.url ?? ""];
    if (body === undefined || typeof body === "number") {
      res.statusCode = typeof body === "number" ? body : 404;
      res.end();
      return;
    }
    if (Buffer.isBuffer(body) || body instanceof Uint8Array) res.end(body);
    else res.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("parseInput", () => {
  it("tries the known data folders for a bare host or IP", () => {
    expect(candidateUrls("192.0.2.10")).toEqual([
      "http://192.0.2.10:8504/data/",
      "http://192.0.2.10/tar1090/data/",
      "http://192.0.2.10:8080/data/",
      "http://192.0.2.10/skyaware/data/",
    ]);
    expect(parseInput(" 192.0.2.10:8080 ")).toEqual({ kind: "host", host: "192.0.2.10:8080", urls: ["http://192.0.2.10:8080/data/", "http://192.0.2.10:8080/tar1090/data/"] });
    expect(parseInput("receiver.example.net")).toMatchObject({ kind: "host", host: "receiver.example.net" });
    expect(parseInput("[2001:db8::1]:8504")).toMatchObject({ kind: "host", host: "[2001:db8::1]:8504" });
  });

  it("looks in a pasted URL's folder and in data/ under it", () => {
    expect(parseInput("http://192.0.2.10/tar1090/")).toEqual({ kind: "url", urls: ["http://192.0.2.10/tar1090/", "http://192.0.2.10/tar1090/data/"] });
    expect(parseInput("https://192.0.2.10/tar1090/data/aircraft.json?x=1")).toEqual({ kind: "url", urls: ["https://192.0.2.10/tar1090/data/"] });
    expect(parseInput("http://192.0.2.10:8504/data")).toEqual({ kind: "url", urls: ["http://192.0.2.10:8504/data/"] });
  });

  it("takes folder paths, and refuses what it can't use", () => {
    expect(parseInput("/run/readsb")).toEqual({ kind: "folder", folder: "/run/readsb" });
    expect(parseInput("")).toMatchObject({ kind: "invalid" });
    expect(parseInput("ftp://192.0.2.10/")).toMatchObject({ kind: "invalid" });
    expect(parseInput("http://user:pw@192.0.2.10/")).toMatchObject({ kind: "invalid" });
    expect(parseInput("not a host")).toMatchObject({ kind: "invalid" });
    expect(parseInput("192.0.2.10:99999")).toMatchObject({ kind: "invalid" });
  });

  it("knows loopback addresses", () => {
    for (const s of ["localhost", "127.0.0.1:8504", "http://localhost/tar1090/", "[::1]"]) expect(isLoopback(s)).toBe(true);
    expect(isLoopback("192.0.2.10")).toBe(false);
  });
});

describe("checkFeed", () => {
  it("describes a readsb feed and picks the compressed format", async () => {
    const c = await checkFeed(new HttpSource(`http://${host}/tar1090/data`));
    expect(c).toMatchObject({
      ok: true,
      software: "readsb",
      version: "readsb test build",
      format: "bincraft",
      binCraftOffered: true,
      aircraft: 1,
      withPosition: 1,
      receiverPosition: "exact",
      hasGain: true,
      refreshMs: 1000,
    });
    expect(c.binCraftBytes).toBe(bin.byteLength);
    expect(c.jsonBytes).toBeGreaterThan(0);
    // The receiver position is never part of what's reported.
    expect(JSON.stringify(c)).not.toMatch(/51\.47|lat/);
  });

  it("describes dump1090-fa, and warns about its rounded position", async () => {
    const c = await checkFeed(new HttpSource(`http://${host}/skyaware/data/`));
    expect(c).toMatchObject({ ok: true, software: "dump1090", format: "json", receiverPosition: "rounded", hasGain: true });
    expect(c.notes.join(" ")).toMatch(/rounded to about 1 km.*--json-location-accuracy 2/);
  });

  it("falls back to JSON when the compressed feed can't be read", async () => {
    const c = await checkFeed(new HttpSource(`http://${host}/badbin/`));
    expect(c).toMatchObject({ ok: true, format: "json", binCraftOffered: true });
    expect(c.notes.join(" ")).toMatch(/couldn't be read/);
  });

  it("explains when the receiver position isn't set", async () => {
    const c = await checkFeed(new HttpSource(`http://${host}/nopos/`));
    expect(c).toMatchObject({ ok: false, receiverPosition: "missing", error: { code: "no_position" } });
  });

  it("tells a web page from a receiver", async () => {
    const c = await checkFeed(new HttpSource(`http://${host}/page/`));
    expect(c).toMatchObject({ ok: false, error: { code: "not_receiver" } });
  });

  it("only ever asks for the feed files", async () => {
    requested = [];
    await checkFeed(new HttpSource(`http://${host}/tar1090/data/`));
    expect(new Set(requested.map((u) => u.split("/").pop()))).toEqual(new Set(["receiver.json", "aircraft.json", "aircraft.binCraft.zst", "stats.json"]));
  });
});

describe("discover", () => {
  it("finds the data folder from a pasted map URL", async () => {
    const found = await discover(`http://${host}/skyaware/`);
    expect(found.source?.location).toBe(`http://${host}/skyaware/data/`);
    expect(found.check?.software).toBe("dump1090");
  });

  it("tries the data folders for a host with a port", async () => {
    // /data/ isn't there; /tar1090/data/ works.
    const found = await discover(host);
    expect(found.source?.location).toBe(`http://${host}/tar1090/data/`);
    expect(found.tried.map((t) => t.error?.code)).toEqual(["not_found", undefined]);
  });

  it("explains a 403", async () => {
    const found = await discover(`http://${host}/locked/`);
    expect(found.source).toBeNull();
    expect(found.tried[0]!.error).toMatchObject({ code: "forbidden" });
    expect(found.hints.join(" ")).toMatch(/403 Forbidden.*umask/);
  });

  it("explains localhost inside Docker, and a refused connection", async () => {
    // A port nothing listens on: open one, then close it.
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    const found = await discover(`127.0.0.1:${port}`, 500);
    expect(found.tried.every((t) => t.error?.code === "refused")).toBe(true);
    expect(found.hints.join(" ")).toMatch(/localhost is the container itself/);
  });

  it("tells a missing folder from an empty one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "feed-"));
    try {
      expect((await discover(join(dir, "nope"))).hints.join(" ")).toMatch(/doesn't exist here.*mounted/);
      expect((await discover(dir)).hints.join(" ")).toMatch(/there but has no receiver data/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a local folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "feed-"));
    try {
      writeFileSync(join(dir, "receiver.json"), JSON.stringify(files["/tar1090/data/receiver.json"]));
      writeFileSync(join(dir, "aircraft.json"), JSON.stringify(readsbAircraft));
      writeFileSync(join(dir, "aircraft.binCraft.zst"), bin);
      const found = await discover(dir);
      expect(found.source).toBeInstanceOf(FolderSource);
      expect(found.check).toMatchObject({ ok: true, format: "bincraft" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says what was wrong with the input", async () => {
    expect((await discover("not a host")).hints[0]).toMatch(/doesn't look like/);
  });
});

describe("what an address test tells the page", () => {
  it("refuses link-local addresses, where cloud metadata lives", async () => {
    for (const ip of ["169.254.169.254", "::ffff:169.254.1.2", "fe80::1", "[fe80::1]", "FEBF::1"]) expect(isLinkLocal(ip), ip).toBe(true);
    for (const ip of ["192.0.2.10", "127.0.0.1", "::1", "fec0::1", "169.25.0.1"]) expect(isLinkLocal(ip), ip).toBe(false);
    for (const input of ["169.254.169.254", "http://169.254.169.254/latest/", "[fe80::1]:8080"]) {
      const found = await discover(input, 500);
      expect(found.tried, input).toEqual([]);
      expect(found.hints[0]).toMatch(/link-local/);
    }
  });

  it("gives a fixed message for an unusual failure, keeping its own text for the log", async () => {
    // Not HTTP at all: the fetch fails with the parser's own error text.
    const tcp = createTcpServer((sock) => sock.end("SSH-2.0-OpenSSH_9.6 secret-host.example\r\n"));
    await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", r));
    try {
      const found = await discover(`127.0.0.1:${(tcp.address() as AddressInfo).port}`, 2000);
      expect(found.source).toBeNull();
      for (const c of found.tried) {
        expect(c.error!.message).toMatch(/couldn't be read \(the details are in the server log\)/);
        expect(c.error!.message).not.toMatch(/secret|SSH|parse/i);
        expect(c.error!.detail).toBeTruthy();
      }
    } finally {
      tcp.close();
    }
    const e = new SourceError("other", "x couldn't be read", "certificate for internal.example");
    expect(errorForLog(e)).toBe("x couldn't be read (certificate for internal.example)");
  });
});

describe("text from the receiver", () => {
  it("keeps only printable characters of the version, at most 120", async () => {
    const check = await checkFeed(new HttpSource(`http://${host}/oddversion/`));
    expect(check.version).toBe(("readsb[evil] fake log line" + "x".repeat(200)).slice(0, 120));
    // A real one, about 80 characters, is kept whole.
    const real = "3.14.1682 wiedehopf git: 2023.02-dirty (committed: Sun Mar 12 21:20:41 2023 0100)";
    expect(printable(real, 120)).toBe(real);
  });
});

describe("folders", () => {
  it("the page may use only folders under /run, after resolving .. and symlinks", async () => {
    expect(await pageMayUseFolder("/run/readsb")).toBe(true);
    expect(await pageMayUseFolder("/run/dump1090-fa/")).toBe(true);
    expect(await pageMayUseFolder("/run/../etc")).toBe(false);
    expect(await pageMayUseFolder("/runaway")).toBe(false);
    expect(await pageMayUseFolder("/etc")).toBe(false);
    expect(await pageMayUseFolder("./run/readsb")).toBe(false);
  });

  it("reads only plain files of a receiver's size, so a FIFO or a huge file can't hold it up", async () => {
    const d = mkdtempSync(join(tmpdir(), "folder-"));
    try {
      execFileSync("mkfifo", [join(d, "aircraft.json")]);
      writeFileSync(join(d, "stats.json"), "");
      truncateSync(join(d, "stats.json"), 17 * 1024 * 1024);
      const src = new FolderSource(d, 500);
      await expect(src.getBytes("aircraft.json")).rejects.toMatchObject({ code: "other", message: "aircraft.json isn't a plain file" });
      await expect(src.getBytes("stats.json")).rejects.toMatchObject({ code: "too_big" });
      await expect(src.getBytes("receiver.json")).rejects.toMatchObject({ code: "not_found" });
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("FeedReader", () => {
  it("polls the compressed feed and works out distance from the receiver position", async () => {
    const r = new FeedReader(new HttpSource(`http://${host}/tar1090/data/`), "bincraft");
    const f = await r.aircraft(NOW);
    expect(r.format).toBe("bincraft");
    expect(f.aircraft[0]!.r_dst! * 1.852).toBeCloseTo(47.0, 0);
    expect(f.aircraft[0]!.r_dir).toBeCloseTo(0.04, 1);
    await r.aircraft(NOW + 1);
    await r.aircraft(NOW + 2);
    expect(r.bytesPerSecond(NOW + 2)).toBeCloseTo(bin.byteLength, 0);
  });

  it("uses JSON when the compressed feed stops decoding, and tries it again later", async () => {
    const logged: string[] = [];
    const r = new FeedReader(new HttpSource(`http://${host}/badbin/`), "bincraft", { log: (m) => logged.push(m) });
    await r.refreshReceiver();
    const f = await r.aircraft(NOW);
    expect(r.format).toBe("json");
    expect(f.aircraft[0]!.r_dst! * 1.852).toBeCloseTo(47.0, 0); // worked out, not readsb's 10 NM
    expect(logged.join(" ")).toMatch(/using aircraft.json, and trying it again in 10 min/);
    // Still broken 10 min later: stays on JSON without logging again.
    await r.aircraft(NOW + 601);
    expect(r.format).toBe("json");
    expect(logged).toHaveLength(1);
  });

  it("goes back to the compressed feed once it's there again", async () => {
    const http = new HttpSource(`http://${host}/tar1090/data/`);
    let gone = true;
    const flaky = {
      location: http.location,
      getJson: (f: Parameters<typeof http.getJson>[0]) => http.getJson(f),
      getBytes: async (f: Parameters<typeof http.getBytes>[0]) => {
        if (gone && f === "aircraft.binCraft.zst") return new HttpSource(`http://${host}/nothing-here/`).getBytes(f);
        return http.getBytes(f);
      },
    };
    const logged: string[] = [];
    const r = new FeedReader(flaky, "bincraft", { log: (m) => logged.push(m) });
    await r.aircraft(NOW); // readsb restarting: the file is missing for a moment
    expect(r.format).toBe("json");
    gone = false;
    await r.aircraft(NOW + 60);
    expect(r.format).toBe("json"); // not yet: waits 10 min
    await r.aircraft(NOW + 600);
    expect(r.format).toBe("bincraft");
    expect(logged.join(" ")).toMatch(/works again/);
  });

  it("reads dump1090-fa's gain", async () => {
    const r = new FeedReader(new HttpSource(`http://${host}/skyaware/data/`), "json");
    expect((await r.stats()).gainDb).toBe(42.1);
  });
});

describe("HTTPS", () => {
  // A receiver behind a self-signed certificate, and a plain http:// one that redirects to it.
  let https: Server;
  let redirector: Server;
  let httpsPort: number;
  let redirectTo: (path: string) => string;
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-tls-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem")], { stdio: "ignore" });
    const { readFileSync } = await import("node:fs");
    https = createHttpsServer({ key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) }, (_req, res) => res.end("{}")) as unknown as Server;
    rmSync(dir, { recursive: true });
    await new Promise<void>((r) => https.listen(0, "127.0.0.1", r));
    httpsPort = (https.address() as AddressInfo).port;
    redirectTo = (path) => `https://127.0.0.1:${httpsPort}${path}`;
    redirector = createServer((req, res) => {
      const elsewhere = req.url?.startsWith("/elsewhere/");
      res.writeHead(301, { location: elsewhere ? "https://192.0.2.10/data/aircraft.json" : redirectTo(req.url ?? "/") });
      res.end();
    });
    await new Promise<void>((r) => redirector.listen(0, "127.0.0.1", r));
  });
  afterAll(async () => {
    await new Promise<void>((r) => https.close(() => r()));
    await new Promise<void>((r) => redirector.close(() => r()));
  });
  afterEach(() => vi.unstubAllGlobals());
  const redirectorUrl = (path: string) => `http://127.0.0.1:${(redirector.address() as AddressInfo).port}${path}`;

  it("says when a certificate isn't trusted, and keeps Node's reason for the log", async () => {
    const err = await new HttpSource(`https://127.0.0.1:${httpsPort}/data/`).getBytes("aircraft.json").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect(err).toMatchObject({ code: "certificate", message: "the receiver's HTTPS certificate isn't trusted", detail: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    const found = await discover(`https://127.0.0.1:${httpsPort}/tar1090/`);
    expect(found.hints.join(" ")).toMatch(/certificate isn't trusted.*http:\/\//);
  });

  it("follows a redirect from http:// to https:// on the same host", async () => {
    // Reached the https:// server: its certificate is what stops it.
    const err = await new HttpSource(redirectorUrl("/data/")).getBytes("aircraft.json").catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "certificate" });
  });

  it("refuses a redirect anywhere else", async () => {
    const err = await new HttpSource(redirectorUrl("/elsewhere/")).getBytes("aircraft.json").catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "http", message: expect.stringMatching(/redirected elsewhere \(HTTP 301\)/) });
  });

  it("reads from the https:// folder from then on", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(url);
      if (url.startsWith("http://")) return new Response(null, { status: 308, headers: { location: url.replace("http://192.0.2.10/", "https://192.0.2.10/") } });
      return new Response("{}");
    });
    const source = new HttpSource("http://192.0.2.10/tar1090/data/");
    await source.getJson("receiver.json");
    expect(source.location).toBe("https://192.0.2.10/tar1090/data/");
    await source.getJson("aircraft.json");
    expect(asked).toEqual(["http://192.0.2.10/tar1090/data/receiver.json", "https://192.0.2.10/tar1090/data/receiver.json", "https://192.0.2.10/tar1090/data/aircraft.json"]);
  });

  it("only takes a redirect to the same host and path over https://", () => {
    const from = "http://192.0.2.10/tar1090/data/aircraft.json";
    expect(httpsUpgrade(from, "https://192.0.2.10/tar1090/data/aircraft.json")).toBe("https://192.0.2.10/tar1090/data/aircraft.json");
    expect(httpsUpgrade(from, "https://192.0.2.10:8443/tar1090/data/aircraft.json")).toBe("https://192.0.2.10:8443/tar1090/data/aircraft.json");
    expect(httpsUpgrade(from, "https://192.0.2.11/tar1090/data/aircraft.json")).toBeNull();
    expect(httpsUpgrade(from, "https://192.0.2.10/login")).toBeNull();
    expect(httpsUpgrade(from, "/tar1090/data/aircraft.json")).toBeNull();
    expect(httpsUpgrade("https://192.0.2.10/data/aircraft.json", "https://192.0.2.10/data/aircraft.json")).toBeNull();
    expect(httpsUpgrade(from, null)).toBeNull();
  });
});
