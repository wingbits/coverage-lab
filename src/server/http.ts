// Serves the built web page and a small JSON API on the local network.

import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { Stations } from "../stations/manager.ts";
import type { Feed } from "../stations/feed.ts";
import { allowedHost } from "./hosts.ts";
import { handleMarkers } from "./markers-api.ts";
import { sendJson } from "./send.ts";
import { pair } from "./pair.ts";
import { positionsByRing, reachExtent } from "../collector/grid.ts";
import { handleStations } from "./stations-api.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

export interface ServerOptions {
  stations: Stations;
  /** Folder with the built page (index.html and assets). */
  webDir: string;
  now?: () => number;
  /** Host names to answer besides IP addresses, localhost and local-only names (ALLOWED_HOSTS). */
  allowedHosts?: readonly string[];
  log?: (msg: string) => void;
}

const MAX_SPAN_S = 400 * 86400;
/** Two stations side by side: a month at most (it reads every block of both). */
const MAX_PAIR_S = 31 * 86400;

/** Reads and checks ?from=&to= (epoch seconds). */
export function timeSpan(url: URL): { from: number; to: number } | { error: string } {
  const from = Number(url.searchParams.get("from"));
  const to = Number(url.searchParams.get("to"));
  if (!Number.isFinite(from) || !Number.isFinite(to) || !url.searchParams.has("from") || !url.searchParams.has("to")) {
    return { error: "from and to must be epoch seconds" };
  }
  if (to <= from) return { error: "to must be after from" };
  if (to - from > MAX_SPAN_S) return { error: "span too long" };
  return { from: Math.floor(from), to: Math.ceil(to) };
}

/**
 * Sent with every response. The page loads only its own files and talks only to this server; no
 * other site may frame it (so nobody can trick a click on Remove or Pause through a frame of it).
 * React sets styles through the DOM, which style-src doesn't restrict.
 */
const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; " +
    "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

export function createAppServer(options: ServerOptions): Server {
  const webDir = resolve(options.webDir);
  const now = options.now ?? (() => Date.now() / 1000);
  const scaleCache = new Map<string, { at: number; km: number | null }>();
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };

  const log = options.log ?? ((msg: string) => console.error(msg));

  // Nothing a request does may stop the server: every error ends as a response.
  return createServer((req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    handle(req, res).catch((e: unknown) => {
      log(`request ${req.method} ${(req.url ?? "").slice(0, 200)} failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      if (!res.headersSent) json(res, 500, { error: "something went wrong; the server log says what" });
      else res.destroy();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!allowedHost(req.headers.host, options.allowedHosts)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end(
        `This server doesn't answer to the name "${String(req.headers.host).slice(0, 100)}". ` +
          "Use its IP address, or add the name to ALLOWED_HOSTS.",
      );
      return;
    }
    let url: URL;
    let path: string;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
      path = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }

    if (await handleStations(req, res, url, options.stations, log)) return;

    // Everything else under /api/ is about one feed of one station: ?station=<id>&feed=<type>.
    // Without feed, the station's first; without station, the first station's.
    let feed: Feed | undefined;
    if (url.pathname.startsWith("/api/")) {
      const id = url.searchParams.get("station");
      const type = url.searchParams.get("feed");
      feed = options.stations.resolve(id, type);
      if (!feed) {
        if (!id && !options.stations.hasStations) json(res, 404, { error: "no stations yet", noStations: true });
        else json(res, 404, { error: type ? "no such feed" : "no such station" });
        return;
      }
    }

    if (url.pathname.startsWith("/api/markers")) {
      await handleMarkers(req, res, url, feed!.store, now(), options.stations.locked, log);
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end();
      return;
    }

    if (url.pathname === "/api/live") {
      const t = now();
      let scale = scaleCache.get(feed!.id);
      if (!scale || t - scale.at > 60) {
        // How far the last day reached, leaving out stray positions far beyond the rest.
        const { km } = reachExtent(positionsByRing(feed!.history.window(t - 86400, t).cells, (c) => c.positions));
        scale = { at: t, km: km || null };
        scaleCache.set(feed!.id, scale);
      }
      const windowSeconds = Number(url.searchParams.get("window") ?? 600);
      // The aircraft themselves only when asked for and allowed (SHOW_AIRCRAFT); the count always.
      const aircraft = url.searchParams.get("aircraft") === "1" && options.stations.showAircraft;
      sendJson(req, res, 200, { ...feed!.live.snapshot(t, windowSeconds, { aircraft }), scaleKm: scale.km });
      return;
    }
    if (url.pathname.startsWith("/api/history/")) {
      const send = (status: number, body: unknown) => sendJson(req, res, status, body);
      try {
        if (url.pathname === "/api/history/range") return send(200, feed!.history.range());
        const span = timeSpan(url);
        if ("error" in span) return send(400, span);
        if (url.pathname === "/api/history/series") return send(200, feed!.history.series(span.from, span.to));
        if (url.pathname === "/api/history/distance") return send(200, feed!.history.distance(span.from, span.to));
        if (url.pathname === "/api/history/window") return send(200, feed!.history.window(span.from, span.to));
        if (url.pathname === "/api/history/altitude") return send(200, feed!.history.altitude(span.from, span.to));
        if (url.pathname === "/api/history/low") return send(200, feed!.history.low(span.from, span.to));
        if (url.pathname === "/api/history/pair") {
          // The station on show against another station's feed of the same type, over the time both recorded.
          if (span.to - span.from > MAX_PAIR_S) return send(400, { error: "span too long" });
          const otherId = url.searchParams.get("other");
          const other = otherId ? options.stations.resolve(otherId, feed!.type) : undefined;
          if (!other) return send(404, { error: "no such station to compare with" });
          if (other === feed) return send(400, { error: "pick another station" });
          return send(200, pair(feed!.history, other.history, span.from, span.to, { a: feed!.receiverPosition, b: other.receiverPosition }));
        }
      } catch (e) {
        log(`${url.pathname} failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
        return send(500, { error: "couldn't read the history; the server log says why" });
      }
    }
    if (url.pathname.startsWith("/api/")) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not found" }));
      return;
    }

    // Static files; anything unknown gets index.html so client-side routes work.
    let file = normalize(join(webDir, path));
    if (file !== webDir && !file.startsWith(webDir + sep)) {
      res.writeHead(400).end();
      return;
    }
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(webDir, "index.html");
    if (!existsSync(file)) {
      res.writeHead(503, { "content-type": "text/plain" }).end("The web page hasn't been built. Run: npm run build");
      return;
    }
    const type = TYPES[extname(file)] ?? "application/octet-stream";
    const immutable = file.includes(`${sep}assets${sep}`);
    res.writeHead(200, {
      "content-type": type,
      "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
    });
    if (req.method === "HEAD") res.end();
    else createReadStream(file).on("error", () => res.destroy()).pipe(res);
  }
}
