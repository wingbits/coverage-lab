// Compare, two stations: the station on show (A) against another station's
// feed of the same type (B), over the same time. Made for hardware tests with
// two receivers side by side: both hear the same aircraft, so traffic doesn't
// favour either. Only the time both were recording counts, and a difference
// is judged by how steady it is across the window (judgePair in compare.ts).

import { useExplain } from "./Explain.tsx";
import { useMemo, useState, useEffect } from "react";
import { DIR_LABELS, RING_KM, positionsByRing, reachExtent } from "../../src/collector/grid.ts";
import { FEED_TYPE_LABEL } from "../../src/stations/feed-types.ts";
import {
  fetchAltitude,
  fetchPair,
  fetchRange,
  fetchSeries,
  listMarkers,
  type FeedType,
  type HistoryRange,
  type MarkerRecord,
  type PairResult,
  type PairSide,
  type StationRow,
  type Target,
} from "./api.ts";
import { AltitudeChart, AltitudeLegend } from "./AltitudeChart.tsx";
import { useChartPrefs } from "./ChartControls.tsx";
import { AREA_MEASURES, RECEIVER_MEASURES, STATION_MEASURES, byDirection, judgePair, placePair, receiver, totals, type Measure, type Totals } from "./compare.ts";
import { AreaRow, MeasureRow } from "./compareTable.tsx";
import { inApp } from "./navigate.ts";
import { PolarChart, PolarLegend, useHiddenLines, type Band } from "./PolarChart.tsx";
import { sectorName, useWatchedSectors } from "./SectorTable.tsx";
import { SECTOR_DIRS, bandOfRing, dirOfSlice, parseSector, summarize } from "./sectors.ts";
import { Segmented } from "./Segmented.tsx";
import { Select } from "./Select.tsx";
import { DAY_S, HOUR_S, fmtDayTime, fmtSpan, fromLocalInput, toLocalInput, type Span } from "./time.ts";
import { useLatest, usePoll } from "./usePoll.ts";
import { fmtDist, fmtInt, type Unit } from "./units.ts";

const LENGTHS = [
  { value: HOUR_S, label: "1 h" },
  { value: 6 * HOUR_S, label: "6 h" },
  { value: DAY_S, label: "24 h" },
  { value: 7 * DAY_S, label: "7 days" },
] as const;

/** Receivers farther apart than this get a note: the charts assume one spot. */
const APART_NOTE_M = 300;
const NONE: never[] = [];

interface PairState {
  b: string | null;
  len: number;
  /** When the window ends; null: the last whole block, following now. */
  end: number | null;
}

function readLink(): PairState {
  const q = new URLSearchParams(location.search);
  const len = Number(q.get("len"));
  const end = q.get("end");
  return { b: q.get("b"), len: LENGTHS.some((l) => l.value === len) ? len : 6 * HOUR_S, end: end && Number.isFinite(Number(end)) ? Number(end) : null };
}

function writeLink(s: PairState) {
  const q = new URLSearchParams({ mode: "stations" });
  if (s.b) q.set("b", s.b);
  q.set("len", String(s.len));
  if (s.end !== null) q.set("end", String(s.end));
  const url = `/compare?${q}`;
  if (location.pathname + location.search !== url) history.replaceState(null, "", url);
}

type PairKey = { other: string; span: Span };
const pairKey = (k: PairKey) => `${k.other}:${k.span.from}:${k.span.to}`;
const getPair = (k: PairKey, signal: AbortSignal) => fetchPair(k.other, k.span.from, k.span.to, signal);
type SideKey = { target?: Target; span: Span };
const sideKey = (k: SideKey) => `${k.target?.station ?? ""}:${k.span.from}:${k.span.to}`;
const getAltitude = (k: SideKey, signal: AbortSignal) => fetchAltitude(k.span.from, k.span.to, signal, k.target);
const getSeries = (k: SideKey, signal: AbortSignal) => fetchSeries(k.span.from, k.span.to, signal, k.target);

export function TwoStations(props: {
  unit: Unit;
  themeKey: string;
  go: (path: string) => void;
  stations: StationRow[];
  stationId: string;
  feedType: FeedType;
  chooseStation: (id: string) => void;
}) {
  const { unit, themeKey, go, stations, stationId, feedType } = props;
  const [state, setState] = useState<PairState>(readLink);
  const set = (p: Partial<PairState>) => setState((s) => ({ ...s, ...p }));
  const [hiddenLines, toggleLine] = useHiddenLines();
  const { data: range, error: rangeError } = usePoll<HistoryRange>(fetchRange, 60_000, []);
  const { metric, band, view: polarView, setView: setPolarView, viewTabs, panelProps, controls } = useChartPrefs(unit);
  const { watched, toggle } = useWatchedSectors(unit);
  const [altDir, setAltDir] = useState("all");
  const altExplain = useExplain("pair-alt", "Covers the whole chosen window, including time only one station recorded. Altitude is saved by the hour.");

  const self = stations.find((s) => s.id === stationId);
  // Stations with a working feed of the same type: ADS-B against ADS-B.
  const others = stations.filter((s) => s.id !== stationId && s.feeds.some((f) => f.type === feedType && f.state !== "broken"));
  const other = others.find((s) => s.id === state.b) ?? others[0] ?? null;
  const nameA = self?.name ?? "This station";
  const nameB = other?.name ?? "";
  const target: Target | undefined = other ? { station: other.id, feed: feedType } : undefined;

  useEffect(() => writeLink({ ...state, b: other?.id ?? state.b }), [state, other?.id]);

  // Follows the newest stored block (the range is refreshed each minute) unless an end is chosen.
  const span = useMemo(() => (range?.last ? placePair(state.len, state.end, range.last) : null), [state.len, state.end, range?.last]);
  const pairK = other && span ? { other: other.id, span } : null;
  const pairQ = useLatest<PairKey, PairResult>(pairK, pairKey, getPair);
  const altA = useLatest<SideKey, Awaited<ReturnType<typeof fetchAltitude>>>(span ? { span } : null, sideKey, getAltitude);
  const sideB = span && target ? { span, target } : null;
  const altB = useLatest<SideKey, Awaited<ReturnType<typeof fetchAltitude>>>(sideB, sideKey, getAltitude);
  const serA = useLatest<SideKey, Awaited<ReturnType<typeof fetchSeries>>>(span ? { span } : null, sideKey, getSeries);
  const serB = useLatest<SideKey, Awaited<ReturnType<typeof fetchSeries>>>(sideB, sideKey, getSeries);
  const markersA = usePoll<MarkerRecord[]>(listMarkers, 60_000, []);
  const markersBQ = usePoll<{ station: string; list: MarkerRecord[] }>(
    (signal) => (target ? listMarkers(signal, target).then((list) => ({ station: target.station, list })) : Promise.resolve({ station: "", list: [] })),
    60_000,
    [target?.station],
  );

  // A result counts only once it's for the window and station on show: while another station's loads,
  // the last one's stays in these, and must not be shown under the new name.
  const p = pairK && pairQ.key === pairKey(pairK) ? pairQ.data : null;
  const freshB = sideB ? sideKey(sideB) : null;
  const altBData = altB.key === freshB ? altB.data : null;
  const serBData = serB.key === freshB ? serB.data : null;
  const markersB = markersBQ.data && markersBQ.data.station === target?.station ? markersBQ.data.list : null;

  // Both on one scale: how far both reach, leaving out stray positions far beyond the rest.
  const scaleKm = useMemo(
    () => reachExtent(positionsByRing([...(p?.a.cells ?? []), ...(p?.b.cells ?? [])], (c) => (band === -1 ? c.positions : c.bandPositions[band]))).km || null,
    [p, band],
  );
  const altScaleKm = useMemo(
    () => reachExtent(positionsByRing([...(altA.data?.cells ?? []), ...(altBData?.cells ?? [])], (c) => c.positions)).km || null,
    [altA.data, altBData],
  );
  const aSectors = useMemo(() => summarize(p?.a.cells ?? NONE, p?.a.reach ?? NONE, band, unit), [p, band, unit]);
  const bSectors = useMemo(() => summarize(p?.b.cells ?? NONE, p?.b.reach ?? NONE, band, unit), [p, band, unit]);

  if (!range) return <div className="empty">{rangeError ? `Can't reach the collector: ${rangeError}. It keeps trying.` : "Loading…"}</div>;
  if (!other) {
    return (
      <section className="card" aria-labelledby="pair-title">
        <h2 id="pair-title">Two stations, same time</h2>
        <p className="explain">
          Puts two receivers side by side over the same hours: two sets of hardware with their antennas in about the same spot, say. It needs a second station with an{" "}
          {FEED_TYPE_LABEL[feedType]} feed.{" "}
          <a href="/stations" onClick={inApp(go, "/stations")}>
            Add one on the Stations page
          </a>
          .
        </p>
      </section>
    );
  }
  if (range.first === null || range.last === null || !span) return <div className="empty">No history yet. The first 10-minute block is saved when it ends.</div>;

  // Notes: time only one recorded, how far apart they are, markers in the window.
  const notes: string[] = [];
  if (p) {
    if (p.sharedBlocks === 0) notes.push(`${nameA} and ${nameB} weren't both recording at any time in this window, so there's nothing to compare.`);
    else if (p.sharedBlocks < p.blocksInWindow) {
      const alone = [p.onlyA ? `${nameA} alone ${p.onlyA}` : "", p.onlyB ? `${nameB} alone ${p.onlyB}` : ""].filter(Boolean).join(", ");
      notes.push(`Both were recording for ${p.sharedBlocks} of the window's ${p.blocksInWindow} 10-minute blocks; only those count, for both${alone ? ` (${alone})` : ""}.`);
    }
    if (p.apartM !== null && p.apartM > APART_NOTE_M) {
      notes.push(`The receivers are about ${fmtDist(p.apartM / 1000, unit)} apart: the charts treat them as one spot, so distances and directions differ a little between them.`);
    }
  }
  const inWindow = (list: MarkerRecord[] | null) => (list ?? []).filter((m) => m.time >= span.from && m.time < span.to);
  const marks = [...inWindow(markersA.data).map((m) => ({ who: nameA, m })), ...inWindow(markersB).map((m) => ({ who: nameB, m }))].sort((x, y) => x.m.time - y.m.time);
  const err = pairQ.error ?? altA.error ?? altB.error;
  const loading = pairQ.loading;
  const names = [nameA, nameB] as const;

  return (
    <div className="compare">
      <section className="card" aria-labelledby="pair-title">
        <h2 id="pair-title">Two stations, same time</h2>
        <div className="cmp-controls cmp-who">
          <span>
            Compare <b>{nameA}</b> (the station on show) with
          </span>
          {others.length > 1 ? (
            <Select label="Other station" labelClassName="visually-hidden" value={other.id} onChange={(v) => set({ b: v })} options={others.map((s) => ({ value: s.id, label: s.name }))} />
          ) : (
            <b>{nameB}</b>
          )}
          {/* The results are about the station on show: swapping shows the other, with the same window. */}
          <button
            type="button"
            className="btn small"
            title={`Show ${nameB}, compared with ${nameA}`}
            onClick={() => {
              writeLink({ ...state, b: stationId });
              props.chooseStation(other.id);
            }}
          >
            ⇄ Swap
          </button>
        </div>
        <div className="cmp-controls">
          <Segmented label="Length" value={state.len} onChange={(v) => set({ len: v })} options={LENGTHS} />
          <label className="sel">
            <span>Ending</span>
            <input
              type="datetime-local"
              value={toLocalInput(span.to)}
              onChange={(e) => {
                const t = fromLocalInput(e.target.value);
                if (t !== null) set({ end: t });
              }}
            />
          </label>
          {state.end !== null && (
            <button type="button" className="btn small" onClick={() => set({ end: null })}>
              Now
            </button>
          )}
        </div>
        <p className="subtitle">
          {fmtSpan(span)}
          {p && p.sharedBlocks > 0 && ` · ${fmtInt(p.a.positions)} and ${fmtInt(p.b.positions)} positions`}
          {p && p.apartM !== null && p.apartM <= APART_NOTE_M && ` · receivers ${p.apartM < 50 ? "under 50 m" : `about ${Math.round(p.apartM / 10) * 10} m`} apart`}
        </p>
        {notes.map((n) => (
          <p key={n} className="hint" role="status">
            {n}
          </p>
        ))}
        {marks.length > 0 && (
          <p className="hint" role="status">
            Markers in this window, which may explain a difference: {marks.slice(0, 4).map(({ who, m }) => `${who}: ${m.label} (${fmtDayTime(m.time)})`).join("; ")}
            {marks.length > 4 ? `, and ${marks.length - 4} more` : ""}.
          </p>
        )}
        {err && (
          <p className="inline-error" role="status">
            ⚠ Couldn't load the window ({err}). Trying again…
          </p>
        )}
      </section>

      <section className="card" aria-labelledby="pair-diff">
        <h2 id="pair-diff">How they differ</h2>
        <p className="subtitle">
          How <b>{nameA}</b> compares with {nameB} · {band === -1 ? "all altitudes" : "the chosen altitude band"} · ≈ means the difference isn't steady across the window, or is very small.
        </p>
        {p && p.sharedBlocks > 0 ? (
          <PairResults unit={unit} band={band} p={p} names={names} watched={watched} statsA={serA.data?.stats ?? null} statsB={serBData?.stats ?? null} span={span} />
        ) : (
          <p className="subtitle">{p ? "Nothing to compare in this window." : "Loading…"}</p>
        )}
        <details className="table">
          <summary>How this is judged</summary>
          <p className="explain">
            Both receivers hear the same aircraft at the same time, so traffic doesn't favour either. Only the time both were recording counts. The window is split into
            up to 8 parts and the difference worked out in each: a difference that holds in every part is real even when small; one that swings back and forth is
            "normal variation". A small minimum per measure applies too. Longer windows judge smaller differences.
          </p>
          <p className="explain">
            Two antennas in "the same spot" are still apart, with different cables and surroundings. To tell the hardware from the spot, swap the two setups halfway
            through a test and compare each half. Gain, noise and signal have no better side, so they say higher or lower.
          </p>
        </details>
      </section>

      <section className="card" aria-labelledby="pair-polar">
        {viewTabs}
        <div {...panelProps}>
          <div className="card-head">
            {controls}
            <div className="title-block">
              <h2 id="pair-polar">Coverage</h2>
              <p className="subtitle">Over the time both recorded.</p>
            </div>
          </div>
          <div className="cmp-pair">
            {([["a", nameA], ["b", nameB]] as const).map(([k, name]) => {
              const sideData = p?.[k];
              return (
                <figure key={k}>
                  <figcaption>
                    <b>{name}</b>
                    {sideData && ` · ${fmtInt(sideData.positions)} positions`}
                  </figcaption>
                  <PolarChart
                    cells={sideData?.cells ?? NONE}
                    reach={sideData?.reach ?? NONE}
                    aircraft={NONE}
                    unit={unit}
                    metric={metric}
                    band={band}
                    stale={loading}
                    themeKey={themeKey}
                    scaleKm={scaleKm}
                    view={polarView}
                    sectors={k === "a" ? aSectors : bSectors}
                    selected={watched}
                    onToggleSector={toggle}
                    hidden={hiddenLines}
                    beforeReach={k === "b" ? p?.a.reach : undefined}
                    label={k === "a" ? `Coverage of ${nameA}, ${fmtSpan(span)}. The numbers are in the table above.` : `Coverage of ${nameB}, ${fmtSpan(span)}, with ${nameA}'s reach dashed. The numbers are in the table above.`}
                  />
                </figure>
              );
            })}
          </div>
          <PolarLegend metric={metric} themeKey={themeKey} showAircraft={false} view={polarView} before names={names} hidden={hiddenLines} onToggle={toggleLine} />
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

      <section className="card" aria-labelledby="pair-alt">
        <div className="card-head">
          <div className="chart-controls">
            <Segmented label="Direction" value={altDir} onChange={setAltDir} options={[{ value: "all", label: "All" }, ...DIR_LABELS.map((l, i) => ({ value: String(i), label: l }))]} />
          </div>
          <div className="title-block">
            <h2 id="pair-alt">{altExplain.title("How low it hears at each distance")}</h2>
          </div>
        </div>
        {altExplain.body}
        <div className="cmp-pair">
          <figure>
            <figcaption>
              <b>{nameA}</b>
            </figcaption>
            <AltitudeChart cells={altA.data?.cells ?? NONE} dir={altDir === "all" ? null : Number(altDir)} kept={null} unit={unit} themeKey={themeKey} stale={altA.loading} scaleKm={altScaleKm} label={nameA} />
          </figure>
          <figure>
            <figcaption>
              <b>{nameB}</b>
            </figcaption>
            <AltitudeChart
              cells={altBData?.cells ?? NONE}
              dir={altDir === "all" ? null : Number(altDir)}
              kept={altA.data ? { label: nameA, cells: altA.data.cells } : null}
              unit={unit}
              themeKey={themeKey}
              stale={altB.loading || altBData === null}
              scaleKm={altScaleKm}
              label={nameB}
            />
          </figure>
        </div>
        <AltitudeLegend themeKey={themeKey} kept={altA.data ? { label: `${nameA}'s lowest (on ${nameB})`, cells: [] } : null} lineLabel="Lowest heard" keptPrefix="" />
      </section>
    </div>
  );
}

function PairResults(props: {
  unit: Unit;
  band: Band;
  p: PairResult;
  names: readonly [string, string];
  watched: ReturnType<typeof useWatchedSectors>["watched"];
  statsA: Parameters<typeof receiver>[0] | null;
  statsB: Parameters<typeof receiver>[0] | null;
  span: Span;
}) {
  const { unit, band, p, names, watched } = props;
  const [nameA, nameB] = names;
  const secs = p.sharedBlocks * 600;
  const t = (s: PairSide, seconds: number, keep?: (slice: number, ring: number) => boolean) => totals(s.cells, s.reach, band, seconds, keep);

  const all = useMemo(() => ({ a: t(p.a, secs), b: t(p.b, secs), chunks: p.chunks.map((c) => ({ a: t(c.a, c.seconds), b: t(c.b, c.seconds) })) }), [p, band]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirs = useMemo(() => {
    const d = (s: PairSide, seconds: number) => byDirection(s.cells, s.reach, band, seconds);
    const chunks = p.chunks.map((c) => ({ a: d(c.a, c.seconds), b: d(c.b, c.seconds) }));
    return { a: d(p.a, secs), b: d(p.b, secs), chunks };
  }, [p, band, secs]);
  const sectors = useMemo(
    () =>
      watched.map((k) => {
        const { dir, band: sb } = parseSector(k);
        const keep = (slice: number, ring: number) => dirOfSlice(slice) === dir && (ring === -1 || bandOfRing(ring, unit) === sb);
        return { k, a: t(p.a, secs, keep), b: t(p.b, secs, keep), chunks: p.chunks.map((c) => ({ a: t(c.a, c.seconds, keep), b: t(c.b, c.seconds, keep) })) };
      }),
    [watched, p, band, unit], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const rec = useMemo(
    () => (props.statsA && props.statsB ? { a: receiver(props.statsA, props.span), b: receiver(props.statsB, props.span) } : null),
    [props.statsA, props.statsB, props.span],
  );
  const chunksOf = (list: { a: Totals[]; b: Totals[] }[], d: number) => list.map((c) => ({ a: c.a[d]!, b: c.b[d]! }));
  // Every verdict is about A, the station on show, against B: "A is better".
  const judgeA = <T,>(m: Measure<T>, a: T, b: T, chunks: readonly { a: T; b: T }[]) => judgePair(m, b, a, chunks.map((c) => ({ a: c.b, b: c.a })));

  return (
    <>
      <div className="table-scroll">
        <table className="cmp-table">
          <caption className="visually-hidden">
            The whole station, {nameA} and {nameB}
          </caption>
          <thead>
            <tr>
              <th scope="col">Whole station</th>
              <th scope="col">{nameA}</th>
              <th scope="col">{nameB}</th>
              <th scope="col">
                {nameA} vs {nameB}
              </th>
              <th scope="col">{nameA} is</th>
            </tr>
          </thead>
          <tbody>
            {STATION_MEASURES.map((m) => (
              <MeasureRow key={m.key} m={m} first={all.b} second={all.a} v={judgeA(m, all.a, all.b, all.chunks)} unit={unit} subjectFirst />
            ))}
            {rec && RECEIVER_MEASURES.map((m) => <MeasureRow key={m.key} m={m} first={rec.b} second={rec.a} v={judgeA(m, rec.a, rec.b, [])} unit={unit} subjectFirst />)}
          </tbody>
        </table>
      </div>

      <p className="explain small">
        By direction: {nameA}, with {nameB} under it, and how {nameA} compares.
      </p>
      <div className="table-scroll">
        <table className="sector-table cmp-areas">
          <caption className="visually-hidden">
            By direction and watched sector, {nameA} against {nameB}
          </caption>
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
              <AreaRow key={name} name={name} first={dirs.b[d]!} second={dirs.a[d]!} judge={(m) => judgeA(m, dirs.a[d]!, dirs.b[d]!, chunksOf(dirs.chunks, d))} was={`${nameB}:`} unit={unit} />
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
                judge={(m) => judgeA(m, s.a, s.b, s.chunks)}
                was={`${nameB}:`}
                unit={unit}
              />
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
