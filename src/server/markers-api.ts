// The markers API: list, add, edit, delete, export. It only ever writes to the
// station's own database, and not at all when the settings are locked.

import type { IncomingMessage, ServerResponse } from "node:http";
import { MARKER_CATEGORIES, type MarkerRecord, type Store } from "../store/db.ts";

const MAX_BODY = 16 * 1024;
const MAX_LABEL = 120;
const MAX_NOTES = 2000;
/** Markers can't be more than a day in the future. */
const MAX_FUTURE_S = 86400;

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Writes must come from this page, not from another website the user has
 * open: require a JSON body (which makes browsers ask permission first, and
 * we never grant it) and, when the browser says where the request came from,
 * that it's this same host.
 */
export function checkSameOrigin(req: IncomingMessage): void {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin !== undefined) {
    let originHost: string;
    try {
      originHost = new URL(origin).host;
    } catch {
      throw new HttpError(403, "bad origin");
    }
    if (!host || originHost !== host) throw new HttpError(403, "requests from other sites aren't allowed");
  }
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") throw new HttpError(403, "requests from other sites aren't allowed");
}

export async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const type = req.headers["content-type"] ?? "";
  if (!type.startsWith("application/json")) throw new HttpError(415, "send JSON");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "too large");
    chunks.push(chunk as Buffer);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "not valid JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new HttpError(400, "send a JSON object");
  return body as Record<string, unknown>;
}

interface MarkerInput {
  time?: number;
  kind?: string;
  label?: string;
  notes?: string | null;
}

/** Checks a marker body. With `partial`, every field is optional. */
export function parseMarkerInput(body: Record<string, unknown>, now: number, partial: boolean): MarkerInput {
  const out: MarkerInput = {};
  if (body.time !== undefined || !partial) {
    if (typeof body.time !== "number" || !Number.isFinite(body.time)) throw new HttpError(400, "time must be epoch seconds");
    if (body.time > now + MAX_FUTURE_S) throw new HttpError(400, "time is too far in the future");
    if (body.time < 946684800) throw new HttpError(400, "time is before 2000");
    out.time = body.time;
  }
  if (body.kind !== undefined || !partial) {
    if (typeof body.kind !== "string" || !(MARKER_CATEGORIES as readonly string[]).includes(body.kind)) {
      throw new HttpError(400, `category must be one of ${MARKER_CATEGORIES.join(", ")}`);
    }
    out.kind = body.kind;
  }
  if (body.label !== undefined || !partial) {
    if (typeof body.label !== "string") throw new HttpError(400, "label must be text");
    const label = body.label.trim();
    if (label.length === 0) throw new HttpError(400, "label can't be empty");
    if (label.length > MAX_LABEL) throw new HttpError(400, `label is longer than ${MAX_LABEL} characters`);
    out.label = label;
  }
  if (body.notes !== undefined) {
    if (body.notes !== null && typeof body.notes !== "string") throw new HttpError(400, "notes must be text");
    const notes = typeof body.notes === "string" ? body.notes.trim() : null;
    if (notes && notes.length > MAX_NOTES) throw new HttpError(400, `notes are longer than ${MAX_NOTES} characters`);
    out.notes = notes || null;
  }
  return out;
}

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  // Quote everything; neutralize spreadsheet formulas.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function markersCsv(markers: MarkerRecord[]): string {
  const head = ["id", "time_utc", "time_epoch", "source", "kind", "label", "notes"];
  const rows = markers.map((m) =>
    [m.id, new Date(m.time * 1000).toISOString(), m.time, m.source, m.kind, m.label, m.notes].map(csvCell).join(","),
  );
  return [head.join(","), ...rows].join("\r\n") + "\r\n";
}

/**
 * Handles /api/markers routes. Returns false when the path isn't one of them.
 * With `locked` (LOCK_SETTINGS), markers can be read and exported but not added,
 * changed or deleted.
 */
export async function handleMarkers(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  store: Store,
  now: number,
  locked = false,
  log: (msg: string) => void = () => {},
): Promise<boolean> {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const path = url.pathname;
  if (!path.startsWith("/api/markers")) return false;

  try {
    if (locked && req.method !== "GET" && req.method !== "HEAD") throw new HttpError(403, "Settings are locked (LOCK_SETTINGS)");
    if (path === "/api/markers" && req.method === "GET") {
      send(200, store.listMarkers());
      return true;
    }
    if (path === "/api/markers/export.csv" && req.method === "GET") {
      res.writeHead(200, {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="coverage-lab-markers.csv"',
        "cache-control": "no-store",
      });
      res.end(markersCsv(store.listMarkers()));
      return true;
    }
    if (path === "/api/markers/export.json" && req.method === "GET") {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-disposition": 'attachment; filename="coverage-lab-markers.json"',
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(store.listMarkers(), null, 2));
      return true;
    }
    if (path === "/api/markers" && req.method === "POST") {
      checkSameOrigin(req);
      const input = parseMarkerInput(await readJson(req), now, false);
      send(201, store.addMarker({ time: input.time!, kind: input.kind!, label: input.label!, notes: input.notes ?? null }));
      return true;
    }
    const m = /^\/api\/markers\/(\d+)$/.exec(path);
    if (m) {
      const id = Number(m[1]);
      if (req.method === "PATCH") {
        checkSameOrigin(req);
        const updated = store.updateMarker(id, parseMarkerInput(await readJson(req), now, true));
        if (!updated) throw new HttpError(404, "no such marker");
        send(200, updated);
        return true;
      }
      if (req.method === "DELETE") {
        checkSameOrigin(req);
        if (!store.deleteMarker(id)) throw new HttpError(404, "no such marker");
        res.writeHead(204).end();
        return true;
      }
    }
    throw new HttpError(path === "/api/markers" || m ? 405 : 404, "not found");
  } catch (e) {
    if (e instanceof HttpError) send(e.status, { error: e.message });
    else {
      // Unexpected: the detail (SQLite's own text, a file path) goes to the log, not the page.
      log(`markers API ${req.method} ${path} failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      send(500, { error: "Something went wrong; the server log says what" });
    }
    return true;
  }
}
