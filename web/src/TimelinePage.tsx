import { useCallback, useEffect, useMemo, useState } from "react";
import type { GainMarkers } from "./SettingsMenu.tsx";
import { fetchAltitude, fetchDistance, fetchLow, fetchRange, fetchSeries, type DistancePoint, fetchWindow, listMarkers, type HistoryRange, type MarkerRow, type Series } from "./api.ts";
import { AltitudeChart, AltitudeLegend, type KeptLine } from "./AltitudeChart.tsx";
import { Coverage3D, Coverage3DLegend, type Mode3D } from "./Coverage3D.tsx";
import { MODES_3D, byDirection } from "./view3d.ts";
import { DIR_LABELS, positionsByRing, reachExtent } from "../../src/collector/grid.ts";
import { useChartPrefs } from "./ChartControls.tsx";
import { SectorPanel, useWatchedSectors, type KeptSectors } from "./SectorTable.tsx";
import { summarize } from "./sectors.ts";
import { PolarChart, PolarLegend, useHiddenLines } from "./PolarChart.tsx";
import { Segmented } from "./Segmented.tsx";
import { useExplain } from "./Explain.tsx";
import { StatsCharts } from "./StatsCharts.tsx";
import { TimelineStrip } from "./TimelineStrip.tsx";
import { BLOCK_S, DAY_S, HOUR_S, fmtDuration, fmtSpan, fmtViewLength, snap, type Span } from "./time.ts";
import { useLatest, usePoll } from "./usePoll.ts";
import { useStuck } from "./useStuck.ts";
import { useNumberPref, usePref } from "./usePref.ts";
import { fmtDist, fmtInt, type Unit } from "./units.ts";

const WIDTHS = [
  { value: 600, label: "10 min" },
  { value: HOUR_S, label: "1 h" },
  { value: 6 * HOUR_S, label: "6 h" },
  { value: DAY_S, label: "24 h" },
  { value: 7 * DAY_S, label: "7 d" },
] as const;

/** How far the strip zooms in: six 10-minute blocks. */
const MIN_VIEW_S = HOUR_S;
/** How far it zooms out at least, even with little data stored. */
const MIN_MAX_VIEW_S = 6 * HOUR_S;

/** A slice needs this many positions before its reach is worth judging. */
const ENOUGH_POSITIONS = 20;

/** The same empty list each time, so charts given "nothing" don't redraw for it. */
const NONE: never[] = [];
const spanKey = (s: Span) => `${s.from}:${s.to}`;
const getWindow = (s: Span, signal: AbortSignal) => fetchWindow(s.from, s.to, signal);
const getAltitude = (s: Span, signal: AbortSignal) => fetchAltitude(s.from, s.to, signal);
const getLow = (s: Span, signal: AbortSignal) => fetchLow(s.from, s.to, signal);
const ALT_VIEWS = [
  { value: "chart", label: "Chart", hint: "8 directions, by the hour" },
  { value: "3d", label: "3D", hint: "every 5° cell, turn it around" },
] as const;
type AltView = (typeof ALT_VIEWS)[number]["value"];
const EXPLAIN_3D: Record<Mode3D, string> = {
  floor: "Each block is one 5° cell, raised to the lowest altitude heard there. Look for directions where the floor rises close in: something is in the way.",
  layers: "Below 10,000 ft, a block for every 1,000 ft of each cell that has positions. Gaps near the ground show where low aircraft aren't heard.",
  dirs: "The 8 directions of the altitude chart, by 1,000 ft all the way up. Kept by the hour, so a window under an hour may have none.",
};

/** What the strip does with a mouse and keyboard: groups of how, then what. */
const STRIP_HINTS: { group: string; rows: [string, string][] }[] = [
  {
    group: "Mouse",
    rows: [
      ["Scroll", "Zoom"],
      ["Shift+scroll, or drag the time labels", "Pan"],
      ["Drag on empty space", "New window"],
      ["Double-click the window", "Zoom to it"],
    ],
  },
  {
    group: "Keys, with the timeline selected",
    rows: [
      ["← →", "Move the window"],
      ["Page Up / Page Down", "Move it by its length"],
      [", and .", "Previous or next marker"],
      ["[ ]", "Narrower or wider"],
      ["+ −", "Zoom"],
    ],
  },
];

export function TimelinePage({ unit, themeKey, steady, gainMarkers }: { unit: Unit; themeKey: string; steady: boolean; gainMarkers: GainMarkers }) {
  // Lines hidden from the polar legend, shared by every polar chart.
  const [hiddenLines, toggleLine] = useHiddenLines();
  // How much history there is; refreshed each minute so new blocks appear. One
  // failed refresh keeps the page as it is, with a note (only the first load's
  // failure replaces the page).
  const { data: range, error: rangeError } = usePoll<HistoryRange>(fetchRange, 60_000, []);
  const [width, setWidth] = useNumberPref("windowWidth", HOUR_S);
  // How much time the strip shows: zoomed with the wheel, a pinch or + and -.
  const [viewSpanPref, setViewSpan] = useNumberPref("viewSpan", DAY_S);
  const { metric, band, view: polarView, setView: setPolarView, viewTabs, panelProps, controls } = useChartPrefs(unit);
  const { watched, toggle, clear } = useWatchedSectors(unit);
  const [keptSectors, setKeptSectors] = useState<KeptSectors | null>(null);
  // A kept "before" is added up in the unit's bands, so it doesn't survive a change of unit.
  useEffect(() => setKeptSectors(null), [unit]);

  const [win, setWin] = useState<Span | null>(null);
  const [viewEnd, setViewEnd] = useState<number | null>(null);
  // A link can open the Timeline at a time: ?at= puts the window just after it.
  const [requested] = useState(() => {
    const q = new URLSearchParams(location.search);
    const at = Number(q.get("at"));
    return q.has("at") && Number.isFinite(at) ? at : null;
  });
  /** While true, the window and view stay on the newest data as blocks arrive. */
  const [following, setFollowing] = useState(requested === null);

  const first = range?.first ?? null;
  const last = range?.last ?? null;
  const data: Span | null = useMemo(() => (first !== null && last !== null ? { from: first, to: last } : null), [first, last]);
  // While there's little history, show no more than there is (the saved zoom comes back as it grows).
  const maxViewSpan = data ? Math.max(MIN_MAX_VIEW_S, (data.to - data.from) * 1.1) : MIN_MAX_VIEW_S;
  const viewSpan = Math.min(viewSpanPref, maxViewSpan);

  // Start on (and keep following) the newest data.
  useEffect(() => {
    if (!data || !following) return;
    const len = Math.min(width, data.to - data.from);
    setWin({ from: data.to - len, to: data.to });
    setViewEnd(data.to);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.from, data?.to, following]);

  // Opened at a requested time: place the window there once the data range is known.
  useEffect(() => {
    if (requested === null || !data || win) return;
    const len = Math.min(width, data.to - data.from);
    const from = Math.min(Math.max(snap(requested, BLOCK_S), data.from), data.to - len);
    setWin({ from, to: from + len });
    setViewEnd(Math.min(data.to, Math.max(from + len + viewSpan / 2, data.from + viewSpan)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requested, data?.from, data?.to]);

  const view: Span | null = useMemo(() => (viewEnd === null ? null : { from: viewEnd - viewSpan, to: viewEnd }), [viewEnd, viewSpan]);

  const changeWindow = useCallback(
    (w: Span) => {
      setWin(w);
      setWidth(w.to - w.from);
      setFollowing(data !== null && w.to >= data.to);
      // Keep the window in view.
      setViewEnd((end) => {
        if (end === null) return w.to;
        if (w.from < end - viewSpan) return w.from + viewSpan;
        if (w.to > end) return w.to;
        return end;
      });
    },
    [data, setWidth, viewSpan],
  );

  // The view may run a little past either end of the data, but not off it.
  const clampEnd = useCallback(
    (end: number, span: number) => (data ? Math.min(Math.max(end, data.from + Math.min(span, DAY_S) / 4), data.to + span * 0.05) : end),
    [data],
  );
  const pan = useCallback(
    (delta: number) => {
      if (!data) return;
      setViewEnd((end) => clampEnd((end ?? data.to) + delta, viewSpan));
    },
    [data, viewSpan, clampEnd],
  );

  /** Zoom by `factor` (above 1 zooms out), keeping the time `at` where it is on screen. */
  const zoom = useCallback(
    (factor: number, at?: number) => {
      if (!data || viewEnd === null) return;
      const span = Math.min(maxViewSpan, Math.max(MIN_VIEW_S, viewSpan * factor));
      if (span === viewSpan) return;
      const from = viewEnd - viewSpan;
      const anchor = at ?? (win ? (win.from + win.to) / 2 : viewEnd - viewSpan / 2);
      const share = (anchor - from) / viewSpan;
      setViewSpan(Math.round(span));
      setViewEnd(clampEnd(anchor - share * span + span, span));
    },
    [data, viewEnd, viewSpan, maxViewSpan, win, clampEnd, setViewSpan],
  );

  /** Show this span, with some room either side. */
  const showSpan = useCallback(
    (s: Span, margin = 0.15) => {
      if (!data) return;
      const span = Math.min(maxViewSpan, Math.max(MIN_VIEW_S, (s.to - s.from) * (1 + 2 * margin)));
      setViewSpan(Math.round(span));
      setViewEnd(clampEnd((s.from + s.to) / 2 + span / 2, span));
    },
    [data, maxViewSpan, clampEnd, setViewSpan],
  );

  // Series for the visible span (with a margin), fetched a moment after the view settles.
  const [series, setSeries] = useState<Series | null>(null);
  const [seriesError, setSeriesError] = useState<string | null>(null);
  const [distance, setDistance] = useState<DistancePoint[] | null>(null);
  // Stretches when recording was paused, from the paused and resumed markers, and when history
  // wasn't saved because the drive was nearly full (a restart meanwhile adds another "stopped": the first counts).
  const pausedSpans = useMemo(() => {
    const out: { from: number; to: number; why?: "full" }[] = [];
    if (!series) return out;
    const pairs = [
      { begin: "paused", end: "resumed", why: undefined },
      { begin: "history_stopped", end: "history_saved", why: "full" as const },
    ];
    for (const p of pairs) {
      let start: number | null = null;
      for (const m of series.markers) {
        if (m.source !== "auto") continue;
        if (m.kind === p.begin) start ??= m.time;
        else if (m.kind === p.end) {
          out.push({ from: start ?? series.from, to: m.time, why: p.why });
          start = null;
        }
      }
      if (start !== null) out.push({ from: start, to: Math.max(start, Date.now() / 1000), why: p.why });
    }
    return out;
  }, [series]);
  // Automatic gain markers can be many (autogain steps all day), so they can be hidden.
  const shown = useCallback((m: MarkerRow) => gainMarkers === "show" || !(m.source === "auto" && m.kind === "gain"), [gainMarkers]);
  const markers = useMemo(() => (series?.markers ?? []).filter(shown), [series, shown]);
  const loadAllMarkers = useCallback(async () => (await listMarkers()).filter(shown), [shown]);
  const seriesKey = view ? `${snap(view.from - viewSpan / 2, HOUR_S)}:${snap(view.to + viewSpan / 2, HOUR_S)}` : null;
  useEffect(() => {
    if (!seriesKey) return;
    const [from, to] = seriesKey.split(":").map(Number) as [number, number];
    const ctrl = new AbortController();
    const id = window.setTimeout(() => {
      fetchSeries(from, to, ctrl.signal).then(
        (s) => {
          setSeries(s);
          setSeriesError(null);
        },
        (e: unknown) => {
          if (!ctrl.signal.aborted) setSeriesError(e instanceof Error ? e.message : String(e));
        },
      );
      // Its own request: it unpacks stored periods, so it may come a little later than the rest.
      fetchDistance(from, to, ctrl.signal).then(
        (d) => setDistance(d.points),
        () => {},
      );
    }, 150);
    return () => {
      clearTimeout(id);
      ctrl.abort();
    };
  }, [seriesKey, range?.last]);

  // The window's polar data and altitude, refetched as the window moves: one
  // request at a time, the newest window next, so results keep coming while dragging.
  // Charts dim only when an answer is slow (or failed), not on every request made while dragging.
  const { data: result, error: resultError, slow } = useLatest(win, spanKey, getWindow);
  const { data: alt, error: altError, slow: altSlow } = useLatest(win, spanKey, getAltitude);
  const [altDir, setAltDir] = usePref("altDir", "all", ["all", ...DIR_LABELS.map((_, i) => String(i))]);
  const [kept, setKept] = useState<KeptLine | null>(null);
  const altExplain = useExplain(
    "alt",
    "Farther aircraft have to be higher to be heard: the Earth curves away, and roofs, trees and hills block low signals. The orange line is the lowest altitude heard at each distance (the 1st percentile, so one bad altitude report doesn't move it). Raise the antenna or clear its view and the line should drop. To compare, keep the line from before a change, then scrub to after it.",
  );
  const [altView, setAltView] = usePref<AltView>("altView", "chart", ["chart", "3d"]);
  const [mode3d, setMode3d] = usePref<Mode3D>("mode3d", "floor", MODES_3D);
  // Only fetched while the 3D view is on show.
  const { data: low, error: lowError, slow: lowSlow } = useLatest(altView === "3d" ? win : null, spanKey, getLow);
  // A note on what's missing (steps, or for the 8 directions any altitude) shows for a few seconds when it
  // first applies (or the Show mode changes), then gets out of the way; the subtitle keeps saying it.
  const noSteps = !byDirection(mode3d) && !!low && low.seconds > 0 && low.secondsWithSteps === 0;
  const noAlt = byDirection(mode3d) && !!alt && alt.coveredSeconds === 0;
  const missing = noSteps || noAlt;
  const [noStepsNote, setNoStepsNote] = useState(false);
  useEffect(() => {
    setNoStepsNote(missing);
    if (!missing) return;
    const t = setTimeout(() => setNoStepsNote(false), 6000);
    return () => clearTimeout(t);
  }, [missing, mode3d]);

  // The steady scale while scrubbing: how far coverage reached anywhere in the visible span (leaving out stray
  // positions far beyond the rest), at all altitudes, and below 10k ft for the 3D Layers.
  const { data: spanCoverage } = useLatest(steady && view ? view : null, spanKey, getWindow);
  const spanKm = useMemo(() => {
    if (!spanCoverage) return { all: null, low: null };
    const all = reachExtent(positionsByRing(spanCoverage.cells, (c) => c.positions)).km;
    const low = reachExtent(positionsByRing(spanCoverage.cells, (c) => c.bandPositions[0])).km;
    return { all: all || null, low: low || null };
  }, [spanCoverage]);

  const bandReach = useMemo(() => (result ? result.reach.filter((r) => r.band === band) : []), [result, band]);
  const sectors = useMemo(() => summarize(result?.cells ?? NONE, result?.reach ?? NONE, band, unit), [result, band, unit]);
  const judged = bandReach.filter((r) => r.positions >= ENOUGH_POSITIONS).length;
  const sparse = result !== null && bandReach.length > 0 && judged < bandReach.length / 2;
  const nextWidth = WIDTHS.find((w) => w.value > (win ? win.to - win.from : 0));

  const setPresetWidth = (w: number) => {
    if (!win || !data) return;
    const len = Math.min(w, data.to - data.from);
    const next = { from: Math.max(data.from, win.to - len), to: Math.max(data.from, win.to - len) + len };
    changeWindow(next);
    // A window wider than the strip shows: zoom out so all of it can be seen and dragged.
    if (len > viewSpan * 0.8) showSpan(next);
  };

  const [stripRef, stuck] = useStuck<HTMLElement>();

  if (!range) return <div className="empty">{rangeError ? `Can't reach the collector: ${rangeError}. It keeps trying.` : "Loading…"}</div>;
  if (!data) return <div className="empty">No history yet. The first 10-minute block is saved when it ends.</div>;
  // The range is in, and the window is placed on the next render.
  if (!win || !view) return <div className="empty">Loading…</div>;

  const winLen = win.to - win.from;
  // A window not one of the presets: its length shows as one more, chosen, option, so it's always in view.
  const custom = !WIDTHS.some((w) => w.value === winLen);
  const best995 = bandReach.reduce((m, r) => Math.max(m, r.p995Km), 0);

  return (
    <div className="timeline">
      <section className={`card strip-card${stuck ? " stuck" : ""}`} aria-label="Timeline" ref={stripRef}>
        <div className="strip-fade" aria-hidden="true" />
        <div className="strip-tools">
          <Segmented label="Window" value={custom ? -1 : winLen} onChange={(w) => w !== -1 && setPresetWidth(w)} options={custom ? [...WIDTHS, { value: -1, label: fmtDuration(winLen), ariaLabel: `${fmtDuration(winLen)}, set on the timeline` }] : WIDTHS} />
          <button type="button" className="btn" onClick={() => setFollowing(true)} aria-pressed={following}>
            {following ? "Following latest" : "Jump to latest"}
          </button>
          <span className="spacer" />
          <div className="zoom" role="group" aria-label="Zoom the timeline">
            <span className="zoom-len" aria-live="polite">
              Showing {fmtViewLength(viewSpan)}
            </span>
            <button type="button" className="btn icon" onClick={() => zoom(1 / 1.6)} disabled={viewSpan <= MIN_VIEW_S} aria-label="Zoom in" title="Zoom in (+)">
              +
            </button>
            <button type="button" className="btn icon" onClick={() => zoom(1.6)} disabled={viewSpan >= maxViewSpan} aria-label="Zoom out" title="Zoom out (−)">
              −
            </button>
            <button type="button" className="btn" onClick={() => showSpan(data, 0.02)} title="Zoom out to everything recorded">
              Show all
            </button>
          </div>
        </div>
        {(rangeError || seriesError) && (
          <p className="inline-error" role="status">
            ⚠ Not updating: can't reach the collector ({rangeError ?? seriesError}). It keeps trying.
          </p>
        )}
        <TimelineStrip
          view={view}
          data={data}
          blocks={series?.blocks ?? NONE}
          markers={markers}
          loadAllMarkers={loadAllMarkers}
          paused={pausedSpans}
          window={win}
          onWindow={changeWindow}
          onPan={pan}
          onZoom={zoom}
          onShowWindow={() => showSpan(win, 1)}
        />
        {/* Mouse and keyboard only, so hidden where there's no hover (phones, tablets). */}
        <div className="help strip-hints">
          <button type="button" className="explained" aria-describedby="strip-hints">
            Mouse and keyboard controls
          </button>
          <div className="hint-pop" id="strip-hints" role="tooltip">
            <table>
              {STRIP_HINTS.map(({ group, rows }) => (
                <tbody key={group}>
                  <tr>
                    <th colSpan={2} scope="colgroup" className="group">
                      {group}
                    </th>
                  </tr>
                  {rows.map(([how, what]) => (
                    <tr key={how}>
                      <th scope="row">{how}</th>
                      <td>{what}</td>
                    </tr>
                  ))}
                </tbody>
              ))}
            </table>
          </div>
        </div>
      </section>

      <section className="card" aria-labelledby="tl-title">
        {viewTabs}
        <div {...panelProps}>
        <div className="card-head">
          {controls}
          <div className="title-block">
            <h2 id="tl-title">{fmtSpan(win)}</h2>
            <p className="subtitle">
              {result && (
                <>
                  {fmtInt(result.positions)} positions · {result.uniqueExact ? "" : "at least "}
                  {fmtInt(result.uniqueAircraft)} aircraft
                  {best995 > 0 && ` · best 99.5% reach ${fmtDist(best995, unit)}`}
                  {result.blocksWithData < result.blocksInWindow && ` · data for ${result.blocksWithData} of ${result.blocksInWindow} blocks`}
                </>
              )}
            </p>
          </div>
        </div>
        {resultError && (
          <p className="inline-error" role="status">
            ⚠ Couldn't load this window ({resultError}). Trying again…
          </p>
        )}
        <PolarChart
          cells={result?.cells ?? NONE}
          reach={result?.reach ?? NONE}
          aircraft={NONE}
          unit={unit}
          metric={metric}
          band={band}
          stale={slow}
          themeKey={themeKey}
          scaleKm={steady ? spanKm.all : null}
          view={polarView}
          sectors={sectors}
          selected={watched}
          onToggleSector={toggle}
          hidden={hiddenLines}
        />
        {/* Below the chart, so it doesn't push the chart down when it comes and goes while scrubbing. */}
        <div className="hint-slot">
          {sparse && nextWidth && (
            <p className="hint" role="status">
              Only {judged} of {bandReach.length} directions have {ENOUGH_POSITIONS}+ positions in this window, so reach is hard to judge.{" "}
              <button type="button" className="btn small" onClick={() => setPresetWidth(nextWidth.value)}>
                Try {nextWidth.label}
              </button>
            </p>
          )}
        </div>
        <PolarLegend metric={metric} themeKey={themeKey} showAircraft={false} view={polarView} hidden={hiddenLines} onToggle={toggleLine} />
        <SectorPanel
          watched={watched}
          onToggle={toggle}
          onClear={clear}
          summary={sectors}
          unit={unit}
          band={band}
          current={{ label: fmtSpan(win), seconds: winLen, from: win.from }}
          kept={keptSectors}
          onKeep={setKeptSectors}
          view={polarView}
          onView={setPolarView}
        />
        </div>
      </section>

      <section className="card" aria-labelledby="alt-title">
        <div className="view-tabs" role="tablist" aria-label="Altitude view">
          {ALT_VIEWS.map((v) => (
            <button
              key={v.value}
              type="button"
              role="tab"
              id={`alt-tab-${v.value}`}
              aria-controls="alt-panel"
              data-view={v.value}
              aria-selected={v.value === altView}
              tabIndex={v.value === altView ? 0 : -1}
              onClick={() => setAltView(v.value)}
              onKeyDown={(e) => {
                if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                e.preventDefault();
                const next = altView === "chart" ? "3d" : "chart";
                setAltView(next);
                (e.currentTarget.parentElement?.querySelector(`[data-view="${next}"]`) as HTMLElement | null)?.focus();
              }}
            >
              <span className="tab-label">{v.label}</span>
              <span className="tab-hint">{v.hint}</span>
            </button>
          ))}
        </div>
        <div id="alt-panel" role="tabpanel" aria-labelledby={`alt-tab-${altView}`}>
        {altView === "3d" ? (
          <>
            <div className="card-head">
              <div className="chart-controls">
                <Segmented
                  label="Show"
                  value={mode3d}
                  onChange={setMode3d}
                  options={[
                    { value: "floor", label: "Floor" },
                    { value: "layers", label: "Layers below 10k ft" },
                    { value: "dirs", label: "All, by 45°" },
                  ]}
                />
              </div>
              <div className="title-block">
                <h2 id="alt-title">How low it hears, all around</h2>
                <p className="subtitle">
                  {fmtSpan(win)}
                  {noAlt
                    ? " · no altitude data"
                    : noSteps
                    ? " · no 1,000 ft steps"
                    : !byDirection(mode3d) && low && low.seconds > 0 && low.secondsWithSteps < low.seconds && ` · 1,000 ft steps for ${Math.round((low.secondsWithSteps / low.seconds) * 100)}% of it`}
                </p>
              </div>
            </div>
            <p className="explain">
              {EXPLAIN_3D[mode3d]}
            </p>
            {(lowError || resultError) && (
              <p className="inline-error" role="status">
                ⚠ Couldn't load this window ({lowError ?? resultError}). Trying again…
              </p>
            )}
            <div className="chart-slot">
              <Coverage3D cells={result?.cells ?? NONE} low={low} alt={alt} mode={mode3d} hours={winLen / 3600} unit={unit} themeKey={themeKey} stale={slow || lowSlow || (byDirection(mode3d) && altSlow)} scaleKm={steady ? (mode3d === "layers" ? spanKm.low : spanKm.all) : null} label={fmtSpan(win)} />
              {missing && noStepsNote && (
                <p className="hint overlay dismissable" role="status">
                  <span>
                    {noAlt
                      ? winLen < 3600
                        ? "Altitude by direction is kept by the hour, so a window shorter than an hour often has none. Try 1 h or longer."
                        : "No altitude data for this time."
                      : mode3d === "layers"
                      ? "No 1,000 ft steps for this time: they're kept from when this version began running."
                      : "No 1,000 ft steps for this time, so each floor is the lowest altitude heard."}
                  </span>
                  <button type="button" className="overlay-close" aria-label="Hide this note" title="Hide" onClick={() => setNoStepsNote(false)}>×</button>
                </p>
              )}
            </div>
            <Coverage3DLegend themeKey={themeKey} mode={mode3d} />
          </>
        ) : (
        <>
        <div className="card-head">
          <div className="chart-controls">
            <Segmented
              label="Direction"
              value={altDir}
              onChange={setAltDir}
              options={[{ value: "all", label: "All" }, ...DIR_LABELS.map((l, i) => ({ value: String(i), label: l }))]}
            />
            <button
              type="button"
              className="btn"
              disabled={!alt || alt.coveredFrom === null || alt.coveredTo === null}
              onClick={() => alt && alt.coveredFrom !== null && alt.coveredTo !== null && setKept({ label: fmtSpan({ from: alt.coveredFrom, to: alt.coveredTo }), cells: alt.cells })}
            >
              Keep this line to compare
            </button>
            <button type="button" className="btn" disabled={!kept} onClick={() => setKept(null)}>
              Clear kept line
            </button>
          </div>
          <div className="title-block">
            <h2 id="alt-title">{altExplain.title("How low it hears at each distance")}</h2>
            <p className="subtitle">
              {alt && alt.coveredFrom !== null && alt.coveredTo !== null
                ? `${fmtSpan({ from: alt.coveredFrom, to: alt.coveredTo })} · by the hour${alt.inProgress ? ", including the hour in progress" : ""}`
                : "Kept by the hour"}
            </p>
          </div>
        </div>
        {altExplain.body}
        {altError && (
          <p className="inline-error" role="status">
            ⚠ Couldn't load altitudes for this window ({altError}). Trying again…
          </p>
        )}
        <div className="chart-slot">
          <AltitudeChart
            cells={alt?.cells ?? NONE}
            dir={altDir === "all" ? null : Number(altDir)}
            kept={kept}
            unit={unit}
            themeKey={themeKey}
            stale={altSlow}
            scaleKm={steady ? spanKm.all : null}
            label={fmtSpan(win)}
          />
          {alt && alt.coveredSeconds === 0 && (
            <p className="hint overlay" role="status">
              {winLen < 3600
                ? "Altitude is kept by the hour, so a window shorter than an hour often has none. Try 1 h or longer."
                : "No altitude data for this time. It's kept from when this version of the collector began running."}
            </p>
          )}
        </div>
        <AltitudeLegend themeKey={themeKey} kept={kept} />
        </>
        )}
        </div>
      </section>

      {series && (
        <section className="card" aria-labelledby="stats-title">
          <h2 id="stats-title">Receiver over time</h2>
          <StatsCharts view={view} window={win} stats={series.stats} distance={distance} unit={unit} markers={markers} bucketSeconds={series.bucketSeconds} />
        </section>
      )}
    </div>
  );
}
