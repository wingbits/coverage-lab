// Watched sectors: the areas picked on the polar chart, with their stats for
// the window shown, and, once a window is kept, before, now and the change.

import { useEffect, useState } from "react";
import type { Band, PolarView } from "./PolarChart.tsx";
import { SECTOR_DIRS, bandCount, bandEdges, bandEdgesInUnit, bandOfKm, parseSector, sectorKey, type SectorKey, type SectorStats, type SectorSummary } from "./sectors.ts";
import { Select } from "./Select.tsx";
import { UNIT_LABEL, fmtAlt, fmtDist, fmtInt, type Unit } from "./units.ts";

export const MAX_WATCHED = 8;
const STORE_KEY = "coverage-lab.watchedSectors";

/** "NE · 150–200 km", or "NE · 300 km+" for the outer band. */
export function sectorName(k: SectorKey, unit: Unit): string {
  const { dir, band } = parseSector(k);
  return `${SECTOR_DIRS[dir]} · ${bandLabel(band, unit)}`;
}

function bandLabel(band: number, unit: Unit): string {
  const [inner, outer] = bandEdgesInUnit(band, unit);
  const u = UNIT_LABEL[unit];
  return outer === null ? `${inner} ${u}+` : `${inner}–${outer} ${u}`;
}

/** The sectors being watched, kept in this browser and shared by Live and Timeline. */
export function useWatchedSectors(unit: Unit): { watched: SectorKey[]; toggle: (k: SectorKey) => void; clear: () => void } {
  const [state, setState] = useState<{ unit: Unit; keys: SectorKey[] }>(() => {
    try {
      const v = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null");
      const keys: unknown[] = Array.isArray(v) ? v : Array.isArray(v?.keys) ? v.keys : [];
      const valid = keys.filter((k): k is SectorKey => typeof k === "string" && /^[0-7]:[0-7]$/.test(k)).slice(0, MAX_WATCHED);
      return { unit: v?.unit === "nm" || v?.unit === "mi" ? v.unit : "km", keys: valid };
    } catch {
      return { unit, keys: [] };
    }
  });
  // Bands follow the unit: after a change of unit, move each sector to the band holding its old middle.
  const keys = state.unit === unit ? state.keys : remap(state.keys, state.unit, unit);
  useEffect(() => {
    if (state.unit !== unit) setState({ unit, keys });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unit]);
  useEffect(() => localStorage.setItem(STORE_KEY, JSON.stringify(state)), [state]);
  const toggle = (k: SectorKey) =>
    setState((st) => {
      const w = st.unit === unit ? st.keys : remap(st.keys, st.unit, unit);
      return { unit, keys: w.includes(k) ? w.filter((x) => x !== k) : w.length >= MAX_WATCHED ? w : [...w, k] };
    });
  return { watched: keys, toggle, clear: () => setState({ unit, keys: [] }) };
}

function remap(keys: SectorKey[], from: Unit, to: Unit): SectorKey[] {
  const out: SectorKey[] = [];
  for (const k of keys) {
    const { dir, band } = parseSector(k);
    const [inner, outer] = bandEdges(Math.min(band, bandCount(from) - 1), from);
    const mid = outer === null ? inner + 25 : (inner + outer) / 2;
    const nk = sectorKey(dir, bandOfKm(mid, to));
    if (!out.includes(nk)) out.push(nk);
  }
  return out;
}

/** A window's sector stats kept for comparison. */
export interface KeptSectors {
  label: string;
  /** Window length and start, to say when a comparison isn't like for like. */
  seconds: number;
  from: number;
  summary: SectorSummary;
}

const signalOf = (s?: SectorStats) => (s && s.rssiCount > 0 ? s.rssiSum / s.rssiCount : null);
const rateOf = (s?: SectorStats) => (s && s.aircraftSeconds > 0 ? Math.min(1, s.allPositions / s.aircraftSeconds) : null);

export function SectorTooltipRows({ stats, unit, band }: { stats?: SectorStats; unit: Unit; band: Band }) {
  if (!stats) return <div className="row"><b>0</b><span>positions</span></div>;
  const sig = signalOf(stats);
  const rate = rateOf(stats);
  return (
    <>
      <div className="row"><b>{fmtInt(stats.positions)}</b><span>positions{band === -1 ? "" : " in this altitude band"}</span></div>
      <div className="row"><b>{(stats.share * 100).toFixed(1)}%</b><span>of all positions</span></div>
      {sig !== null && <div className="row"><b>{sig.toFixed(1)} dBFS</b><span>average signal</span></div>}
      {rate !== null && <div className="row"><b>{Math.round(rate * 100)}%</b><span>position rate</span></div>}
      {stats.minAltFt !== null && <div className="row"><b>{fmtAlt(stats.minAltFt)}</b><span>lowest</span></div>}
      {stats.reachKm !== null && <div className="row"><b>{fmtDist(stats.reachKm, unit)}</b><span>99.5% reach, middle of the direction</span></div>}
    </>
  );
}

const sign = (n: number, text: string) => (n > 0 ? `+${text}` : n < 0 ? `−${text.replace(/^-/, "")}` : "±0");

export function SectorPanel(props: {
  watched: SectorKey[];
  onToggle: (k: SectorKey) => void;
  onClear: () => void;
  summary: SectorSummary;
  unit: Unit;
  band: Band;
  /** What the current window is, for the keep button. */
  current: { label: string; seconds: number; from: number };
  kept: KeptSectors | null;
  onKeep: (k: KeptSectors | null) => void;
  /** The chart's view, for the tip shown before anything is watched. */
  view: PolarView;
  onView: (v: PolarView) => void;
}) {
  const { watched, onToggle, onClear, summary, unit, band, current, kept, onKeep, view, onView } = props;
  const [addDir, setAddDir] = useState("0");
  const [addBand, setAddBand] = useState("2");

  const notLike = kept && comparisonNote(kept, current);
  // Offer the bands out to the farthest one with data (at least four), not all eight.
  let farthest = 3;
  for (const k of summary.sectors.keys()) farthest = Math.max(farthest, parseSector(k).band);
  const bandsShown = Math.min(bandCount(unit), farthest + 1);

  return (
    <section className="sectors" aria-labelledby="sectors-title">
      <div className="sectors-head">
        <h3 id="sectors-title">Watched sectors</h3>
        <span className="spacer" />
        <div className="sectors-add" role="group" aria-label="Watch a sector">
          <Select label="Direction" value={addDir} onChange={setAddDir} options={SECTOR_DIRS.map((d, i) => ({ value: String(i), label: d }))} />
          <Select label="Distance" value={addBand} onChange={setAddBand} options={Array.from({ length: bandsShown }, (_, i) => ({ value: String(i), label: bandLabel(i, unit) }))} />
          <button
            type="button"
            className="btn"
            disabled={watched.includes(sectorKey(Number(addDir), Number(addBand))) || watched.length >= MAX_WATCHED}
            onClick={() => onToggle(sectorKey(Number(addDir), Number(addBand)))}
          >
            Watch
          </button>
        </div>
        <button type="button" className="btn" onClick={() => onKeep({ ...current, summary })} disabled={watched.length === 0}>
          Keep as before
        </button>
        {kept && (
          <button type="button" className="btn" onClick={() => onKeep(null)}>
            Clear before
          </button>
        )}
        {watched.length > 0 && (
          <button type="button" className="btn" onClick={onClear}>
            Clear all
          </button>
        )}
      </div>

      {watched.length === 0 ? (
        <div className="tip" role="note">
          {view === "cells" ? (
            <>
              <p>Pick a sector to watch it here.</p>
              <button type="button" className="btn" onClick={() => onView("sectors")}>
                Show sectors
              </button>
            </>
          ) : (
            <p>Click a sector on the chart to watch it here.</p>
          )}
        </div>
      ) : (
        <>
          {kept && (
            <p className="explain">
              Before: {kept.label}. Each value shows now, then before and the change.
              {notLike && <strong className="note"> {notLike}</strong>}
            </p>
          )}
          <div className="table-scroll">
            <table className="sector-table">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Sector</th>
                  <th scope="col">Positions</th>
                  <th scope="col">Share of all</th>
                  <th scope="col">Avg signal</th>
                  <th scope="col">Position rate</th>
                  <th scope="col">99.5% reach (direction)</th>
                  <th scope="col"><span className="visually-hidden">Remove</span></th>
                </tr>
              </thead>
              <tbody>
                {watched.map((k, i) => {
                  const now = summary.sectors.get(k);
                  const was = kept?.summary.sectors.get(k);
                  const before = kept !== null;
                  const pos = now?.positions ?? 0;
                  const wasPos = was?.positions ?? 0;
                  const sig = signalOf(now);
                  const wasSig = signalOf(was);
                  const rate = rateOf(now);
                  const wasRate = rateOf(was);
                  return (
                    <tr key={k}>
                      <td><span className="badge">{i + 1}</span></td>
                      <th scope="row">{sectorName(k, unit)}</th>
                      <Val now={fmtInt(pos)} before={before ? fmtInt(wasPos) : null} change={before && wasPos > 0 ? sign(pos - wasPos, `${Math.round(Math.abs((pos - wasPos) / wasPos) * 100)}%`) : null} />
                      <Val
                        now={`${((now?.share ?? 0) * 100).toFixed(1)}%`}
                        before={before ? `${((was?.share ?? 0) * 100).toFixed(1)}%` : null}
                        change={before ? sign((now?.share ?? 0) - (was?.share ?? 0), `${(Math.abs((now?.share ?? 0) - (was?.share ?? 0)) * 100).toFixed(1)} pts`) : null}
                      />
                      <Val
                        now={sig === null ? "–" : `${sig.toFixed(1)} dBFS`}
                        before={before ? (wasSig === null ? "–" : `${wasSig.toFixed(1)}`) : null}
                        change={before && sig !== null && wasSig !== null ? sign(sig - wasSig, `${Math.abs(sig - wasSig).toFixed(1)} dB`) : null}
                      />
                      <Val
                        now={rate === null ? "–" : `${Math.round(rate * 100)}%`}
                        before={before ? (wasRate === null ? "–" : `${Math.round(wasRate * 100)}%`) : null}
                        change={before && rate !== null && wasRate !== null ? sign(rate - wasRate, `${Math.round(Math.abs(rate - wasRate) * 100)} pts`) : null}
                      />
                      <Val
                        now={now?.reachKm == null ? "–" : fmtDist(now.reachKm, unit)}
                        before={before ? (was?.reachKm == null ? "–" : fmtDist(was.reachKm, unit)) : null}
                        change={before && now?.reachKm != null && was?.reachKm != null ? sign(now.reachKm - was.reachKm, fmtDist(Math.abs(now.reachKm - was.reachKm), unit)) : null}
                      />
                      <td>
                        <button type="button" className="btn small" onClick={() => onToggle(k)} aria-label={`Stop watching ${sectorName(k, unit)}`}>
                          Remove
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="explain small">
            {band === -1 ? "" : "Positions and share count the chosen altitude band; signal and rate cover all altitudes. "}
            Raw positions follow traffic, so busier hours look better. Share of all positions doesn't: if a sector's share goes up after a change, that area improved
            relative to the rest.
          </p>
        </>
      )}
    </section>
  );
}

function Val({ now, before, change }: { now: string; before: string | null; change: string | null }) {
  return (
    <td>
      <div className="now">{now}</div>
      {before !== null && (
        <div className="was">
          was {before}
          {change && <span className="change"> · {change}</span>}
        </div>
      )}
    </td>
  );
}

/** Why a before-and-after comparison may mislead: different lengths, or different times of day. */
function comparisonNote(kept: KeptSectors, current: { seconds: number; from: number }): string | null {
  // Still sharing time with the kept window: what's shown is partly before.
  if (current.from < kept.from + kept.seconds && kept.from < current.from + current.seconds) {
    return "The window still overlaps the kept one, so part of it is from before; compare once it has moved past.";
  }
  if (Math.abs(kept.seconds - current.seconds) > 0.1 * Math.max(kept.seconds, current.seconds)) {
    return "The two windows are different lengths, so compare share and rate rather than positions.";
  }
  if (current.seconds < 86400) {
    const tod = (t: number) => (((t % 86400) + 86400) % 86400) / 3600;
    const d = Math.abs(tod(kept.from) - tod(current.from));
    if (Math.min(d, 24 - d) > 3) return "The two windows are at different times of day, when traffic differs; compare share rather than positions.";
  }
  return null;
}
