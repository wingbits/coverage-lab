// The time zone hours and days are counted in. TIME_ZONE (or TZ) sets it; otherwise it's
// the one chosen on the page, saved in the data folder; otherwise this machine's. In Docker
// on Windows or macOS "this machine" is Docker's own Linux VM, on UTC, so the page offers
// the browser's zone instead.

import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type TimeZoneSource = "env" | "saved" | "machine";

export interface TimeZoneStatus {
  zone: string;
  source: TimeZoneSource;
}

const FILE = "time-zone.json";

/** The zone's own name ("Asia/Calcutta" → "Asia/Kolkata" is left to Intl), or null when it isn't one. */
export function checkZone(v: unknown): string | null {
  if (typeof v !== "string" || !v || v.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(v)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: v }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

export function readSavedZone(dataDir: string): string | null {
  const path = join(dataDir, FILE);
  if (!existsSync(path)) return null;
  try {
    const d = JSON.parse(readFileSync(path, "utf8")) as { version?: number; zone?: unknown };
    return d?.version === 1 ? checkZone(d.zone) : null;
  } catch {
    return null;
  }
}

export function writeSavedZone(dataDir: string, zone: string): void {
  const path = join(dataDir, FILE);
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeFileSync(fd, JSON.stringify({ version: 1, zone }) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}
