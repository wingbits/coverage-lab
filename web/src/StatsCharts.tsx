// Line charts under the timeline, on the same time axis: traffic, messages per
// aircraft, distance, gain, signal and noise, strong signal share. One measure
// per chart (never two y-axes), the selected window shaded, markers as faint
// lines, and a crosshair tooltip. Charts whose values mean little with only a
// few aircraft in view draw those stretches faint.

import { useMemo, useState } from "react";
import { useWidth } from "./useWidth.ts";
import type { DistancePoint, MarkerRow, StatsPoint } from "./api.ts";
import { fmtDayTime, fmtSpan, type Span } from "./time.ts";
import { fmtNum, fromKm, UNIT_LABEL, withMinus, type Unit } from "./units.ts";

const H = 96;
const PAD_T = 8;
const PAD_B = 6;
const LEFT = 44;
/** Fewer aircraft with a position than this, and a chart marked `thin` draws faint. */
const FEW_AIRCRAFT = 10;

interface Line<P> {
  name: string;
  values: (p: P) => number | null;
  dash?: string;
  width: number;
}

interface ChartDef<P> {
  title: string;
  unit: string;
  digits: number;
  lines: Line<P>[];
  /** A shaded range behind the lines, such as the middle half of distances. */
  band?: { name: string; lo: (p: P) => number | null; hi: (p: P) => number | null };
  /** Step lines for settings that change in jumps, like gain. */
  step?: boolean;
  /** The axis starts at 0. */
  zero?: boolean;
  /** Faint where few aircraft were in view. */
  thin?: boolean;
  /** Hover text for the title: what the chart means. */
  about?: string;
}

const strongShare = (p: StatsPoint) =>
  p.strongSignals !== null && p.messagesValid ? (100 * p.strongSignals) / p.messagesValid : null;

const perAircraft = (p: StatsPoint) =>
  p.messagesValid !== null && p.messageMinutes > 0 && p.aircraft ? p.messagesValid / (p.messageMinutes * 60) / p.aircraft : null;

const AIRCRAFT: ChartDef<StatsPoint> = {
  title: "Aircraft",
  unit: "with a position",
  digits: 0,
  zero: true,
  about: "Aircraft with a position at once. Coverage rises and falls with traffic; the dashed line is the usual count at that time of day over the 7 days before.",
  lines: [
    { name: "Aircraft", values: (p) => p.aircraft, width: 2 },
    { name: "Typical", values: (p) => p.typicalAircraft, width: 1.5, dash: "5 4" },
  ],
};

const PER_AIRCRAFT: ChartDef<StatsPoint> = {
  title: "Messages per aircraft",
  unit: "a second",
  digits: 1,
  zero: true,
  thin: true,
  about: "Messages a second for each aircraft with a position. It changes little with traffic, so it's a good measure of the setup itself: a better antenna or gain raises it.",
  lines: [{ name: "Messages per aircraft", values: perAircraft, width: 2 }],
};

const RECEIVER: ChartDef<StatsPoint>[] = [
  { title: "Gain", unit: "dB", digits: 1, step: true, lines: [{ name: "Gain", values: (p) => p.gainDb, width: 2 }] },
  {
    title: "Signal and noise",
    unit: "dBFS",
    digits: 1,
    lines: [
      { name: "Peak", values: (p) => p.peakDbfs, width: 1.5, dash: "1 3" },
      { name: "Signal", values: (p) => p.signalDbfs, width: 2 },
      { name: "Noise", values: (p) => p.noiseDbfs, width: 1.5, dash: "5 4" },
    ],
  },
  { title: "Strong signals", unit: "%", digits: 1, lines: [{ name: "Strong signals", values: strongShare, width: 2 }] },
];

const TABLE_CHARTS = [AIRCRAFT, PER_AIRCRAFT, ...RECEIVER];

function distanceChart(unit: Unit): ChartDef<DistancePoint> {
  return {
    title: "Distance",
    unit: UNIT_LABEL[unit],
    digits: 0,
    zero: true,
    thin: true,
    about: "How far the positions were: the line is the median, the shading the middle half (from the 25th to the 75th percentile).",
    lines: [{ name: "Median", values: (p) => fromKm(p.p50, unit), width: 2 }],
    band: { name: "Middle half", lo: (p) => fromKm(p.p25, unit), hi: (p) => fromKm(p.p75, unit) },
  };
}

function niceTicks(min: number, max: number): number[] {
  if (min === max) return [min];
  const raw = (max - min) / 3;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) out.push(+v.toFixed(6));
  return out;
}

interface Common {
  view: Span;
  window: Span;
  markers: MarkerRow[];
  width: number;
  hoverT: number | null;
  setHoverT: (t: number | null) => void;
  /** Whether few aircraft were in view at time t. */
  few: (t: number) => boolean;
}

export function StatsCharts(props: {
  view: Span;
  window: Span;
  stats: StatsPoint[];
  distance: DistancePoint[] | null;
  unit: Unit;
  markers: MarkerRow[];
  bucketSeconds: number;
}) {
  const { view, window: win, stats, distance, unit, markers, bucketSeconds } = props;
  const [wrapRef, width] = useWidth<HTMLDivElement>(800);
  const [hoverT, setHoverT] = useState<number | null>(null);

  const few = useMemo(() => {
    const times = stats.map((p) => p.time + bucketSeconds / 2);
    return (t: number) => {
      if (times.length === 0) return false;
      // The nearest stats point, by binary search.
      let lo = 0;
      let hi = times.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid]! < t) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0 && Math.abs(times[lo - 1]! - t) < Math.abs(times[lo]! - t)) lo--;
      const a = stats[lo]!.aircraft;
      return a !== null && a < FEW_AIRCRAFT;
    };
  }, [stats, bucketSeconds]);

  const statsAt = useMemo(() => (p: StatsPoint) => p.time + bucketSeconds / 2, [bucketSeconds]);
  const distAt = useMemo(() => (p: DistancePoint) => p.time + p.seconds / 2, []);
  const distDef = useMemo(() => distanceChart(unit), [unit]);
  const common: Common = { view, window: win, markers, width, hoverT, setHoverT, few };
  return (
    <div className="stats-charts" ref={wrapRef}>
      <Chart def={AIRCRAFT} points={stats} at={statsAt} gapSeconds={bucketSeconds} {...common} />
      <Chart def={PER_AIRCRAFT} points={stats} at={statsAt} gapSeconds={bucketSeconds} {...common} />
      <Chart
        def={distDef}
        points={distance ?? []}
        at={distAt}
        gapSeconds={distance?.[0]?.seconds ?? 600}
        empty={distance === null ? "Loading…" : "No positions in this range"}
        {...common}
      />
      {RECEIVER.map((def) => (
        <Chart key={def.title} def={def} points={stats} at={statsAt} gapSeconds={bucketSeconds} {...common} />
      ))}
      <StatsTable stats={stats} window={win} />
    </div>
  );
}

function Chart<P extends object>(props: Common & { def: ChartDef<P>; points: P[]; at: (p: P) => number; gapSeconds: number; empty?: string }) {
  const { def, points, at, gapSeconds, view, window: win, markers, width, hoverT, setHoverT, few } = props;
  const plotW = Math.max(10, width - LEFT);
  const x = (t: number) => LEFT + ((t - view.from) / (view.to - view.from)) * plotW;

  const visible = useMemo(
    () => points.filter((p) => at(p) >= view.from - gapSeconds && at(p) <= view.to + gapSeconds),
    [points, at, view, gapSeconds],
  );

  const hoverPoint = useMemo(() => {
    if (hoverT === null || visible.length === 0) return null;
    let best = visible[0]!;
    for (const p of visible) if (Math.abs(at(p) - hoverT) < Math.abs(at(best) - hoverT)) best = p;
    return Math.abs(at(best) - hoverT) <= Math.max(gapSeconds, 120) ? best : null;
  }, [hoverT, visible, at, gapSeconds]);

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    if (px < LEFT) return setHoverT(null);
    setHoverT(view.from + ((px - LEFT) / plotW) * (view.to - view.from));
  };

  const vals: number[] = [];
  for (const p of visible) {
    for (const l of def.lines) {
      const v = l.values(p);
      if (v !== null) vals.push(v);
    }
    const hi = def.band?.hi(p);
    if (hi != null) vals.push(hi);
  }
  const has = vals.length > 0;
  let min = has ? Math.min(...vals) : 0;
  let max = has ? Math.max(...vals) : 1;
  if (def.zero) min = Math.min(0, min);
  if (max - min < 1) {
    if (!def.zero) min -= 0.5;
    max += 0.5;
  }
  const pad = (max - min) * 0.1;
  if (!def.zero) min -= pad;
  max += pad;
  const y = (v: number) => PAD_T + (1 - (v - min) / (max - min)) * (H - PAD_T - PAD_B);
  const yt = niceTicks(min, max);

  /** The path through the points; with `strong`, only the stretches where enough aircraft were in view. */
  const path = (values: (p: P) => number | null, strong: boolean) => {
    let d = "";
    let prevT: number | null = null;
    for (const p of visible) {
      const v = values(p);
      const t = at(p);
      if (v === null || (strong && few(t))) {
        prevT = null;
        continue;
      }
      const px = x(t);
      const py = y(v);
      // Break the line where there's no data for more than two buckets.
      if (prevT === null || t - prevT > gapSeconds * 2.5) d += `M${px},${py}`;
      else if (def.step) d += `H${px}V${py}`;
      else d += `L${px},${py}`;
      prevT = t;
    }
    return d;
  };

  /** The band as closed shapes, one for each unbroken run. */
  const bandPath = () => {
    if (!def.band) return "";
    const { lo, hi } = def.band;
    let d = "";
    let run: { t: number; lo: number; hi: number }[] = [];
    const close = () => {
      if (run.length > 1) {
        d += `M${run.map((r) => `${x(r.t)},${y(r.hi)}`).join("L")}`;
        d += `L${[...run].reverse().map((r) => `${x(r.t)},${y(r.lo)}`).join("L")}Z`;
      }
      run = [];
    };
    for (const p of visible) {
      const a = lo(p);
      const b = hi(p);
      const t = at(p);
      if (a === null || b === null) {
        close();
        continue;
      }
      if (run.length && t - run[run.length - 1]!.t > gapSeconds * 2.5) close();
      run.push({ t, lo: a, hi: b });
    }
    close();
    return d;
  };

  const showKeys = def.lines.length > 1 || !!def.band;
  return (
    <figure className="stat-chart">
      <figcaption>
        <span className="title" title={def.about}>
          {def.title}
        </span>
        <span className="unit">{def.unit}</span>
        {showKeys && (
          <span className="keys">
            {def.lines.map((l) => (
              <span key={l.name} className="key-item">
                <svg width="20" height="6" aria-hidden="true">
                  <line x1="1" y1="3" x2="19" y2="3" stroke="var(--line)" strokeWidth={l.width} strokeDasharray={l.dash} />
                </svg>
                {l.name}
              </span>
            ))}
            {def.band && (
              <span className="key-item">
                <svg width="20" height="10" aria-hidden="true">
                  <rect x="1" y="1" width="18" height="8" className="band" />
                </svg>
                {def.band.name}
              </span>
            )}
          </span>
        )}
        {hoverPoint && (
          <span className="readout">
            {def.lines.map((l) => (
              <span key={l.name}>
                <b>{fmtNum(l.values(hoverPoint), def.digits)}</b> {showKeys ? l.name.toLowerCase() : ""}
              </span>
            ))}
            {def.band && (
              <span>
                <b>
                  {fmtNum(def.band.lo(hoverPoint), def.digits)}–{fmtNum(def.band.hi(hoverPoint), def.digits)}
                </b>{" "}
                {def.band.name.toLowerCase()}
              </span>
            )}
            {def.thin && few(at(hoverPoint)) && <span className="when">few aircraft</span>}
            <span className="when">{fmtDayTime(at(hoverPoint))}</span>
          </span>
        )}
      </figcaption>
      <svg width={width} height={H} onPointerMove={onMove} onPointerLeave={() => setHoverT(null)} role="img" aria-label={`${def.title} over the timeline`}>
        <rect x={x(win.from)} y={0} width={Math.max(1, x(win.to) - x(win.from))} height={H} className="win-shade" />
        {yt.map((v) => (
          <g key={v}>
            <line x1={LEFT} x2={width} y1={y(v)} y2={y(v)} className="grid" />
            <text x={LEFT - 6} y={y(v)} textAnchor="end" dominantBaseline="middle" className="tick">
              {withMinus(String(v))}
            </text>
          </g>
        ))}
        {markers
          .filter((m) => m.time >= view.from && m.time <= view.to)
          .map((m) => (
            <line key={m.id} x1={x(m.time)} x2={x(m.time)} y1={0} y2={H} className={m.source === "manual" ? "mk manual" : "mk"} />
          ))}
        {has && def.band && <path d={bandPath()} className="band" />}
        {has &&
          def.lines.map((l) => (
            <g key={l.name}>
              <path
                d={path(l.values, false)}
                className={def.thin ? "faint" : undefined}
                fill="none"
                stroke="var(--line)"
                strokeWidth={l.width}
                strokeDasharray={l.dash}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              {def.thin && (
                <path
                  d={path(l.values, true)}
                  fill="none"
                  stroke="var(--line)"
                  strokeWidth={l.width}
                  strokeDasharray={l.dash}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              )}
            </g>
          ))}
        {!has && (
          <text x={LEFT + plotW / 2} y={H / 2} textAnchor="middle" className="tick">
            {props.empty ?? "No receiver stats in this range"}
          </text>
        )}
        {hoverPoint && <line x1={x(at(hoverPoint))} x2={x(at(hoverPoint))} y1={0} y2={H} className="crosshair" />}
      </svg>
    </figure>
  );
}

/** Most rows the table shows: a day of 10-minute buckets. */
const TABLE_ROWS = 144;

/** The receiver stats in the selected window, as a table. Only built while open. */
function StatsTable({ stats, window: win }: { stats: StatsPoint[]; window: Span }) {
  const [open, setOpen] = useState(false);
  const rows = useMemo(() => (open ? stats.filter((p) => p.time >= win.from && p.time < win.to) : []), [open, stats, win]);
  const cols = TABLE_CHARTS.flatMap((c) => c.lines.map((l) => ({ ...l, unit: c.unit, digits: c.digits })));
  return (
    <details className="table" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Receiver stats in the selected window (table)</summary>
      {open &&
        (rows.length === 0 ? (
          <p className="help">No receiver stats in {fmtSpan(win)}.</p>
        ) : (
          <>
            {rows.length > TABLE_ROWS && <p className="help">The first {TABLE_ROWS} of {rows.length} rows: select a shorter window to see the rest.</p>}
            <table>
              <thead>
                <tr>
                  <th scope="col">Time</th>
                  {cols.map((c) => (
                    <th key={c.name} scope="col">
                      {c.name} ({c.unit})
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, TABLE_ROWS).map((p) => (
                  <tr key={p.time}>
                    <th scope="row">{fmtDayTime(p.time)}</th>
                    {cols.map((c) => (
                      <td key={c.name}>{fmtNum(c.values(p), c.digits)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ))}
    </details>
  );
}
