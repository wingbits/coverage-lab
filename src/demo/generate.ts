// Writes the demo stations' history: days of made-up traffic from the demo sky, counted by the
// same collector and saved in the same database format as a real station, so every page shows it
// as it would show real data. The last stretch also goes into the Live journal, so Live has full
// windows straight away. Runs in slices, giving way to the server between them.

import { join } from "node:path";
import { Collector } from "../collector/collector.ts";
import type { StatsMinute } from "../collector/feed.ts";
import { LiveJournal } from "../server/journal.ts";
import { Store } from "../store/db.ts";
import { Sky, TICK_S, hear, tickFor, type DemoPlan, type DemoSite, type Flight } from "./sky.ts";

export interface DemoTarget {
  site: DemoSite;
  /** The station's data folder. */
  folder: string;
}

/** stats.json's numbers for a site at time t, from the aircraft it hears then. */
export function statsAt(site: DemoSite, flights: Flight[], t: number): StatsMinute {
  let messages = 0;
  let positions = 0;
  let signalSum = 0;
  let strong = 0;
  let maxM = 0;
  let n = 0;
  for (const f of flights) {
    const h = hear(site, f, t);
    if (!h) continue;
    n++;
    messages += h.rate * 60;
    positions += (h.p / TICK_S) * 60;
    signalSum += h.rssi;
    // Messages above -3 dBFS: aircraft close in, and more of them with more gain.
    strong += h.rate * 60 * Math.max(0, Math.min(1, (h.rssi + 24) / 20)) ** 2;
    maxM = Math.max(maxM, h.distKm * 1000);
  }
  const gain = site.gainDb(t);
  return {
    now: t,
    gainDb: gain,
    signalDbfs: n ? Math.round((signalSum / n) * 10) / 10 : undefined,
    // More gain lifts the noise floor too.
    noiseDbfs: Math.round((-38.5 + (gain - 40) * 0.45) * 10) / 10,
    peakSignalDbfs: n ? -1.5 : undefined,
    strongSignals: Math.round(strong * 1.2 * (1 + (gain - 43.9) * 0.15)),
    messagesValid: Math.round(messages),
    positions: Math.round(positions),
    maxDistanceM: Math.round(maxM),
    aircraftWithPos: n,
    startedAt: site.startedAt,
  };
}

/**
 * Fill each target's folder with history from plan.start to `now`. The mast being raised gets a marker
 * added "by hand"; gain changes get the automatic markers, as a real station's would.
 */
export async function generateHistory(targets: DemoTarget[], plan: DemoPlan, now: number, opts: { timeZone: string; journalKeepS: number; progress?: (done: number) => void; clock?: () => number }): Promise<number> {
  const runs = targets.map(({ site, folder }) => {
    const store = new Store(join(folder, "coverage-lab.sqlite"));
    const journal = new LiveJournal(join(folder, "live"), { keepSeconds: opts.journalKeepS });
    const collector = new Collector(
      {
        // Without periodsClosed, periods are written without a checkpoint each time (the slow part):
        // the checkpoint is saved once at the end. Made again from the start if stopped part-way.
        periodClosed: (tier, snapshot, uptime) => store.periodClosed(tier, snapshot, uptime),
        statsMinute: (t, s) => store.statsMinute(t, s),
        marker: (m) => store.marker(m),
      },
      { timeZone: opts.timeZone, hourlyCheckpoint: true },
    );
    return { site, store, journal, collector };
  });

  try {
    const sky = new Sky();
    const first = Math.ceil(plan.start / TICK_S);
    let last = Math.floor(now / TICK_S);
    const journalFrom = now - opts.journalKeepS;
    const statsEvery = Math.round(60 / TICK_S);
    // Time in view counted every 10 s: the same totals as every tick.
    const presenceEvery = 5;
    for (let k = first; ; k++) {
      // Caught up with the clock that went on while this ran: so live recording carries on
      // from here with no gap.
      if (k > last) {
        const caughtUp = opts.clock ? Math.floor(opts.clock() / TICK_S) : last;
        if (caughtUp <= last) break;
        last = caughtUp;
      }
      const t = k * TICK_S;
      const flights = sky.inAir(t);
      for (const r of runs) {
        // The Live journal gets every tick, as a real station's does.
        const live = t >= journalFrom;
        const { positions, presence } = tickFor(r.site, flights, k, live ? TICK_S : k % presenceEvery === 0 ? TICK_S * presenceEvery : 0);
        r.collector.replay(t, positions, presence);
        if (live) r.journal.append(t, positions, presence);
        if ((k - first) % statsEvery === 0) r.collector.statsPoll(t, statsAt(r.site, flights, t));
      }
      if ((k - first) % 1500 === 0) {
        opts.progress?.((k - first) / (last - first + 1));
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    for (const r of runs) {
      if (r.site.key === "test-bed") {
        r.store.addMarker({
          time: plan.antennaAt,
          kind: "antenna",
          label: "Mast raised from 5 m to 10 m",
          notes: "Demo marker: the antenna now clears the nearby trees and houses. Compare shows what it changed: mostly more low-altitude aircraft, farther out.",
        });
      }
      const cp = r.collector.checkpoint();
      if (cp) r.store.saveCheckpoint(cp);
      r.journal.flush(last * TICK_S);
    }
    return last * TICK_S;
  } finally {
    for (const r of runs) r.store.close();
  }
}

