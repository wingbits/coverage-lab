// A demo receiver: answers like a real one (receiver.json, aircraft.json, stats.json) from the demo
// sky, so a demo station records live like any other. Its address is "demo:<key>", which only the
// demo stations use: the page can't add one.

import { checkFeed, SourceError, type Discovery, type FeedFile, type FeedSource } from "../service/source.ts";
import { statsAt } from "./generate.ts";
import { Sky, TICK_S, decoded, demoSites, flightAt, hear, toLatLon, type DemoPlan, type DemoSite } from "./sky.ts";

export const DEMO_PREFIX = "demo:";

/** The plan the demo stations were made with (set when they're made, and at start from demo.json). */
let currentPlan: DemoPlan | null = null;
export function setDemoPlan(plan: DemoPlan | null): void {
  currentPlan = plan;
}

export function isDemoAddress(address: string): boolean {
  return address.startsWith(DEMO_PREFIX);
}

/** The demo receiver at a "demo:<key>" address, or null when there's none. */
export function demoSource(address: string): DemoSource | null {
  if (!currentPlan || !isDemoAddress(address)) return null;
  const site = demoSites(currentPlan).find((s) => s.key === address.slice(DEMO_PREFIX.length));
  return site ? new DemoSource(site) : null;
}

/** How far back to look for an aircraft's last position, s. */
const SEEN_FOR_S = 60;

export class DemoSource implements FeedSource {
  readonly location: string;
  private readonly site: DemoSite;
  private readonly sky = new Sky();
  private readonly now: () => number;
  /** Each aircraft's message count, as a receiver keeps it. */
  private counts = new Map<number, { n: number; at: number }>();
  private total = 0;

  constructor(site: DemoSite, now: () => number = () => Date.now() / 1000) {
    this.site = site;
    this.location = `${DEMO_PREFIX}${site.key}`;
    this.now = now;
  }

  async getBytes(file: FeedFile): Promise<Uint8Array> {
    return new TextEncoder().encode(JSON.stringify(await this.getJson(file)));
  }

  async getJson(file: FeedFile): Promise<unknown> {
    const t = this.now();
    if (file === "receiver.json") {
      return { version: "demo", refresh: 1000, readsb: true, lat: this.site.position.lat, lon: this.site.position.lon };
    }
    if (file === "aircraft.json") return this.aircraft(t);
    if (file === "stats.json") return this.stats(t);
    throw new SourceError("not_found", `${file} isn't there`);
  }

  private aircraft(t: number) {
    const aircraft: Record<string, unknown>[] = [];
    const seen = new Set<number>();
    for (const f of this.sky.inAir(t)) {
      const h = hear(this.site, f, t);
      if (!h) continue;
      // Its last decoded position: the newest tick, within a minute, that a position came through.
      let k = Math.floor(t / TICK_S);
      const oldest = Math.floor((t - SEEN_FOR_S) / TICK_S);
      while (k >= oldest && !decoded(this.site, f, k, h.p)) k--;
      if (k < oldest) continue;
      const at = flightAt(f, k * TICK_S);
      const c = this.counts.get(f.addr) ?? { n: Math.floor(h.rate * 5), at: t };
      c.n += h.rate * Math.max(0, t - c.at);
      c.at = t;
      this.counts.set(f.addr, c);
      seen.add(f.addr);
      // Where it was when last decoded, as a receiver reports it.
      const ll = toLatLon(at.x, at.y);
      aircraft.push({
        hex: f.addr.toString(16).padStart(6, "0"),
        type: "adsb_icao",
        alt_baro: at.altFt === 0 ? "ground" : at.altFt,
        lat: Math.round(ll.lat * 1e6) / 1e6,
        lon: Math.round(ll.lon * 1e6) / 1e6,
        seen_pos: Math.round((t - k * TICK_S) * 10) / 10,
        messages: Math.floor(c.n),
        rssi: h.rssi,
      });
    }
    for (const [addr, c] of this.counts) {
      if (!seen.has(addr)) {
        this.total += c.n;
        this.counts.delete(addr);
      }
    }
    let messages = this.total;
    for (const c of this.counts.values()) messages += c.n;
    return { now: t, messages: Math.floor(messages), aircraft };
  }

  private stats(t: number) {
    const s = statsAt(this.site, this.sky.inAir(t), t);
    return {
      now: t,
      gain_db: s.gainDb,
      aircraft_with_pos: s.aircraftWithPos,
      last1min: {
        messages_valid: s.messagesValid,
        position_count_total: s.positions,
        max_distance: s.maxDistanceM,
        local: { signal: s.signalDbfs, noise: s.noiseDbfs, peak_signal: s.peakSignalDbfs, strong_signals: s.strongSignals },
      },
      total: { start: s.startedAt },
    };
  }
}


/** Feed.connect's discover() for a demo address: the demo receiver, checked like any other. */
export async function discoverDemo(address: string): Promise<Discovery> {
  const source = demoSource(address);
  if (!source) return { source: null, check: null, tried: [], hints: ["This demo station's settings are missing: remove the demo stations and add them again."] };
  const check = await checkFeed(source);
  return { source: check.ok ? source : null, check: check.ok ? check : null, tried: [check], hints: [] };
}
