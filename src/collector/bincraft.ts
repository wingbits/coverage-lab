// Decoder for readsb's binCraft snapshot (aircraft.binCraft, usually served
// zstd-compressed as aircraft.binCraft.zst): the binary twin of aircraft.json
// that tar1090 reads. About a tenth of the size once compressed.
//
// Layout follows tar1090's decoder (html/formatter.js, wqi()). The first
// `stride` bytes are a header, then one `stride`-byte record per aircraft,
// little-endian. Only the fields this tool uses are decoded. The layout is
// versioned (header word 10); fields that moved between versions are handled.

import { zstdDecompressSync } from "node:zlib";
import { FeedError, type AircraftEntry, type AircraftFeed } from "./feed.ts";
import { validLatLon, type LatLon } from "./geo.ts";

/** Version from which seen and seen_pos are 32-bit in tenths of a second, at new offsets. */
const V_SEEN32 = 20240218;
/** Version from which RSSI is linear in dB (0..255 over -50..0 dB). */
const V_RSSI_DB = 20250403;

const TYPES = [
  "adsb_icao", "adsb_icao_nt", "adsr_icao", "tisb_icao", "adsc", "mlat", "other",
  "mode_s", "adsb_other", "adsr_other", "tisb_trackfile", "tisb_other", "mode_ac",
];

export interface BinCraftFeed extends AircraftFeed {
  /** The receiver position in the header, when set. Used for distance and bearing, never stored. */
  receiver: LatLon | null;
  /** The layout version, from the header. */
  version: number;
}

/**
 * The most a snapshot may unpack to. A busy receiver's is well under 2 MB; the
 * limit stops a small, hostile file from unpacking into gigabytes.
 */
export const MAX_UNPACKED_BYTES = 32 * 1024 * 1024;

export function decodeBinCraftZstd(compressed: Uint8Array): BinCraftFeed {
  let raw: Buffer;
  try {
    raw = zstdDecompressSync(compressed, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch (e) {
    if (e instanceof RangeError || (e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
      throw new FeedError(`aircraft.binCraft.zst unpacks to more than ${MAX_UNPACKED_BYTES / 1024 / 1024} MB, too big to be receiver data`);
    }
    throw new FeedError(`aircraft.binCraft.zst isn't zstd data: ${e instanceof Error ? e.message : String(e)}`);
  }
  return decodeBinCraft(raw);
}

export function decodeBinCraft(buf: Uint8Array): BinCraftFeed {
  if (buf.byteLength < 52) throw new FeedError("binCraft snapshot too short for its header");
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const u32 = (o: number) => dv.getUint32(o, true);
  const s32 = (o: number) => dv.getInt32(o, true);

  const stride = u32(8);
  if (stride < 108 || stride > 256 || stride % 4 !== 0) throw new FeedError(`binCraft record size ${stride} isn't one this tool knows`);
  const now = u32(0) / 1000 + u32(4) * 4294967.296;
  const messages = u32(28);
  const receiver = validLatLon(s32(32) / 1e6, s32(36) / 1e6);
  const version = u32(40);
  const flags = u32(48);
  // With this flag set, the 16-bit field holds a message rate instead of a counter.
  const hasCounter = (flags & 1) === 0;

  const aircraft: AircraftEntry[] = [];
  for (let off = stride; off + stride <= buf.byteLength; off += stride) {
    const u8 = (i: number) => dv.getUint8(off + i);
    const u16 = (i: number) => dv.getUint16(off + i * 2, true);
    const i16 = (i: number) => dv.getInt16(off + i * 2, true);
    const i32 = (i: number) => dv.getInt32(off + i * 4, true);

    const word0 = i32(0);
    const hex = ((word0 & (1 << 24)) ? "~" : "") + (word0 & 0xffffff).toString(16).padStart(6, "0");
    const valid73 = u8(73);
    const hasPos = (valid73 & 64) !== 0;
    const seenPos = version >= V_SEEN32 ? i32(27) / 10 : u16(2) / 10;
    const rssiByte = u8(105);
    const rssi = version >= V_RSSI_DB ? rssiByte * (50 / 255) - 50 : 10 * Math.log10((rssiByte * rssiByte) / 65025 + 1.125e-5);

    let flight = "";
    for (let i = 78; i < 86; i++) {
      const c = u8(i);
      if (!c) break;
      flight += String.fromCharCode(c);
    }
    const ground = (u8(68) & 15) === 1;

    aircraft.push({
      hex,
      flight: valid73 & 8 ? flight.trim() || undefined : undefined,
      type: TYPES[(u8(67) & 240) >> 4] ?? "unknown",
      lat: hasPos ? i32(3) / 1e6 : undefined,
      lon: hasPos ? i32(2) / 1e6 : undefined,
      alt_baro: ground ? "ground" : valid73 & 16 ? i16(10) * 25 : undefined,
      alt_geom: valid73 & 32 ? i16(11) * 25 : undefined,
      rssi: Math.round(rssi * 10) / 10,
      seen_pos: hasPos ? seenPos : undefined,
      messages: hasCounter ? u16(31) : undefined,
    });
  }
  return { now, messages, aircraft, messageCounterBits: hasCounter ? 16 : undefined, messagesTotalUnreliable: true, receiver, version };
}
