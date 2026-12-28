import { useEffect, useMemo, useState } from "react";
import { fetchLive, type LiveAircraft, type LiveSnapshot } from "./api.ts";
import { useChartPrefs } from "./ChartControls.tsx";
import { SectorPanel, useWatchedSectors, type KeptSectors } from "./SectorTable.tsx";
import { summarize } from "./sectors.ts";
import { PolarChart, PolarLegend, useHiddenLines } from "./PolarChart.tsx";
import { Segmented } from "./Segmented.tsx";
import { fmtClock, fmtTime } from "./time.ts";
import { usePoll } from "./usePoll.ts";
import { usePref } from "./usePref.ts";
import { UNIT_LABEL, fmtAlt, fmtDist, fmtInt, fmtNum, type Unit } from "./units.ts";

const REFRESH_MS = 2000;
const NO_AIRCRAFT: LiveAircraft[] = [];


function Tile(props: { label: string; value: string; unit?: string; sub?: string }) {
  return (
    <div className="tile">
      <div className="label">{props.label}</div>
      <div className="value">
        {props.value}
        {props.unit && <span className="unit">{props.unit}</span>}
      </div>
      {props.sub && <div className="sub">{props.sub}</div>}
    </div>
  );
}

const fmtDb = (n: number | undefined, digits = 1) => fmtNum(n, digits);

export function LivePage(props: { unit: Unit; themeKey: string; steady: boolean; showAircraft: boolean }) {
  const { unit, themeKey, steady, showAircraft } = props;
  // Lines hidden from the polar legend, shared by every polar chart.
  const [hiddenLines, toggleLine] = useHiddenLines();
  const [windowPref, setWindowPref] = usePref("liveWindow", "600", ["600", "1800", "3600"]);
  const windowSeconds = Number(windowPref);
  const [tableOpen, setTableOpen] = useState(false);
  // The aircraft themselves only when this install shows them, and only while they're drawn or listed.
  const wantAircraft = showAircraft && (!hiddenLines.aircraft || tableOpen);
  // Paused while the tab is hidden; the last data stays up, dimmed, if an update fails.
  const { data, error } = usePoll((signal) => fetchLive(windowSeconds, wantAircraft, signal), REFRESH_MS, [windowSeconds, wantAircraft]);
  const { metric, band, view, setView, viewTabs, panelProps, controls } = useChartPrefs(unit);
  const { watched, toggle, clear } = useWatchedSectors(unit);
  const [kept, setKept] = useState<KeptSectors | null>(null);
  // A kept "before" is added up in the unit's bands, so it doesn't survive a change of unit.
  useEffect(() => setKept(null), [unit]);
  const sectors = useMemo(() => (data ? summarize(data.window.cells, data.window.reach, band, unit) : null), [data, band, unit]);

  const reachAll = useMemo(() => (data ? data.window.reach.filter((r) => r.band === band) : []), [data, band]);
  const best995 = reachAll.reduce((m, r) => Math.max(m, r.p995Km), 0);
  const farthest = reachAll.reduce((m, r) => Math.max(m, r.maxKm), 0);

  if (!data) {
    return <div className="empty">{error ? `Can't reach the collector: ${error}` : "Loading…"}</div>;
  }

  const s = data.stats;
  const strongShare = s?.strongSignals !== undefined && s.messagesValid ? (100 * s.strongSignals) / s.messagesValid : undefined;
  const updated = fmtClock(data.time);

  return (
    <>
      <div className="tiles">
        <Tile label="Aircraft now" value={fmtInt(data.aircraftCount)} sub="with a position in the last 30 s" />
        <Tile label="Positions" value={fmtInt(data.positionsLastMinute)} unit="/min" sub={`${fmtInt(data.window.positions)} in ${data.windowSeconds / 60} min`} />
        <Tile label="99.5% reach, best direction" value={best995 ? fmtDist(best995, unit).replace(/ \S+$/, "") : "–"} unit={UNIT_LABEL[unit]} sub={farthest ? `farthest ${fmtDist(farthest, unit)}` : undefined} />
        <Tile label="Gain" value={fmtDb(s?.gainDb)} unit="dB" sub={s ? `as of ${fmtTime(s.time)}` : "waiting for stats.json"} />
        <Tile label="Signal" value={fmtDb(s?.signalDbfs)} unit="dBFS" sub={s?.peakSignalDbfs !== undefined ? `peak ${fmtDb(s.peakSignalDbfs)} dBFS` : undefined} />
        <Tile label="Noise" value={fmtDb(s?.noiseDbfs)} unit="dBFS" />
        <Tile
          label="Strong signals"
          value={strongShare === undefined ? "–" : strongShare.toFixed(1)}
          unit="%"
          sub={s?.strongSignals !== undefined ? `${fmtInt(s.strongSignals)} of ${fmtInt(s.messagesValid ?? 0)} messages last minute` : undefined}
        />
      </div>

      <section className="card" aria-labelledby="polar-title">
        {viewTabs}
        <div {...panelProps}>
        <div className="card-head">
          {controls}
          <div className="title-line">
            <h2 id="polar-title" aria-label={`Coverage, last ${windowSeconds / 60} minutes`}>
              Coverage, last
            </h2>
            <Segmented
              label="Window length"
              hideLabel
              value={windowPref}
              onChange={setWindowPref}
              options={[
                { value: "600", label: "10", ariaLabel: "10 minutes" },
                { value: "1800", label: "30", ariaLabel: "30 minutes" },
                { value: "3600", label: "60", ariaLabel: "60 minutes" },
              ]}
            />
            <span className="title-unit" aria-hidden="true">min</span>
          </div>
        </div>
        {error && (
          <p className="inline-error" role="status">
            ⚠ Not updating: can't reach the collector ({error}). Showing the data from {updated}; it keeps trying.
          </p>
        )}
        <p className="subtitle">
          Updated {updated} · {fmtInt(data.window.positions)} positions from {fmtInt(data.window.uniqueAircraft)} aircraft
          {data.filledSeconds < data.windowSeconds - 5 && ` · still filling: ${data.filledSeconds < 60 ? "under 1" : Math.floor(data.filledSeconds / 60)} of ${data.windowSeconds / 60} minutes recorded so far`}
          {data.gap && ` · no data for ${stopLength(data.gap.to - data.gap.from)} from ${fmtTime(data.gap.from)}, while ${data.gap.paused ? "recording was paused" : "the collector was stopped"}`}
          {metric !== "positions" && band !== -1 ? " · cell colors cover all altitudes" : ""}
        </p>
        <PolarChart
          cells={data.window.cells}
          reach={data.window.reach}
          aircraft={data.aircraft ?? NO_AIRCRAFT}
          unit={unit}
          metric={metric}
          band={band}
          stale={!!error}
          themeKey={themeKey}
          scaleKm={steady ? data.scaleKm : null}
          view={view}
          sectors={sectors ?? undefined}
          selected={watched}
          onToggleSector={toggle}
          hidden={hiddenLines}
        />
        <PolarLegend metric={metric} themeKey={themeKey} view={view} hidden={hiddenLines} onToggle={toggleLine} showAircraft={showAircraft} />
        <SectorPanel
          watched={watched}
          onToggle={toggle}
          onClear={clear}
          summary={sectors!}
          unit={unit}
          band={band}
          current={{ label: `the ${data.windowSeconds / 60} minutes to ${fmtTime(data.time)}`, seconds: data.windowSeconds, from: data.time - data.windowSeconds }}
          kept={kept}
          onKeep={setKept}
          view={view}
          onView={setView}
        />
        <ReachTable rows={reachAll} unit={unit} />
        {showAircraft ? (
          <AircraftTable aircraft={data.aircraft} count={data.aircraftCount} unit={unit} open={tableOpen} onOpen={setTableOpen} />
        ) : (
          <p className="muted small aircraft-hidden">Individual aircraft aren&apos;t shown on this install.</p>
        )}
        </div>
      </section>
    </>
  );
}

function ReachTable({ rows, unit }: { rows: LiveSnapshot["window"]["reach"]; unit: Unit }) {
  return (
    <details className="table">
      <summary>Reach by direction (table)</summary>
      <table>
        <thead>
          <tr>
            <th scope="col">Direction</th>
            <th scope="col">99.5% reach</th>
            <th scope="col">Farthest</th>
            <th scope="col">Positions</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.slice}>
              <td>
                {r.slice * 5}° to {r.slice * 5 + 5}°
              </td>
              <td>{fmtDist(r.p995Km, unit)}</td>
              <td>{fmtDist(r.maxKm, unit)}</td>
              <td>{fmtInt(r.positions)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

/** The aircraft drawn on the chart, for keyboard and screen reader use. Only built while open. */
function AircraftTable(props: { aircraft: LiveAircraft[] | undefined; count: number; unit: Unit; open: boolean; onOpen: (open: boolean) => void }) {
  const { aircraft, unit, open } = props;
  const rows = useMemo(() => (open && aircraft ? [...aircraft].sort((a, b) => a.distKm - b.distKm) : []), [open, aircraft]);
  return (
    <details className="table" open={open} onToggle={(e) => props.onOpen(e.currentTarget.open)}>
      <summary>Aircraft now (table) · {fmtInt(props.count)}</summary>
      {open &&
        // Asked for when the table opens (with the aircraft hidden from the chart, they aren't fetched until then).
        (!aircraft ? (
          <p className="help">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="help">No aircraft with a position right now.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col">Aircraft</th>
                <th scope="col">Distance</th>
                <th scope="col">Bearing</th>
                <th scope="col">Altitude</th>
                <th scope="col">Signal</th>
                <th scope="col">Seen</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => (
                <tr key={a.hex}>
                  <th scope="row">{a.flight ?? a.hex.toUpperCase()}</th>
                  <td>{fmtDist(a.distKm, unit, 1)}</td>
                  <td>{Math.round(a.bearing)}°</td>
                  <td>{fmtAlt(a.altFt)}</td>
                  <td>{a.rssi === null ? "–" : `${fmtNum(a.rssi, 1)} dBFS`}</td>
                  <td>{Math.round(a.age)} s ago</td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
    </details>
  );
}

function stopLength(s: number): string {
  return s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`;
}
