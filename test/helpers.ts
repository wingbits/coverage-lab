import type { AircraftEntry, AircraftFeed } from "../src/collector/feed.ts";

/** A made-up aircraft. Addresses and positions are not real. */
export function ac(hex: string, over: Partial<AircraftEntry> = {}): AircraftEntry {
  return { hex, type: "adsb_icao", r_dst: 50, r_dir: 90, alt_baro: 35000, rssi: -20, seen_pos: 0.1, ...over };
}

export function feed(now: number, aircraft: AircraftEntry[], messages = 1000): AircraftFeed {
  return { now, messages, aircraft };
}

/** A made-up receiver position: the Royal Observatory, Greenwich. Never a real station. */
export const GREENWICH = { lat: 51.476852, lon: -0.000500 };

export interface BinCraftAircraft {
  hex: string;
  lat?: number;
  lon?: number;
  seenPos?: number;
  altBaro?: number;
  ground?: boolean;
  type?: number;
  rssi?: number;
  messages?: number;
  flight?: string;
}

/**
 * Builds a binCraft snapshot the way readsb lays it out (as tar1090 reads it),
 * for the given layout version. Only the fields this tool decodes are written.
 */
export function encodeBinCraft(
  head: { now: number; messages: number; receiver?: { lat: number; lon: number }; version: number; messageRate?: boolean; stride?: number },
  aircraft: BinCraftAircraft[],
): Uint8Array {
  const stride = head.stride ?? 112;
  const buf = new Uint8Array(stride * (aircraft.length + 1));
  const dv = new DataView(buf.buffer);
  const ms = Math.round(head.now * 1000);
  dv.setUint32(0, ms % 2 ** 32, true);
  dv.setUint32(4, Math.floor(ms / 2 ** 32), true);
  dv.setUint32(8, stride, true);
  dv.setUint32(28, head.messages, true);
  dv.setInt32(32, Math.round((head.receiver?.lat ?? 0) * 1e6), true);
  dv.setInt32(36, Math.round((head.receiver?.lon ?? 0) * 1e6), true);
  dv.setUint32(40, head.version, true);
  dv.setUint32(48, head.messageRate ? 1 : 0, true);
  aircraft.forEach((a, k) => {
    const off = stride * (k + 1);
    const nonIcao = a.hex.startsWith("~");
    dv.setInt32(off, Number.parseInt(nonIcao ? a.hex.slice(1) : a.hex, 16) | (nonIcao ? 1 << 24 : 0), true);
    let valid73 = 0;
    if (a.lat !== undefined && a.lon !== undefined) {
      valid73 |= 64;
      dv.setInt32(off + 8, Math.round(a.lon * 1e6), true);
      dv.setInt32(off + 12, Math.round(a.lat * 1e6), true);
      const tenths = Math.round((a.seenPos ?? 0) * 10);
      if (head.version >= 20240218) dv.setInt32(off + 108, tenths, true);
      else dv.setUint16(off + 4, tenths, true);
    }
    if (a.altBaro !== undefined) {
      valid73 |= 16;
      dv.setInt16(off + 20, Math.round(a.altBaro / 25), true);
    }
    if (a.ground) dv.setUint8(off + 68, 1);
    dv.setUint16(off + 62, a.messages ?? 0, true);
    dv.setUint8(off + 67, (a.type ?? 0) << 4);
    if (a.flight) {
      valid73 |= 8;
      for (let i = 0; i < Math.min(8, a.flight.length); i++) dv.setUint8(off + 78 + i, a.flight.charCodeAt(i));
    }
    const rssi = a.rssi ?? -20;
    const byte =
      head.version >= 20250403 ? Math.round((rssi + 50) * (255 / 50)) : Math.round(Math.sqrt(Math.max(0, 10 ** (rssi / 10) - 1.125e-5) * 65025));
    dv.setUint8(off + 105, Math.max(0, Math.min(255, byte)));
    dv.setUint8(off + 73, valid73);
  });
  return buf;
}

/**
 * A Stations manager in a fresh folder, with the given stations already in its
 * list (paused unless they say otherwise, so nothing polls unless asked to).
 */
export async function makeStations(
  records: { id: string; name: string; address?: string; recording?: boolean; envKey?: string; receiverStartedAt?: number }[] = [],
  opts: { lockSettings?: boolean; showAircraft?: boolean; env?: import("../src/config.ts").EnvStation[]; now?: () => number; diskGuard?: import("../src/stations/disk-guard.ts").DiskGuard } = {},
) {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Stations } = await import("../src/stations/manager.ts");
  const dir = mkdtempSync(join(tmpdir(), "stations-"));
  writeFileSync(
    join(dir, "stations.json"),
    JSON.stringify({ version: 1, stations: records.map((r) => ({ address: "", recording: false, addedAt: 0, ...r })) }),
  );
  const logs: string[] = [];
  const stations = new Stations({
    dataDir: dir,
    timeZone: "UTC",
    liveJournal: false,
    lockSettings: opts.lockSettings ?? false,
    showAircraft: opts.showAircraft,
    env: opts.env ?? [],
    log: (m) => logs.push(m),
    now: opts.now,
    diskGuard: opts.diskGuard,
  });
  stations.start();
  return { stations, dir, logs };
}
