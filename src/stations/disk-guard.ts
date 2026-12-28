// The free-space floor: when the drive holding the data runs low, stop saving
// new history, so the tool never fills the card under the station's own
// software. Live keeps working, nothing is deleted, and saving starts again by
// itself once there's room.
//
// The floor is 1 GB or 5% of the drive, whichever is larger (MIN_FREE_MB sets
// it instead). Saving starts again only with some room above the floor, so it
// doesn't flip on and off as a period is written and old data is removed.

import { statfsSync } from "node:fs";

const GB = 1024 ** 3;
const MB = 1024 ** 2;
/** Read the drive again when the last reading is older than this. */
const FRESH_S = 10;

export interface DiskReading {
  totalBytes: number;
  freeBytes: number;
}

export interface DiskGuardStatus {
  /** True while new history isn't being saved. */
  stopped: boolean;
  /** When saving stopped, epoch seconds. */
  since?: number;
  freeBytes: number;
  totalBytes: number;
  /** Saving stops below this much free. */
  floorBytes: number;
  /** And starts again above this. */
  resumeBytes: number;
}

export interface DiskGuardOptions {
  /** A fixed floor in bytes instead of max(1 GB, 5%). */
  floorBytes?: number;
  log?: (msg: string) => void;
  now?: () => number;
  /** For tests: read the drive some other way. */
  read?: (dir: string) => DiskReading;
}

export function readDisk(dir: string): DiskReading {
  const s = statfsSync(dir);
  return { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
}

export function floorFor(totalBytes: number): number {
  return Math.max(GB, 0.05 * totalBytes);
}

/** Room above the floor before saving starts again: 1% of the drive, at least 256 MB and at most 2 GB. */
export function marginFor(totalBytes: number): number {
  return Math.min(2 * GB, Math.max(256 * MB, 0.01 * totalBytes));
}

export class DiskGuard {
  private readonly dir: string;
  private readonly opts: DiskGuardOptions;
  private readonly now: () => number;
  private readonly read: (dir: string) => DiskReading;
  private last: { at: number; reading: DiskReading } | null = null;
  private stoppedSince: number | undefined;
  /** The drive couldn't be read: logged once, and saving carries on (the floor can't be judged). */
  private readError: string | undefined;

  constructor(dir: string, opts: DiskGuardOptions = {}) {
    this.dir = dir;
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now() / 1000);
    this.read = opts.read ?? readDisk;
  }

  /** Read the drive now and update the state. */
  check(): DiskGuardStatus | null {
    let reading: DiskReading;
    try {
      reading = this.read(this.dir);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg !== this.readError) this.opts.log?.(`can't read the free space on the data drive, so history is saved regardless: ${msg}`);
      this.readError = msg;
      this.last = null;
      return null;
    }
    this.readError = undefined;
    const t = this.now();
    this.last = { at: t, reading };
    const s = this.status()!;
    if (this.stoppedSince === undefined && reading.freeBytes < s.floorBytes) {
      this.stoppedSince = t;
      this.opts.log?.(`the data drive has only ${fmt(reading.freeBytes)} free, under ${fmt(s.floorBytes)}: new history isn't saved until there's ${fmt(s.resumeBytes)} free (Live keeps working)`);
    } else if (this.stoppedSince !== undefined && reading.freeBytes >= s.resumeBytes) {
      this.stoppedSince = undefined;
      this.opts.log?.(`the data drive has ${fmt(reading.freeBytes)} free again: saving history again`);
    }
    return this.status();
  }

  /** True while history may be saved. Reads the drive again if the last reading is more than a few seconds old. */
  saving(): boolean {
    if (!this.last || this.now() - this.last.at > FRESH_S) this.check();
    return this.stoppedSince === undefined;
  }

  status(): DiskGuardStatus | null {
    if (!this.last) return null;
    const { totalBytes, freeBytes } = this.last.reading;
    const floorBytes = this.opts.floorBytes ?? floorFor(totalBytes);
    return {
      stopped: this.stoppedSince !== undefined,
      since: this.stoppedSince,
      freeBytes,
      totalBytes,
      floorBytes,
      resumeBytes: floorBytes + marginFor(totalBytes),
    };
  }
}

function fmt(bytes: number): string {
  return bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : `${Math.round(bytes / MB)} MB`;
}
