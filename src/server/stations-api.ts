// The stations API: list, test an address, add, change and remove stations, and
// add, readdress, pause, resume and remove their feeds (one of each type):
//   /api/stations/<id>                      PATCH (rename), DELETE
//   /api/stations/<id>/feeds                POST (add a feed of another type)
//   /api/stations/<id>/feeds/<type>         PATCH (address), DELETE
//   /api/stations/<id>/feeds/<type>/pause   POST, and /resume
//   /api/stations/demo                      POST (make the demo stations), DELETE (remove them)
//   /api/stations/time-zone                 PUT (the zone hours and days are counted in)
// Writes follow the same rules as markers: a JSON body, from this page only.

import type { IncomingMessage, ServerResponse } from "node:http";
import { StationError, type Stations, type TestResult } from "../stations/manager.ts";
import { isFeedType } from "../stations/feed-types.ts";
import { checkSameOrigin, HttpError, readJson } from "./markers-api.ts";

/** Only what the page needs from a test; never the receiver position or decoder start time. */
function publicTest(t: TestResult & { startedAt?: number }): TestResult {
  const { startedAt: _startedAt, ...rest } = t;
  return rest;
}

export async function handleStations(req: IncomingMessage, res: ServerResponse, url: URL, stations: Stations, log: (msg: string) => void = () => {}): Promise<boolean> {
  const path = url.pathname;
  if (path !== "/api/stations" && !path.startsWith("/api/stations/")) return false;
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };

  try {
    if (path === "/api/stations" && req.method === "GET") {
      send(200, { locked: stations.locked, showAircraft: stations.showAircraft, stations: stations.statuses(), saving: stations.saving(), demo: stations.demoStatus(), timeZone: stations.timeZone() });
      return true;
    }
    // The demo's progress while it's being made: asked often by the progress bar, so nothing else.
    if (path === "/api/stations/demo" && req.method === "GET") {
      send(200, { demo: stations.demoStatus() });
      return true;
    }
    // The disk and each station's size now and at its limits. ("system" can't be a station id: those are 8+ characters.)
    if (path === "/api/stations/system" && req.method === "GET") {
      send(200, stations.system());
      return true;
    }
    if (req.method === "GET") throw new HttpError(path === "/api/stations/test" ? 405 : 404, "not found");

    checkSameOrigin(req);
    if (path === "/api/stations/test" && req.method === "POST") {
      // Testing makes the server fetch an address the visitor chose, so it's a setting like the rest.
      if (stations.locked) throw new StationError(403, "Settings are locked (LOCK_SETTINGS)");
      const body = await readJson(req);
      if (typeof body.address !== "string" || !body.address.trim() || body.address.length > 300) throw new HttpError(400, "Enter the receiver's address");
      const except = typeof body.stationId === "string" ? body.stationId : undefined;
      if (body.type !== undefined && !isFeedType(body.type)) throw new HttpError(400, "This version can't read that kind of feed");
      send(200, publicTest(await stations.pageTest(body.address, except, body.type ?? "adsb")));
      return true;
    }
    // Deleting the copies kept from before upgrades: the body must say DELETE, as typed on the page.
    if (path === "/api/stations/backups" && req.method === "DELETE") {
      const body = await readJson(req);
      if (body.confirm !== "DELETE") throw new HttpError(400, "Type DELETE to confirm");
      send(200, await stations.deleteBackups());
      return true;
    }
    // The zone hours and days are counted in. ("time-zone" can't be a station id: it has a dash.)
    if (path === "/api/stations/time-zone" && req.method === "PUT") {
      send(200, await stations.setTimeZone(await readJson(req)));
      return true;
    }
    // The demo stations. ("demo" can't be a station id: those are 8+ characters.)
    if (path === "/api/stations/demo" && (req.method === "POST" || req.method === "DELETE")) {
      await readJson(req);
      if (req.method === "POST") send(202, stations.addDemo());
      else send(200, await stations.removeDemo());
      return true;
    }
    if (path === "/api/stations" && req.method === "POST") {
      send(201, await stations.add(await readJson(req)));
      return true;
    }
    const m = /^\/api\/stations\/([a-z0-9]{8,32})(?:\/feeds(?:\/([a-z0-9]{2,12})(\/pause|\/resume)?)?)?$/.exec(path);
    if (!m) throw new HttpError(404, "not found");
    const [, id, type, action] = m as unknown as [string, string, string | undefined, string | undefined];
    const feedsPath = path.endsWith("/feeds");
    if (feedsPath) {
      if (req.method !== "POST") throw new HttpError(405, "not allowed");
      send(201, await stations.addFeed(id, await readJson(req)));
      return true;
    }
    if (type !== undefined) {
      if (action && req.method === "POST") {
        await readJson(req);
        send(200, action === "/pause" ? await stations.pause(id, type) : await stations.resume(id, type));
        return true;
      }
      if (!action && req.method === "PATCH") {
        send(200, await stations.updateFeed(id, type, await readJson(req)));
        return true;
      }
      if (!action && req.method === "DELETE") {
        send(200, await stations.removeFeed(id, type));
        return true;
      }
      throw new HttpError(405, "not allowed");
    }
    if (req.method === "PATCH") {
      send(200, await stations.update(id, await readJson(req)));
      return true;
    }
    if (req.method === "DELETE") {
      send(200, await stations.remove(id));
      return true;
    }
    throw new HttpError(405, "not allowed");
  } catch (e) {
    if (e instanceof StationError) {
      const detail = e.detail?.test ? { ...e.detail, test: publicTest(e.detail.test as TestResult) } : e.detail;
      send(e.status, { error: e.message, ...detail });
    } else if (e instanceof HttpError) send(e.status, { error: e.message });
    else {
      // Unexpected: the detail (SQLite's own text, a file path) goes to the log, not the page.
      log(`stations API ${req.method} ${url.pathname} failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      send(500, { error: "Something went wrong; the server log says what" });
    }
    return true;
  }
}
