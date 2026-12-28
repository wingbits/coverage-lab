// Where the feed comes from: a receiver's data folder over HTTP, or a local
// folder (e.g. /run/readsb mounted into the container). Only ever reads, and
// only the few files named here.

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { decodeBinCraftZstd } from "../collector/bincraft.ts";
import { parseAircraftFeed } from "../collector/feed.ts";
import { validLatLon, type LatLon } from "../collector/geo.ts";

/** The only files the tool ever asks a receiver for. */
export const FEED_FILES = ["receiver.json", "aircraft.json", "aircraft.binCraft.zst", "stats.json"] as const;
export type FeedFile = (typeof FEED_FILES)[number];

export type SourceErrorCode =
  | "refused"
  | "timeout"
  | "unknown_host"
  | "unreachable"
  | "certificate"
  | "not_found"
  | "forbidden"
  | "http"
  | "too_big"
  | "not_json"
  | "other";

/** Receiver software versions run to about 80 characters ("3.14.1682 wiedehopf git: …"). */
const MAX_VERSION = 120;

/** Text from a receiver, safe to log and show: control characters removed, at most `max` characters. */
export function printable(s: string, max: number): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, max);
}

/**
 * A failed read, with a reason worth showing to a person. The message is always one of a fixed set,
 * so the page can't be used to learn more about a network than whether something answered; anything
 * more (an unusual error's own text, which can name TLS certificates) is in `detail`, for the log only.
 */
export class SourceError extends Error {
  readonly code: SourceErrorCode;
  readonly detail: string | undefined;
  constructor(code: SourceErrorCode, message: string, detail?: string) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

/** For the log: the message, and the detail kept from the page. */
export function errorForLog(e: unknown): string {
  if (e instanceof SourceError) return e.detail ? `${e.message} (${e.detail})` : e.message;
  return e instanceof Error ? e.message : String(e);
}

/** An error the page may show: a SourceError's fixed message, or a fixed line with the detail kept for the log. */
function toSourceError(e: unknown, file: string): SourceError {
  if (e instanceof SourceError) return e;
  return new SourceError("other", `${file} couldn't be read (the details are in the server log)`, e instanceof Error ? e.message : String(e));
}

export interface FeedSource {
  /** Human-readable location, e.g. a URL or folder path. */
  readonly location: string;
  getBytes(file: FeedFile): Promise<Uint8Array>;
  getJson(file: FeedFile): Promise<unknown>;
}

const DEFAULT_TIMEOUT_MS = 2000;
/** A snapshot of a very busy receiver is a few MB as JSON; anything far bigger isn't a receiver. */
const MAX_BYTES = 16 * 1024 * 1024;

/** Read a response body, stopping as soon as it passes MAX_BYTES (a body without a length can't be checked up front). */
async function readCapped(res: Response, file: string): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new SourceError("too_big", `${file} is too big to be receiver data`);
    }
    chunks.push(value);
  }
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

function parseJson(bytes: Uint8Array, file: string): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new SourceError("not_json", `${file} isn't JSON`);
  }
}

/** Node's codes for a certificate it won't trust: self-signed, from a private authority, expired, or for another name. */
const CERT_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_UNTRUSTED",
  "CERT_REVOKED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/**
 * Where a redirect may lead: only from http:// to https:// on the same host and path (the port may
 * change), as a web server does when it moves everything to HTTPS. Anything else is not followed.
 */
export function httpsUpgrade(from: string, location: string | null): string | null {
  if (!location) return null;
  let a: URL, b: URL;
  try {
    a = new URL(from);
    b = new URL(location, from);
  } catch {
    return null;
  }
  if (a.protocol !== "http:" || b.protocol !== "https:" || a.hostname !== b.hostname || a.pathname !== b.pathname) return null;
  return b.toString();
}

function networkError(e: unknown, file: string, timeoutMs: number): SourceError {
  if (e instanceof SourceError) return e;
  const name = e instanceof Error ? e.name : "";
  if (name === "TimeoutError" || name === "AbortError") return new SourceError("timeout", `no answer within ${timeoutMs / 1000} s`);
  const code = (e as { cause?: { code?: string } })?.cause?.code;
  if (code === "ECONNREFUSED") return new SourceError("refused", "connection refused: nothing is listening on that port");
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new SourceError("unknown_host", "that host name wasn't found");
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "EHOSTDOWN") return new SourceError("unreachable", "that address can't be reached");
  if (code !== undefined && CERT_CODES.has(code)) return new SourceError("certificate", "the receiver's HTTPS certificate isn't trusted", code);
  if (code === "ECONNRESET") return new SourceError("other", `the connection was dropped while reading ${file}`);
  const cause = (e as { cause?: { message?: string } })?.cause?.message;
  return new SourceError("other", `${file} couldn't be read (the details are in the server log)`, cause ?? (e instanceof Error ? e.message : String(e)));
}

export class HttpSource implements FeedSource {
  private base: string;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, timeoutMs = DEFAULT_TIMEOUT_MS) {
    this.base = baseUrl.endsWith("/") ? baseUrl : baseUrl + "/";
    this.timeoutMs = timeoutMs;
  }

  /** The data folder's URL: https:// once the receiver has redirected there. */
  get location(): string {
    return this.base;
  }

  async getBytes(file: FeedFile): Promise<Uint8Array> {
    try {
      const url = this.base + file;
      let res = await fetch(url, { signal: AbortSignal.timeout(this.timeoutMs), redirect: "manual" });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        const to = httpsUpgrade(url, res.headers.get("location"));
        if (!to) throw new SourceError("http", `${file}: redirected elsewhere (HTTP ${res.status}); enter the address it redirects to`);
        res = await fetch(to, { signal: AbortSignal.timeout(this.timeoutMs), redirect: "error" });
        // The whole folder has moved: ask there from now on.
        if (res.ok) this.base = to.slice(0, to.length - file.length);
      }
      if (!res.ok) {
        // Let go of the connection now, not when it's garbage collected.
        await res.body?.cancel().catch(() => {});
        if (res.status === 404) throw new SourceError("not_found", `${file}: not found (404)`);
        if (res.status === 403) throw new SourceError("forbidden", `${file}: 403 Forbidden`);
        throw new SourceError("http", `${file}: HTTP ${res.status}`);
      }
      const length = Number(res.headers.get("content-length"));
      if (length > MAX_BYTES) {
        await res.body?.cancel().catch(() => {});
        throw new SourceError("too_big", `${file} is too big to be receiver data`);
      }
      return await readCapped(res, file);
    } catch (e) {
      throw networkError(e, file, this.timeoutMs);
    }
  }

  async getJson(file: FeedFile): Promise<unknown> {
    return parseJson(await this.getBytes(file), file);
  }
}

export class FolderSource implements FeedSource {
  readonly location: string;
  private readonly timeoutMs: number;

  constructor(folder: string, timeoutMs = DEFAULT_TIMEOUT_MS) {
    this.location = folder;
    this.timeoutMs = timeoutMs;
  }

  async getBytes(file: FeedFile): Promise<Uint8Array> {
    const path = join(this.location, file);
    try {
      // Only a plain file, of a size a receiver writes: a FIFO or device by that name could block or never end.
      const s = await stat(path);
      if (!s.isFile()) throw new SourceError("other", `${file} isn't a plain file`);
      if (s.size > MAX_BYTES) throw new SourceError("too_big", `${file} is too big to be receiver data`);
      const bytes = await readFile(path, { signal: AbortSignal.timeout(this.timeoutMs) });
      if (bytes.byteLength > MAX_BYTES) throw new SourceError("too_big", `${file} is too big to be receiver data`);
      return bytes;
    } catch (e) {
      if (e instanceof SourceError) throw e;
      const name = e instanceof Error ? e.name : "";
      if (name === "AbortError" || name === "TimeoutError") throw new SourceError("timeout", `${file} wasn't read within ${this.timeoutMs / 1000} s`);
      const code = (e as { code?: string }).code;
      if (code === "ENOENT") throw new SourceError("not_found", `${file}: no such file`);
      if (code === "EACCES") throw new SourceError("forbidden", `${file}: permission denied`);
      throw new SourceError("other", `${file} couldn't be read (the details are in the server log)`, e instanceof Error ? e.message : String(e));
    }
  }

  async getJson(file: FeedFile): Promise<unknown> {
    return parseJson(await this.getBytes(file), file);
  }
}

// --- What the user typed -----------------------------------------------------

export type ParsedInput =
  | { kind: "folder"; folder: string }
  | { kind: "url"; urls: string[] }
  | { kind: "host"; host: string; urls: string[] }
  | { kind: "invalid"; reason: string };

const LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
const HOST_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);
const IPV6_RE = /^\[[0-9A-Fa-f:.]+\]$/;

/** Data folder URLs to try, all at once, when given only a host or IP (optionally with a port). */
export function candidateUrls(host: string): string[] {
  if (/:\d+$/.test(host)) return [`http://${host}/data/`, `http://${host}/tar1090/data/`];
  return [
    `http://${host}:8504/data/`, // Hyfix (Wingbits client)
    `http://${host}/tar1090/data/`, // readsb + tar1090
    `http://${host}:8080/data/`, // Docker ultrafeeder, adsb.im; older dump1090-fa
    `http://${host}/skyaware/data/`, // dump1090-fa / PiAware
  ];
}

/** Turn what the user typed into the places to look. */
export function parseInput(input: string): ParsedInput {
  const t = input.trim();
  if (!t) return { kind: "invalid", reason: "Enter the receiver's IP address or host name." };
  if (t.startsWith("/") || t.startsWith("./")) return { kind: "folder", folder: t };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
    let u: URL;
    try {
      u = new URL(t);
    } catch {
      return { kind: "invalid", reason: "That URL isn't valid." };
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return { kind: "invalid", reason: "Only http:// and https:// addresses work." };
    if (u.username || u.password) return { kind: "invalid", reason: "Leave the user name and password out of the address." };
    u.search = "";
    u.hash = "";
    // A pasted file or map URL: look in its folder, and in data/ under it.
    let path = u.pathname.replace(/[^/]*\.(json|zst|html)$/i, "");
    if (!path.endsWith("/")) path += "/";
    u.pathname = path;
    const base = u.toString();
    return { kind: "url", urls: /\/data\/$/.test(path) ? [base] : [base, base + "data/"] };
  }
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(t);
  const name = m?.[1] ?? "";
  const port = m?.[2];
  if (!HOST_RE.test(name) && !IPV6_RE.test(name)) return { kind: "invalid", reason: "That doesn't look like an IP address, host name, URL or folder." };
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return { kind: "invalid", reason: "The port must be between 1 and 65535." };
  const host = port ? `${name}:${port}` : name;
  return { kind: "host", host, urls: candidateUrls(host) };
}

/** 169.254.0.0/16 and fe80::/10, where cloud metadata services live and no receiver ever is. */
export function isLinkLocal(ip: string): boolean {
  const a = ip.toLowerCase().replace(/^\[|\]$/g, "").replace(/^::ffff:/, "");
  if (isIP(a) === 4) return a.startsWith("169.254.");
  return isIP(a) === 6 && /^fe[89ab][0-9a-f]?:/.test(a);
}

/** Whether a URL's host is, or a name for, a link-local address. A name that can't be looked up isn't. */
async function linkLocalHost(url: string): Promise<boolean> {
  const host = new URL(url).hostname;
  if (isIP(host.replace(/^\[|\]$/g, ""))) return isLinkLocal(host);
  try {
    return (await lookup(host, { all: true })).some((r) => isLinkLocal(r.address));
  } catch {
    return false;
  }
}

/** Where receiver software writes its data folder; mounted at the same place in Docker. */
const PAGE_FOLDER_ROOT = "/run";

/**
 * Whether the page may use this folder: only under /run, where readsb, dump1090-fa and tar1090 write,
 * after following symlinks and "..". FEED and FEEDS may name any folder: whoever sets the environment
 * runs the machine already. A folder that doesn't exist is judged by its path as written, resolved.
 */
export async function pageMayUseFolder(folder: string): Promise<boolean> {
  const root = await realpath(PAGE_FOLDER_ROOT).catch(() => PAGE_FOLDER_ROOT);
  const full = await realpath(folder).catch(() => resolve(folder));
  return full === root || full.startsWith(root + "/");
}

export const FOLDER_NOT_ALLOWED =
  "On the page, a folder has to be under /run, such as /run/readsb or /run/dump1090-fa: mount it there in Docker, or set it with FEED or FEEDS in the environment.";

export function isLoopback(input: string): boolean {
  const t = input.trim().toLowerCase().replace(/^https?:\/\//, "");
  if (t.startsWith("[::1]")) return true;
  const name = t.replace(/[:/].*$/, "");
  return name === "localhost" || name.startsWith("127.");
}

// --- Checking a feed ----------------------------------------------------------

export type Software = "readsb" | "dump1090";
export type FeedFormat = "bincraft" | "json";

export interface FeedCheck {
  ok: boolean;
  location: string;
  /** What to know, in plain words. */
  notes: string[];
  /** The main failure, when there was one. */
  error?: { code: SourceErrorCode | "no_position" | "not_receiver"; message: string; /** For the log only. */ detail?: string };
  software?: Software;
  version?: string;
  /** The format the collector will poll. */
  format?: FeedFormat;
  /** Whether the receiver offers the compressed snapshot at all. */
  binCraftOffered?: boolean;
  aircraft?: number;
  /** Aircraft with a position. */
  withPosition?: number;
  /** Whether the receiver's own position is set, and whether it looks rounded (dump1090-fa does by default). */
  receiverPosition?: "exact" | "rounded" | "missing";
  hasGain?: boolean;
  refreshMs?: number;
  /** Size of one snapshot in each format, bytes. */
  jsonBytes?: number;
  binCraftBytes?: number;
}

function decimals(n: number): number {
  const s = String(n);
  const i = s.indexOf(".");
  return i < 0 ? 0 : s.length - i - 1;
}

/** Where the receiver is, from receiver.json; null if not set or unreadable. Never logged or returned to the page. */
export async function readReceiverPosition(source: FeedSource): Promise<LatLon | null> {
  try {
    const r = (await source.getJson("receiver.json")) as Record<string, unknown> | null;
    return r ? validLatLon(r.lat, r.lon) : null;
  } catch {
    return null;
  }
}

/**
 * When the decoder started (stats.json's total.start), to tell receivers apart:
 * two receivers at the same site have nearly the same position, but never the
 * same start time. Null if it can't be read.
 */
export async function readStartedAt(source: FeedSource): Promise<number | null> {
  try {
    const s = (await source.getJson("stats.json")) as { total?: { start?: unknown } } | null;
    const v = s?.total?.start;
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

/** Fetch the feed once and describe what's there. Used when adding a station and by the Test button. */
export async function checkFeed(source: FeedSource): Promise<FeedCheck> {
  const check = await checkFeedAt(source);
  // A redirect to https:// changes where the source reads from.
  check.location = source.location;
  return check;
}

async function checkFeedAt(source: FeedSource): Promise<FeedCheck> {
  const check: FeedCheck = { ok: false, location: source.location, notes: [] };
  const fail = (code: NonNullable<FeedCheck["error"]>["code"], message: string, detail?: string) => {
    check.error = detail ? { code, message, detail } : { code, message };
    return check;
  };

  // receiver.json: what software, what it offers, and whether its position is set.
  // The position itself is never returned or logged.
  let receiver: Record<string, unknown> | null = null;
  try {
    const r = await source.getJson("receiver.json");
    if (!r || typeof r !== "object" || Array.isArray(r)) return fail("not_receiver", "receiver.json here isn't receiver data");
    receiver = r as Record<string, unknown>;
  } catch (e) {
    const err = toSourceError(e, "receiver.json");
    // A network failure says all there is to say about this address.
    if (err.code !== "not_found" && err.code !== "not_json") return fail(err.code, err.message, err.detail);
    check.notes.push("there's no receiver.json here, so the software and its position are unknown");
  }
  let pos: LatLon | null = null;
  if (receiver) {
    // From the receiver, so shown and logged only as printable text, and not too much of it.
    const version = typeof receiver.version === "string" ? printable(receiver.version, MAX_VERSION) || undefined : undefined;
    check.version = version;
    check.software = receiver.readsb === true || /readsb|wiedehopf/i.test(version ?? "") ? "readsb" : "dump1090";
    if (typeof receiver.refresh === "number") check.refreshMs = receiver.refresh;
    check.binCraftOffered = receiver.binCraft === true && receiver.zstd === true;
    pos = validLatLon(receiver.lat, receiver.lon);
    check.receiverPosition = !pos ? "missing" : decimals(pos.lat) <= 2 && decimals(pos.lon) <= 2 ? "rounded" : "exact";
  }

  // aircraft.json: always read once, to count what's there.
  let withDistance = 0;
  try {
    const bytes = await source.getBytes("aircraft.json");
    check.jsonBytes = bytes.byteLength;
    let feed;
    try {
      feed = parseAircraftFeed(JSON.parse(new TextDecoder().decode(bytes)));
    } catch {
      return fail("not_receiver", "aircraft.json here isn't receiver data");
    }
    check.aircraft = feed.aircraft.length;
    check.withPosition = feed.aircraft.filter((a) => a.lat !== undefined && a.lon !== undefined).length;
    withDistance = feed.aircraft.filter((a) => a.r_dst !== undefined).length;
  } catch (e) {
    const err = toSourceError(e, "aircraft.json");
    return fail(err.code, err.message, err.detail);
  }
  check.format = "json";

  // The compressed snapshot, when offered.
  if (check.binCraftOffered) {
    try {
      const bytes = await source.getBytes("aircraft.binCraft.zst");
      const bin = decodeBinCraftZstd(bytes);
      check.binCraftBytes = bytes.byteLength;
      check.format = "bincraft";
      if (!pos && bin.receiver) {
        pos = bin.receiver;
        check.receiverPosition = "exact";
      }
    } catch (e) {
      check.notes.push(`the compressed feed is offered but couldn't be read (${toSourceError(e, "aircraft.binCraft.zst").message}), so the uncompressed one will be used`);
    }
  }

  try {
    const stats = (await source.getJson("stats.json")) as Record<string, unknown>;
    const last1min = (stats?.last1min ?? {}) as Record<string, unknown>;
    const local = (last1min.local ?? {}) as Record<string, unknown>;
    const adaptive = (stats?.adaptive ?? {}) as Record<string, unknown>;
    check.hasGain = [stats?.gain_db, local.gain_db, adaptive.gain_db].some((g) => typeof g === "number");
    if (!check.hasGain) check.notes.push("stats.json has no gain, so gain changes won't be marked");
  } catch {
    check.notes.push("there's no stats.json, so gain, signal and noise won't be shown");
  }

  if (!pos && withDistance === 0) {
    check.receiverPosition = "missing";
    return fail(
      "no_position",
      "the receiver's own position isn't set, so distance and bearing can't be worked out and the charts would stay empty",
    );
  }
  if (check.receiverPosition === "rounded") {
    check.notes.push(
      "the receiver's position is rounded to about 1 km, so coverage close in is approximate (within about 20 km a bearing can be off by a slice). For dump1090-fa, start it with --json-location-accuracy 2 to send the exact position",
    );
  }
  if (check.aircraft === 0) check.notes.push("the feed works but has no aircraft right now");
  check.ok = true;
  return check;
}

export interface Discovery {
  source: FeedSource | null;
  check: FeedCheck | null;
  /** Every place tried, in order. */
  tried: FeedCheck[];
  /** Advice when nothing worked. */
  hints: string[];
}

/**
 * Turn what the user typed into a working source. A bare host or IP tries the
 * known data folder URLs all at once; the first in the list that works wins.
 */
export async function discover(input: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Discovery> {
  const parsed = parseInput(input);
  if (parsed.kind === "invalid") return { source: null, check: null, tried: [], hints: [parsed.reason] };
  if (parsed.kind !== "folder" && (await linkLocalHost(parsed.urls[0]!))) {
    return { source: null, check: null, tried: [], hints: ["That's a link-local address (169.254.x.x or fe80::), where no receiver is. Use the receiver's network IP address."] };
  }

  const sources: FeedSource[] =
    parsed.kind === "folder" ? [new FolderSource(parsed.folder, timeoutMs)] : parsed.urls.map((u) => new HttpSource(u, timeoutMs));
  const tried = await Promise.all(sources.map((s) => checkFeed(s)));
  const i = tried.findIndex((c) => c.ok);
  if (i >= 0) return { source: sources[i]!, check: tried[i]!, tried, hints: [] };

  const hints: string[] = [];
  const codes = new Set(tried.map((c) => c.error?.code));
  if (parsed.kind === "folder") {
    const exists = await stat(parsed.folder).then((s) => s.isDirectory(), () => false);
    hints.push(
      exists
        ? "The folder is there but has no receiver data in it. Check that it's the folder readsb or dump1090-fa writes to, such as /run/readsb or /run/dump1090-fa."
        : "That folder doesn't exist here. If Coverage Lab runs in Docker, the folder has to be mounted into the container, for example -v /run/readsb:/run/readsb:ro.",
    );
  }
  if (isLoopback(input)) {
    hints.push("Inside Docker, localhost is the container itself, not this machine. Use the machine's network IP address, host.docker.internal, or run the container with host networking.");
  }
  if (codes.has("forbidden")) {
    hints.push(
      "The receiver's web server answered 403 Forbidden: it isn't allowed to read the data files. This can happen after the receiver software is restarted by hand with a strict umask; restarting it the normal way usually fixes it.",
    );
  }
  if (codes.has("no_position")) hints.push("Set the station's location on the receiver, then test again.");
  if (codes.has("certificate")) {
    hints.push("The receiver's HTTPS certificate isn't trusted, which is usual for a self-signed one. Use its http:// address if it has one.");
  }
  if (codes.has("unknown_host")) hints.push("That host name wasn't found. Try the receiver's IP address instead.");
  if (parsed.kind !== "folder" && tried.every((c) => c.error?.code === "timeout" || c.error?.code === "unreachable")) {
    hints.push("Nothing answered at that address. Check that it's right and that this machine can reach it (the same network, or Tailscale connected).");
  }
  return { source: null, check: null, tried, hints };
}
