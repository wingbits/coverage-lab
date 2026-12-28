// Types shared with the server, and the fetches. Data requests are for the
// station and feed chosen in the header (setStation), sent as ?station=<id>&feed=<type>.
export type { LiveSnapshot, LiveAircraft } from "../../src/server/live.ts";
export type { CellRow, ReachRow } from "../../src/collector/accumulator.ts";
import { fromColumns } from "../../src/server/columns.ts";
import type { LiveSnapshot } from "../../src/server/live.ts";

let currentStation: string | null = null;
let currentFeed: string | null = null;

/** The station and feed data requests are for. Pages are keyed on them, so they reload when either changes. */
export function setStation(id: string | null, feed: string | null): void {
  currentStation = id;
  currentFeed = feed;
}

/** A station's feed other than the one on show (Compare's second station). */
export interface Target {
  station: string;
  feed: string | null;
}

/** Add the current station and feed (or another's) to an API path, e.g. for export links. */
export function withStation(path: string, target?: Target): string {
  const station = target ? target.station : currentStation;
  const feedType = target ? target.feed : currentFeed;
  if (!station) return path;
  const feed = feedType ? `&feed=${encodeURIComponent(feedType)}` : "";
  return `${path}${path.includes("?") ? "&" : "?"}station=${encodeURIComponent(station)}${feed}`;
}

/** With `aircraft`, the aircraft in view too (only given when the install allows it: SHOW_AIRCRAFT). */
export async function fetchLive(windowSeconds: number, aircraft: boolean, signal?: AbortSignal): Promise<LiveSnapshot> {
  const res = await fetch(withStation(`/api/live?window=${windowSeconds}${aircraft ? "&aircraft=1" : ""}&columns=1`), { signal, cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return fromColumns(await res.json()) as LiveSnapshot;
}

export type { AltitudeResult, DistancePoint, HistoryRange, LowResult, Series, WindowResult, BlockSummary, StatsPoint, MarkerRow } from "../../src/server/history.ts";
import type { AltitudeResult, DistancePoint, HistoryRange, LowResult, Series, WindowResult } from "../../src/server/history.ts";

async function getJson<T>(path: string, signal?: AbortSignal, target?: Target): Promise<T> {
  // The smaller wire format (columns.ts), turned straight back into rows.
  const res = await fetch(withStation(`${path}${path.includes("?") ? "&" : "?"}columns=1`, target), { signal, cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return fromColumns(await res.json()) as T;
}

export const fetchRange = (signal?: AbortSignal) => getJson<HistoryRange>("/api/history/range", signal);
export const fetchDistance = (from: number, to: number, signal?: AbortSignal, target?: Target) =>
  getJson<{ tier: string; points: DistancePoint[] }>(`/api/history/distance?from=${Math.floor(from)}&to=${Math.ceil(to)}`, signal, target);
export const fetchSeries = (from: number, to: number, signal?: AbortSignal, target?: Target) =>
  getJson<Series>(`/api/history/series?from=${Math.floor(from)}&to=${Math.ceil(to)}`, signal, target);
export const fetchWindow = (from: number, to: number, signal?: AbortSignal) =>
  getJson<WindowResult>(`/api/history/window?from=${Math.floor(from)}&to=${Math.ceil(to)}`, signal);

/** Each cell's positions below 10,000 ft by 1,000 ft, for the 3D view. */
export const fetchLow = (from: number, to: number, signal?: AbortSignal) =>
  getJson<LowResult>(`/api/history/low?from=${Math.floor(from)}&to=${Math.ceil(to)}`, signal);

export const fetchAltitude = (from: number, to: number, signal?: AbortSignal, target?: Target) =>
  getJson<AltitudeResult>(`/api/history/altitude?from=${Math.floor(from)}&to=${Math.ceil(to)}`, signal, target);

export type { PairResult, PairSide, PairChunk } from "../../src/server/pair.ts";
import type { PairResult } from "../../src/server/pair.ts";
/** The station on show against another station's feed of the same type, over the time both recorded. */
export const fetchPair = (other: string, from: number, to: number, signal?: AbortSignal) =>
  getJson<PairResult>(`/api/history/pair?other=${encodeURIComponent(other)}&from=${Math.floor(from)}&to=${Math.ceil(to)}`, signal);

export type { MarkerRecord } from "../../src/store/db.ts";
import type { MarkerRecord } from "../../src/store/db.ts";

class ApiError extends Error {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
  constructor(status: number, message: string, body: Record<string, unknown> | null) {
    super(message);
    this.status = status;
    this.body = body;
  }
}
export { ApiError };

async function send<T>(method: string, path: string, body?: unknown, station = true): Promise<T> {
  const res = await fetch(station ? withStation(path) : path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    throw new ApiError(res.status, typeof err?.error === "string" ? err.error : `HTTP ${res.status}`, err);
  }
  return (res.status === 204 ? null : await res.json()) as T;
}

export interface MarkerInput {
  time?: number;
  kind?: string;
  label?: string;
  notes?: string | null;
}

export const listMarkers = (signal?: AbortSignal, target?: Target) => getJson<MarkerRecord[]>("/api/markers", signal, target);
export const addMarker = (m: Required<Pick<MarkerInput, "time" | "kind" | "label">> & MarkerInput) => send<MarkerRecord>("POST", "/api/markers", m);
export const updateMarker = (id: number, m: MarkerInput) => send<MarkerRecord>("PATCH", `/api/markers/${id}`, m);
export const deleteMarker = (id: number) => send<null>("DELETE", `/api/markers/${id}`);

// --- Stations ---------------------------------------------------------------

export type { StationStatus, FeedRow, TestResult } from "../../src/stations/manager.ts";
import type { DemoStatus, StationStatus, TestResult } from "../../src/stations/manager.ts";
export type { DemoStatus };
export type { TimeZoneStatus } from "../../src/stations/time-zone.ts";
import type { TimeZoneStatus } from "../../src/stations/time-zone.ts";
export type { FeedType } from "../../src/stations/feed-types.ts";
import type { FeedType } from "../../src/stations/feed-types.ts";

export type StationRow = StationStatus;
export type { DiskGuardStatus } from "../../src/stations/disk-guard.ts";
import type { DiskGuardStatus } from "../../src/stations/disk-guard.ts";
export interface StationList {
  locked: boolean;
  /** SHOW_AIRCRAFT: whether the Live page may show the aircraft in view. */
  showAircraft: boolean;
  stations: StationRow[];
  /** The free-space floor: whether new history is being saved. Null when the drive can't be read. */
  saving: DiskGuardStatus | null;
  /** While the demo stations are being made. */
  demo: DemoStatus | null;
  /** The zone hours and days are counted in. */
  timeZone: TimeZoneStatus;
}

export async function fetchStations(signal?: AbortSignal): Promise<StationList> {
  const res = await fetch("/api/stations", { signal, cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as StationList;
}
export type { BackupInfo, SystemInfo } from "../../src/stations/manager.ts";
import type { SystemInfo } from "../../src/stations/manager.ts";
export async function fetchSystem(signal?: AbortSignal): Promise<SystemInfo> {
  const res = await fetch("/api/stations/system", { signal, cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as SystemInfo;
}
export const testAddress = (address: string, stationId?: string, type: FeedType = "adsb") => send<TestResult>("POST", "/api/stations/test", { address, stationId, type }, false);
export const addStation = (s: { name: string; address: string; type?: FeedType; allowDuplicate?: boolean }) => send<StationStatus>("POST", "/api/stations", s, false);
export const renameStation = (id: string, name: string) => send<StationStatus>("PATCH", `/api/stations/${id}`, { name }, false);
export async function fetchDemo(signal?: AbortSignal): Promise<DemoStatus | null> {
  const res = await fetch("/api/stations/demo", { signal, cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return ((await res.json()) as { demo: DemoStatus | null }).demo;
}
export const addDemo = () => send<DemoStatus>("POST", "/api/stations/demo", {}, false);
export const removeDemo = () => send<{ freedBytes: number }>("DELETE", "/api/stations/demo", {}, false);
export const setTimeZone = (zone: string) => send<TimeZoneStatus>("PUT", "/api/stations/time-zone", { zone }, false);
export const removeStation = (id: string) => send<{ freedBytes: number }>("DELETE", `/api/stations/${id}`, undefined, false);
/** Delete the copies kept from before upgrades. `confirm` is what was typed: the server wants "DELETE". */
export const deleteBackups = (confirm: string) => send<{ freedBytes: number; deleted: number }>("DELETE", "/api/stations/backups", { confirm }, false);
const feedPath = (id: string, type: FeedType) => `/api/stations/${id}/feeds/${type}`;
export const readdressFeed = (id: string, type: FeedType, address: string) => send<StationStatus>("PATCH", feedPath(id, type), { address }, false);
export const pauseFeed = (id: string, type: FeedType) => send<StationStatus>("POST", `${feedPath(id, type)}/pause`, {}, false);
export const resumeFeed = (id: string, type: FeedType) => send<StationStatus>("POST", `${feedPath(id, type)}/resume`, {}, false);
