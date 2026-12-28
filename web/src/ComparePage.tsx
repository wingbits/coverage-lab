// Compare: before and after a change, side by side. Pick the change (a marker,
// or any time), a length and where Before goes; the page shows both windows'
// charts on the same scale and what changed, judged against how much the
// numbers move by themselves (see compare.ts).

import { useExplain } from "./Explain.tsx";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DIR_LABELS, RING_KM, positionsByRing, reachExtent } from "../../src/collector/grid.ts";
import {
  addMarker,
  fetchAltitude,
  fetchRange,
  fetchSeries,
  fetchWindow,
  listMarkers,
  type HistoryRange,
  type MarkerRecord,
  type StatsPoint,
  type FeedType,
  type StationRow,
  type WindowResult,
} from "./api.ts";
import { AltitudeChart, AltitudeLegend } from "./AltitudeChart.tsx";
import { useChartPrefs } from "./ChartControls.tsx";
import {
  AREA_MEASURES,
  RECEIVER_MEASURES,
  STATION_MEASURES,
  byDirection,
  judge,
  placeWindows,
  placementNotes,
  receiver,
  totals,
  type BeforeMode,
  type CompareSpec,
} from "./compare.ts";
import { AreaRow, MeasureRow } from "./compareTable.tsx";
import { TwoStations } from "./ComparePair.tsx";
import { kindName } from "./markerKinds.ts";
import { inApp } from "./navigate.ts";
import { PolarChart, PolarLegend, useHiddenLines } from "./PolarChart.tsx";
import { sectorName, useWatchedSectors } from "./SectorTable.tsx";
import { SECTOR_DIRS, bandOfRing, dirOfSlice, parseSector, summarize } from "./sectors.ts";
import { Segmented } from "./Segmented.tsx";
import { Select } from "./Select.tsx";
import type { GainMarkers } from "./SettingsMenu.tsx";
import { DAY_S, HOUR_S, fmtDayTime, fmtSpan, fromLocalInput, toLocalInput, type Span } from "./time.ts";
import { useLatest, usePoll } from "./usePoll.ts";
import { fmtInt, type Unit } from "./units.ts";

const LENGTHS = [
  { value: 30 * 60, label: "30 min" },
  { value: HOUR_S, label: "1 h" },
  { value: 2 * HOUR_S, label: "2 h" },
  { value: 6 * HOUR_S, label: "6 h" },
  { value: DAY_S, label: "24 h" },
] as const;

const BEFORES: readonly { value: BeforeMode; label: string }[] = [
  { value: "day", label: "Day before" },
  { value: "just", label: "Just before" },
  { value: "week", label: "Week before" },
  { value: "chosen", label: "Chosen" },
];
const BEFORE_HELP =
  "Day before: the same clock hours as After, a day earlier, so the time of day matches. Just before: ends at the change. Week before: the same hours and weekday. Chosen: any time, e.g. a busy period.";

const GAPS = [
  { value: "0", label: "None" },
  { value: "300", label: "5 min" },
  { value: "600", label: "10 min" },
  { value: "1800", label: "30 min" },
] as const;

/** Markers offered in the picker: the newest this many. */
const MAX_PICK = 150;
const NONE: never[] = [];

const spanKey = (s: Span) => `${s.from}:${s.to}`;
const getWindow = (s: Span, signal: AbortSignal) => fetchWindow(s.from, s.to, signal);
const getAltitude = (s: Span, signal: AbortSignal) => fetchAltitude(s.from, s.to, signal);
const getSeries = (s: Span, signal: AbortSignal) => fetchSeries(s.from, s.to, signal);

// ---- The page's state, kept in its link ----

interface PageState {
  /** The change: a marker, or a time when marker is null. */
  marker: number | null;
  at: number | null;
  len: number;
  before: BeforeMode;
  gap: number;
  beforeFrom: number | null;
  afterFrom: number | null;
}

function readLink(): PageState {
  const q = new URLSearchParams(location.search);
  const num = (k: string) => {
    const v = q.get(k);
    const n = v === null || v === "" ? NaN : Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const len = num("len");
  const before = q.get("before");
  const gap = num("gap");
  return {
    marker: num("marker"),
    at: num("at"),
    len: LENGTHS.some((l) => l.value === len) ? len! : HOUR_S,
    before: BEFORES.some((b) => b.value === before) ? (before as BeforeMode) : "day",
    gap: GAPS.some((g) => Number(g.value) === gap) ? gap! : 300,
    beforeFrom: num("bfrom"),
    afterFrom: num("afrom"),
  };
}

function writeLink(s: PageState) {
  const q = new URLSearchParams();
  if (s.marker !== null) q.set("marker", String(s.marker));
  else if (s.at !== null) q.set("at", String(s.at));
  q.set("len", String(s.len));
  q.set("before", s.before);
  q.set("gap", String(s.gap));
  if (s.before === "chosen" && s.beforeFrom !== null) q.set("bfrom", String(s.beforeFrom));
  if (s.afterFrom !== null) q.set("afrom", String(s.afterFrom));
  const url = `/compare?${q}`;
  if (location.pathname + location.search !== url) history.replaceState(null, "", url);
}

// ---- The page ----

type Mode = "change" | "stations";

/** Compare: before and after a change on the station on show, or two stations over the same time. */
export function ComparePage(props: {
  unit: Unit;
  themeKey: string;
  gainMarkers: GainMarkers;
  go: (path: string) => void;
  stations: StationRow[];
  stationId: string;
  feedType: FeedType;
  locked: boolean;
  /** Show another station (two stations: swap which is on show). */
  chooseStation: (id: string) => void;
}) {
  const [mode, setMode] = useState<Mode>(() => (new URLSearchParams(location.search).get("mode") === "stations" ? "stations" : "change"));
  const choose = (m: Mode) => {
    // Each mode keeps its own choices in the link; switching starts the other afresh.
    history.replaceState(null, "", m === "stations" ? "/compare?mode=stations" : "/compare");
    setMode(m);
  };
  return (
    <>
      <div className="cmp-mode">
        <Segmented
          label="Compare"
          value={mode}
          onChange={choose}
          options={[
            { value: "change", label: "Before and after a change" },
            { value: "stations", label: "Two stations, same time" },
          ]}
        />
      </div>
      {mode === "change" ? (
        <BeforeAfter unit={props.unit} themeKey={props.themeKey} gainMarkers={props.gainMarkers} go={props.go} locked={props.locked} />
      ) : (
        <TwoStations unit={props.unit} themeKey={props.themeKey} go={props.go} stations={props.stations} stationId={props.stationId} feedType={props.feedType} chooseStation={props.chooseStation} />
      )}
    </>
  );
}

function BeforeAfter({ unit, themeKey, gainMarkers, go, locked }: { unit: Unit; themeKey: string; gainMarkers: GainMarkers; go: (path: string) => void; locked: boolean }) {
  const [state, setState] = useState<PageState>(readLink);
  // Lines hidden from the polar legend, shared by every polar chart.
  const [hiddenLines, toggleLine] = useHiddenLines();
  const altExplain = useExplain("cmp-alt", "Kept by the hour: each window uses the hours more than half inside it.");
  const set = useCallback((p: Partial<PageState>) => setState((s) => ({ ...s, ...p })), []);
  const { data: range, error: rangeError } = usePoll<HistoryRange>(fetchRange, 60_000, []);
  const { data: markerList, reload: reloadMarkers } = usePoll<MarkerRecord[]>(listMarkers, 60_000, []);
  const { metric, band, view: polarView, setView: setPolarView, viewTabs, panelProps, controls } = useChartPrefs(unit);
  const { watched, toggle } = useWatchedSectors(unit);
  const [altDir, setAltDir] = useState("all");

  // Markers to pick from, newest first, without automatic gain markers when those are hidden.
  const markers = useMemo(() => {
    const shown = (markerList ?? []).filter((m) => gainMarkers === "show" || !(m.source === "auto" && m.kind === "gain") || m.id === state.marker);
    const newest = [...shown].sort((a, b) => b.time - a.time).slice(0, MAX_PICK);
    // The chosen marker is always in the list, or the picker would show another one's name.
    const chosen = shown.find((m) => m.id === state.marker);
    return chosen && !newest.includes(chosen) ? [...newest, chosen] : newest;
  }, [markerList, gainMarkers, state.marker]);

  // The link's marker is gone (deleted, then Back, or an old bookmark): say so, and pick as if none was
  // chosen. Only the marker the page opened with: one added here is chosen before the list has it.
  const linked = useRef(state.marker);
  const [gone, setGone] = useState(false);
  useEffect(() => {
    const id = linked.current;
    if (id === null || !markerList) return;
    linked.current = null;
    if (markerList.some((m) => m.id === id)) return;
    setGone(true);
    set({ marker: null, at: null, afterFrom: null, beforeFrom: null });
  }, [markerList, set]);

  // Opened with nothing chosen: the newest marker added by hand, or failing that the newest marker.
  useEffect(() => {
    if (state.marker !== null || state.at !== null || !markerList) return;
    const pick = markers.find((m) => m.source === "manual") ?? markers[0];
    if (pick) set({ marker: pick.id });
    else if (range?.last) set({ at: range.last - state.len - state.gap });
  }, [markerList, markers, range?.last, state.marker, state.at, state.len, state.gap, set]);

  const chosen = state.marker === null ? null : (markerList?.find((m) => m.id === state.marker) ?? null);
  const at = chosen ? chosen.time : state.at;

  useEffect(() => writeLink(state), [state]);

  const spec: CompareSpec | null = at === null ? null : { at, len: state.len, gap: state.gap, before: state.before, beforeFrom: state.beforeFrom, afterFrom: state.afterFrom };
  const w = useMemo(() => (spec ? placeWindows(spec) : null), [spec?.at, spec?.len, spec?.gap, spec?.before, spec?.beforeFrom, spec?.afterFrom]); // eslint-disable-line react-hooks/exhaustive-deps

  const bWin = useLatest(w?.before ?? null, spanKey, getWindow);
  const aWin = useLatest(w?.after ?? null, spanKey, getWindow);
  const rWin = useLatest(w?.reference ?? null, spanKey, getWindow);
  const bAlt = useLatest(w?.before ?? null, spanKey, getAltitude);
  const aAlt = useLatest(w?.after ?? null, spanKey, getAltitude);
  const bSer = useLatest(w?.before ?? null, spanKey, getSeries);
  const aSer = useLatest(w?.after ?? null, spanKey, getSeries);
  const rSer = useLatest(w?.reference ?? null, spanKey, getSeries);

  // A result counts only once it's for the windows on show (a new placement is still loading otherwise).
  const fresh = (r: WindowResult | null, s: Span | undefined) => (r && s && r.from === Math.floor(s.from) && r.to === Math.ceil(s.to) ? r : null);
  const before = fresh(bWin.data, w?.before);
  const after = fresh(aWin.data, w?.after);
  const reference = fresh(rWin.data, w?.reference);

  // Both polar charts on one scale: the farther of the two.
  // (How far both reach, leaving out stray positions far beyond the rest.)
  const scaleKm = useMemo(
    () => reachExtent(positionsByRing([...(before?.cells ?? []), ...(after?.cells ?? [])], (c) => (band === -1 ? c.positions : c.bandPositions[band]))).km || null,
    [before, after, band],
  );
  const altScaleKm = useMemo(
    () => reachExtent(positionsByRing([...(bAlt.data?.cells ?? []), ...(aAlt.data?.cells ?? [])], (c) => c.positions)).km || null,
    [bAlt.data, aAlt.data],
  );

  const bSectors = useMemo(() => summarize(before?.cells ?? NONE, before?.reach ?? NONE, band, unit), [before, band, unit]);
  const aSectors = useMemo(() => summarize(after?.cells ?? NONE, after?.reach ?? NONE, band, unit), [after, band, unit]);

  const [label, setLabel] = useState("");
  const [addError, setAddError] = useState<string | null>(null);

  if (!range) return <div className="empty">{rangeError ? `Can't reach the collector: ${rangeError}. It keeps trying.` : "Loading…"}</div>;
  if (range.first === null || range.last === null) return <div className="empty">No history yet. The first 10-minute block is saved when it ends.</div>;

  const now = Date.now() / 1000;
  const notes = w && at !== null ? placementNotes(w, at, now) : [];
  // Gaps in a window: the feed down, recording paused, or older than the 10-minute data kept.
  const coverage = (name: string, r: WindowResult | null, s: Span | undefined) => {
    if (!r || !s) return null;
    if (r.positions === 0) return `${name} has no data${s.from < range.first! ? ": it's older than the history kept" : ""}.`;
    if (s.from < range.first! && s.to - s.from < HOUR_S) return `${name} is older than the 10-minute data kept, so whole hours are used: shorter windows have little or none.`;
    if (r.blocksWithData < r.blocksInWindow) return `${name} has data for ${r.blocksWithData} of its ${r.blocksInWindow} 10-minute blocks (the feed was down, recording was paused or the collector was stopped).`;
    return null;
  };
  const gaps = [coverage("Before", before, w?.before), coverage("After", after, w?.after)].filter((x): x is string => x !== null);
  // Other markers inside the windows compared: they may explain a difference too.
  const others =
    w && markerList
      ? markerList.filter(
          (m) =>
            m.id !== state.marker &&
            !(m.source === "auto" && m.kind === "gain" && gainMarkers === "hide") &&
            ((m.time >= w.reference.from && m.time < w.reference.to) || (m.time >= w.before.from && m.time < w.before.to) || (m.time >= w.after.from && m.time < w.after.to)),
        )
      : [];
  // Verdicts wait for the reference window (and its receiver rows): without it every change looks
  // real. If it can't be loaded, they're judged with fixed thresholds, and the page says so.
  const referenceFailed = reference === null && rWin.error !== null;
  const rStatsIn = w !== null && (rSer.key === spanKey(w.reference) || rSer.error !== null);
  const referenceReady = (reference !== null || referenceFailed) && rStatsIn;
  const noReference = (reference !== null && reference.positions === 0) || referenceFailed;

  const loading = bWin.loading || aWin.loading;
  const err = bWin.error ?? aWin.error ?? rWin.error ?? bAlt.error ?? aAlt.error;

  const pickOptions = markers.map((m) => ({ value: String(m.id), label: `${m.label} · ${fmtDayTime(m.time)}` }));

  return (
    <div className="compare">
      <section className="card" aria-labelledby="cmp-title">
        <h2 id="cmp-title">Before and after a change</h2>
        <div className="cmp-controls">
          <Segmented
            label="The change"
            value={state.marker !== null ? "marker" : "time"}
            onChange={(v) => (v === "marker" ? set({ marker: markers[0]?.id ?? null, at: null }) : set({ marker: null, at: at ?? range.last! - state.len }))}
            options={[
              { value: "marker", label: "A marker" },
              { value: "time", label: "A time" },
            ]}
          />
          {state.marker !== null || markers.length > 0 ? null : <span className="subtitle">No markers yet: choose a time.</span>}
          {gone && <span className="subtitle">The marker in the link is gone.</span>}
          {state.marker !== null ? (
            <Select label="Marker" value={String(state.marker)} onChange={(v) => { setGone(false); set({ marker: Number(v), afterFrom: null, beforeFrom: null }); }} options={pickOptions} />
          ) : (
            <>
              <label className="sel">
                <span>Time</span>
                <input
                  type="datetime-local"
                  value={at !== null ? toLocalInput(at) : ""}
                  onChange={(e) => {
                    const t = fromLocalInput(e.target.value);
                    if (t !== null) set({ at: t, afterFrom: null, beforeFrom: null });
                  }}
                />
              </label>
              {!locked && (
              <span className="cmp-add">
                <input type="text" aria-label="Marker label" placeholder="Label, e.g. antenna up 2 m" value={label} onChange={(e) => setLabel(e.target.value)} />
                <button
                  type="button"
                  className="btn"
                  disabled={at === null || label.trim() === ""}
                  onClick={async () => {
                    if (at === null) return;
                    setAddError(null);
                    try {
                      const m = await addMarker({ time: at, kind: "other", label: label.trim() });
                      setLabel("");
                      reloadMarkers();
                      set({ marker: m.id, at: null });
                    } catch (e) {
                      setAddError(e instanceof Error ? e.message : String(e));
                    }
                  }}
                >
                  Add a marker here
                </button>
                {addError && (
                  <span className="inline-error" role="alert">
                    ⚠ {addError}
                  </span>
                )}
              </span>
              )}
            </>
          )}
        </div>
        <div className="cmp-controls">
          <Segmented label="Length" value={state.len} onChange={(v) => set({ len: v })} options={LENGTHS} />
          <Segmented label="Before" value={state.before} onChange={(v) => set({ before: v, beforeFrom: v === "chosen" ? (w?.before.from ?? null) : null })} options={BEFORES} title={BEFORE_HELP} />
          <Select label="Skip after the change" value={String(state.gap)} onChange={(v) => set({ gap: Number(v), afterFrom: null })} options={GAPS} />
        </div>

        {w && at !== null && (
          <div className="table-scroll">
          <table className="cmp-windows">
            <tbody>
              <WindowRow name="Reference" help="Before moved as far back again: how much the numbers move when nothing changed." span={w.reference} r={reference} go={go} />
              <WindowRow name="Before" span={w.before} r={before} go={go}>
                {state.before === "chosen" && (
                  <input
                    type="datetime-local"
                    aria-label="Before starts"
                    value={toLocalInput(w.before.from)}
                    onChange={(e) => {
                      const t = fromLocalInput(e.target.value);
                      if (t !== null) set({ beforeFrom: t });
                    }}
                  />
                )}
              </WindowRow>
              <tr className="cmp-change">
                <th scope="row">Change</th>
                <td>{fmtDayTime(at)}</td>
                <td colSpan={2}>{chosen ? `${chosen.label} (${kindName(chosen.source, chosen.kind).toLowerCase()})` : "A chosen time"}</td>
              </tr>
              <WindowRow name="After" span={w.after} r={after} go={go}>
                <input
                  type="datetime-local"
                  aria-label="After starts"
                  value={toLocalInput(w.after.from)}
                  onChange={(e) => {
                    const t = fromLocalInput(e.target.value);
                    if (t !== null) set({ afterFrom: t });
                  }}
                />
                {state.afterFrom !== null && (
                  <button type="button" className="btn small" onClick={() => set({ afterFrom: null })}>
                    Reset
                  </button>
                )}
              </WindowRow>
            </tbody>
          </table>
          </div>
        )}
        {before && before.positions === 0 && state.before !== "just" && after && after.positions > 0 && (
          <p className="hint" role="status">
            <button type="button" className="btn small" onClick={() => set({ before: "just", beforeFrom: null })}>
              Use Just before
            </button>{" "}
            to compare with the hour{state.len === HOUR_S ? "" : "s"} leading up to the change instead.
          </p>
        )}
        {[...notes, ...gaps].map((n) => (
          <p key={n} className="hint" role="status">
            {n}
          </p>
        ))}
        {others.length > 0 && (
          <p className="hint" role="status">
            Other markers in these windows may explain a difference too: {others.slice(0, 4).map((m) => `${m.label} (${fmtDayTime(m.time)})`).join("; ")}
            {others.length > 4 ? `, and ${others.length - 4} more` : ""}.
          </p>
        )}
        {err && (
          <p className="inline-error" role="status">
            ⚠ Couldn't load the windows ({err}). Trying again…
          </p>
        )}
      </section>

      {w && (
        <>
          <section className="card" aria-labelledby="cmp-changed">
            <h2 id="cmp-changed">What changed</h2>
            <p className="subtitle">
              {band === -1 ? "All altitudes" : "The chosen altitude band"} · ≈ means no bigger than the difference between Before and the reference window, when nothing changed.
            </p>
            {before && after && referenceReady ? (
              <Results unit={unit} band={band} before={before} after={after} reference={noReference ? null : reference} w={w} watched={watched} bStats={bSer.data?.stats ?? null} aStats={aSer.data?.stats ?? null} rStats={rSer.key === spanKey(w.reference) ? (rSer.data?.stats ?? null) : null} />
            ) : (
              <p className="subtitle">Loading…</p>
            )}
            {noReference && (
              <p className="explain small">
                {referenceFailed ? "The reference window couldn't be loaded" : "No data for the reference window"}, so a change is judged with fixed thresholds only.
              </p>
            )}
            <details className="table">
              <summary>How this is judged</summary>
              <p className="explain">
                Traffic is never the same twice, so some difference always shows. The reference window is Before moved back by as much again (the day before Before, for
                "Day before"). How much Before differs from it is how much the numbers move by themselves; a change no bigger than that, or than a small minimum per measure,
                is "normal variation". One reference is a rough guide, not proof: a longer window, and the same time of day, make it fairer.
              </p>
              <p className="explain">
                Rates and shares hardly depend on how busy it was; positions per minute and aircraft in range do. Signal, noise and gain have no better side, so they say
                higher or lower. Areas need {100} positions in each window, the whole station {200}, before anything is judged.
              </p>
            </details>
          </section>

          <section className="card" aria-labelledby="cmp-polar">
            {viewTabs}
            <div {...panelProps}>
              <div className="card-head">
                {controls}
                <div className="title-block">
                  <h2 id="cmp-polar">Coverage</h2>
                </div>
              </div>
              <div className="cmp-pair">
                <figure>
                  <figcaption>
                    <b>Before</b> · {fmtSpan(w.before)}
                    {before && ` · ${fmtInt(before.positions)} positions`}
                  </figcaption>
                  <PolarChart
                    cells={before?.cells ?? NONE}
                    reach={before?.reach ?? NONE}
                    aircraft={NONE}
                    unit={unit}
                    metric={metric}
                    band={band}
                    stale={loading}
                    themeKey={themeKey}
                    scaleKm={scaleKm}
                    view={polarView}
                    sectors={bSectors}
                    selected={watched}
                    onToggleSector={toggle}
                    hidden={hiddenLines}
                    label={`Coverage before the change, ${fmtSpan(w.before)}. The numbers are in the table above.`}
                  />
                </figure>
                <figure>
                  <figcaption>
                    <b>After</b> · {fmtSpan(w.after)}
                    {after && ` · ${fmtInt(after.positions)} positions`}
                  </figcaption>
                  <PolarChart
                    cells={after?.cells ?? NONE}
                    reach={after?.reach ?? NONE}
                    aircraft={NONE}
                    unit={unit}
                    metric={metric}
                    band={band}
                    stale={loading}
                    themeKey={themeKey}
                    scaleKm={scaleKm}
                    view={polarView}
                    sectors={aSectors}
                    selected={watched}
                    onToggleSector={toggle}
                    hidden={hiddenLines}
                    beforeReach={before?.reach}
                    label={`Coverage after the change, ${fmtSpan(w.after)}, with Before's reach dashed. The numbers are in the table above.`}
                  />
                </figure>
              </div>
              <PolarLegend metric={metric} themeKey={themeKey} showAircraft={false} view={polarView} before hidden={hiddenLines} onToggle={toggleLine} />
              {polarView === "cells" && watched.length === 0 && (
                <p className="explain small">
                  <button type="button" className="btn small" onClick={() => setPolarView("sectors")}>
                    Show sectors
                  </button>{" "}
                  to pick areas for the table.
                </p>
              )}
            </div>
          </section>

          <section className="card" aria-labelledby="cmp-alt">
            <div className="card-head">
              <div className="chart-controls">
                <Segmented
                  label="Direction"
                  value={altDir}
                  onChange={setAltDir}
                  options={[{ value: "all", label: "All" }, ...DIR_LABELS.map((l, i) => ({ value: String(i), label: l }))]}
                />
              </div>
              <div className="title-block">
                <h2 id="cmp-alt">{altExplain.title("How low it hears at each distance")}</h2>
              </div>
            </div>
            {altExplain.body}
            {state.len < HOUR_S && <p className="hint">Altitude is kept by the hour, so 30-minute windows often have none. Try 1 h or longer.</p>}
            <div className="cmp-pair">
              <figure>
                <figcaption>
                  <b>Before</b> · {fmtSpan(w.before)}
                </figcaption>
                <AltitudeChart
                  cells={bAlt.data?.cells ?? NONE}
                  dir={altDir === "all" ? null : Number(altDir)}
                  kept={null}
                  unit={unit}
                  themeKey={themeKey}
                  stale={bAlt.loading}
                  scaleKm={altScaleKm}
                  label={`Before, ${fmtSpan(w.before)}`}
                />
              </figure>
              <figure>
                <figcaption>
                  <b>After</b> · {fmtSpan(w.after)}
                </figcaption>
                <AltitudeChart
                  cells={aAlt.data?.cells ?? NONE}
                  dir={altDir === "all" ? null : Number(altDir)}
                  kept={bAlt.data ? { label: "Before", cells: bAlt.data.cells } : null}
                  unit={unit}
                  themeKey={themeKey}
                  stale={aAlt.loading}
                  scaleKm={altScaleKm}
                  label={`After, ${fmtSpan(w.after)}`}
                />
              </figure>
            </div>
            <AltitudeLegend themeKey={themeKey} kept={bAlt.data ? { label: "Before's lowest (on After)", cells: [] } : null} lineLabel="Lowest heard" keptPrefix="" />
          </section>
        </>
      )}
    </div>
  );
}

function WindowRow(props: { name: string; help?: string; span: Span; r: WindowResult | null; go: (path: string) => void; children?: React.ReactNode }) {
  const { name, help, span, r, go } = props;
  const link = `/timeline?at=${span.from}`;
  return (
    <tr>
      <th scope="row" title={help}>
        {name}
        {help && <span className="visually-hidden"> ({help})</span>}
      </th>
      <td>{fmtSpan(span)}</td>
      <td className="cmp-data">{r === null ? "…" : r.positions === 0 ? "no data" : `${fmtInt(r.positions)} positions${r.blocksWithData < r.blocksInWindow ? `, ${r.blocksWithData} of ${r.blocksInWindow} blocks` : ""}`}</td>
      <td className="cmp-tools">
        {props.children}
        <a href={link} className="btn small" onClick={inApp(go, link)}>
          On timeline
        </a>
      </td>
    </tr>
  );
}

// ---- The numbers ----

function Results(props: {
  unit: Unit;
  band: -1 | 0 | 1 | 2;
  before: WindowResult;
  after: WindowResult;
  reference: WindowResult | null;
  w: { before: Span; after: Span; reference: Span };
  watched: ReturnType<typeof useWatchedSectors>["watched"];
  bStats: StatsPoint[] | null;
  aStats: StatsPoint[] | null;
  rStats: StatsPoint[] | null;
}) {
  const { unit, band, before, after, reference, w, watched } = props;
  const secs = (r: WindowResult) => r.blocksWithData * 600;
  const all = useMemo(() => {
    const t = (r: WindowResult | null) => (r ? totals(r.cells, r.reach, band, secs(r)) : null);
    return { b: t(before)!, a: t(after)!, r: t(reference) };
  }, [before, after, reference, band]);
  const dirs = useMemo(() => {
    const d = (r: WindowResult | null) => (r ? byDirection(r.cells, r.reach, band, secs(r)) : null);
    return { b: d(before)!, a: d(after)!, r: d(reference) };
  }, [before, after, reference, band]);
  const sectors = useMemo(
    () =>
      watched.map((k) => {
        const { dir, band: b } = parseSector(k);
        const keep = (slice: number, ring: number) => dirOfSlice(slice) === dir && (ring === -1 || bandOfRing(ring, unit) === b);
        const t = (r: WindowResult | null) => (r ? totals(r.cells, r.reach, band, secs(r), keep) : null);
        return { k, b: t(before)!, a: t(after)!, r: t(reference) };
      }),
    [watched, before, after, reference, band, unit],
  );
  const rec = useMemo(() => {
    const r = (s: StatsPoint[] | null, span: Span) => (s ? receiver(s, span) : null);
    return { b: r(props.bStats, w.before), a: r(props.aStats, w.after), r: r(props.rStats, w.reference) };
  }, [props.bStats, props.aStats, props.rStats, w]);

  return (
    <>
      <div className="table-scroll">
        <table className="cmp-table">
          <caption className="visually-hidden">The whole station, before and after</caption>
          <thead>
            <tr>
              <th scope="col">Whole station</th>
              <th scope="col">Before</th>
              <th scope="col">After</th>
              <th scope="col">Change</th>
              <th scope="col">After is</th>
            </tr>
          </thead>
          <tbody>
            {STATION_MEASURES.map((m) => (
              <MeasureRow key={m.key} m={m} first={all.b} second={all.a} v={judge(m, all.b, all.a, all.r)} unit={unit} />
            ))}
            {rec.b &&
              rec.a &&
              RECEIVER_MEASURES.map((m) => <MeasureRow key={m.key} m={m} first={rec.b!} second={rec.a!} v={judge(m, rec.b!, rec.a!, rec.r)} unit={unit} />)}
          </tbody>
        </table>
      </div>

      <div className="table-scroll">
        <table className="sector-table cmp-areas">
          <caption className="visually-hidden">By direction and watched sector, before and after</caption>
          <thead>
            <tr>
              <th scope="col">Area</th>
              <th scope="col">Positions</th>
              {AREA_MEASURES.map((m) => (
                <th key={m.key} scope="col">
                  {m.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {SECTOR_DIRS.map((name, d) => (
              <AreaRow key={name} name={name} first={dirs.b[d]!} second={dirs.a[d]!} judge={(m) => judge(m, dirs.b[d]!, dirs.a[d]!, dirs.r?.[d] ?? null)} was="was" unit={unit} />
            ))}
            {sectors.length > 0 && (
              <tr className="cmp-group">
                <th scope="colgroup" colSpan={2 + AREA_MEASURES.length}>
                  Watched sectors
                </th>
              </tr>
            )}
            {sectors.map((s, i) => (
              <AreaRow
                key={s.k}
                name={
                  <>
                    <span className="badge">{i + 1}</span> {sectorName(s.k, unit)}
                  </>
                }
                first={s.b}
                second={s.a}
                judge={(m) => judge(m, s.b, s.a, s.r)}
                was="was"
                unit={unit}
              />
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
