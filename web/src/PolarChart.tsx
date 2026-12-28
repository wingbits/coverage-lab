// The polar coverage chart, drawn on canvas: north up, 5° slices, 10 km
// cells colored by a binned blue ramp, the 99.5% reach as a solid orange
// line, the farthest position as a dashed gray line, and aircraft heard
// right now as dots.

import { RING_KM, SLICES, SLICE_DEG, positionsByRing, reachExtent } from "../../src/collector/grid.ts";
import { StrayNote } from "./StrayNote.tsx";
import { prepareCanvas } from "./canvas.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tooltipStyle } from "./tooltip.ts";
import { useWidth } from "./useWidth.ts";
import type { CellRow, LiveAircraft, ReachRow } from "./api.ts";
import { BINS, MIN_AIRCRAFT_SECONDS, binOf, seqColors, useRamp, type Metric } from "./scales.ts";
import { UNIT_LABEL, fmtAlt, fmtDist, fmtInt, fromKm, type Unit } from "./units.ts";
import {
  bandEdges,
  bandOfKm,
  ringStepOf,
  bandOfRing,
  dirOfSlice,
  firstSliceOf,
  parseSector,
  sectorKey,
  sectorValue,
  type SectorKey,
  type SectorSummary,
} from "./sectors.ts";
import { MAX_WATCHED, SectorTooltipRows, sectorName } from "./SectorTable.tsx";

/** -1 all altitudes, 0..2 an altitude band. */
export type Band = -1 | 0 | 1 | 2;

/** The lines and marks drawn over the cells, each of which the legend can hide. */
export type PolarLine = "reach" | "farthest" | "before" | "aircraft";
export type HiddenLines = Partial<Record<PolarLine, boolean>>;
const LINES: readonly PolarLine[] = ["reach", "farthest", "before", "aircraft"];
const HIDDEN_KEY = "coverage-lab.polarHidden";

/** Which lines are hidden, shared by every polar chart and kept in this browser. */
export function useHiddenLines(): [HiddenLines, (line: PolarLine) => void] {
  const [hidden, setHidden] = useState<HiddenLines>(() => {
    const saved = (localStorage.getItem(HIDDEN_KEY) ?? "").split(",");
    return Object.fromEntries(LINES.filter((l) => saved.includes(l)).map((l) => [l, true]));
  });
  const toggle = useCallback((line: PolarLine) => {
    setHidden((h) => {
      const next = { ...h, [line]: !h[line] };
      localStorage.setItem(HIDDEN_KEY, LINES.filter((l) => next[l]).join(","));
      return next;
    });
  }, []);
  return [hidden, toggle];
}

/** Cells: every 5° by 10 km cell. Sectors: eight directions by 50 km bands, added up. */
export type PolarView = "cells" | "sectors";

export interface PolarChartProps {
  cells: CellRow[];
  reach: ReachRow[];
  aircraft: LiveAircraft[];
  unit: Unit;
  metric: Metric;
  band: Band;
  stale?: boolean;
  /**
   * Keep the outer ring at least this far out (km), so the scale stays put
   * while scrubbing or as aircraft come and go. Data farther out still widens it.
   */
  scaleKm?: number | null;
  /** Changes when the theme changes, so colors are re-read. */
  themeKey: string;
  view?: PolarView;
  /** The window added up by sector; needed for the sector view and the selection. */
  sectors?: SectorSummary;
  /** Sectors being watched, in the order they were picked (numbered from 1). */
  selected?: SectorKey[];
  /** Click a sector (or a cell, for its sector) to watch it or stop. */
  onToggleSector?: (k: SectorKey) => void;
  /** Another window's reach (Compare's Before), drawn dashed in place of the farthest line. */
  beforeReach?: ReachRow[];
  /** Lines the legend has hidden. */
  hidden?: HiddenLines;
  /** Names the chart for screen readers. */
  label?: string;
}

interface Geometry {
  size: number;
  cx: number;
  cy: number;
  radius: number;
  /** Pixels per km. */
  scale: number;
  ringStep: number;
  ringCount: number;
}

type Hover =
  | { kind: "cell"; x: number; y: number; slice: number; ring: number }
  | { kind: "aircraft"; x: number; y: number; ac: LiveAircraft }
  | { kind: "sector"; x: number; y: number; key: SectorKey };

const NO_HIDDEN: HiddenLines = {};
const NO_AIRCRAFT: LiveAircraft[] = [];

const toRad = (bearing: number) => ((bearing - 90) * Math.PI) / 180;

function cellValue(c: CellRow, metric: Metric, band: Band): number | null {
  if (metric === "signal") return c.rssiCount > 0 ? c.rssiSum / c.rssiCount : null;
  if (metric === "rate") return c.aircraftSeconds >= MIN_AIRCRAFT_SECONDS ? Math.min(1, c.positions / c.aircraftSeconds) : null;
  if (metric === "messages") return c.aircraftSeconds >= MIN_AIRCRAFT_SECONDS ? c.messages / c.aircraftSeconds : null;
  if (metric === "lowest") return c.minAltFt === null ? null : -c.minAltFt;
  const n = band === -1 ? c.positions : c.bandPositions[band];
  return n > 0 ? n : null;
}

export function PolarChart(props: PolarChartProps) {
  const { cells, reach, unit, metric, band, stale, themeKey, scaleKm, sectors, onToggleSector, beforeReach } = props;
  const hidden = props.hidden ?? NO_HIDDEN;
  // Hidden aircraft aren't drawn or hovered.
  const aircraft = hidden.aircraft ? NO_AIRCRAFT : props.aircraft;
  const view = props.view ?? "cells";
  const selected = useMemo(() => props.selected ?? [], [props.selected]);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [wrapRef, width] = useWidth<HTMLDivElement>(600);
  const [hover, setHover] = useState<Hover | null>(null);
  // The chart is redrawn when the pointer moves onto another cell, sector or
  // aircraft, not on every move (the tooltip follows the pointer by itself).
  const hoverRef = useRef(hover);
  hoverRef.current = hover;
  const hoverId = !hover ? "" : hover.kind === "cell" ? `c${hover.slice}:${hover.ring}` : hover.kind === "sector" ? `s${hover.key}` : `a${hover.ac.hex}`;


  const bandReach = useMemo(() => {
    const m = new Map<number, ReachRow>();
    for (const r of reach) if (r.band === band) m.set(r.slice, r);
    return m;
  }, [reach, band]);

  const beforeBandReach = useMemo(() => {
    if (!beforeReach) return null;
    const m = new Map<number, ReachRow>();
    for (const r of beforeReach) if (r.band === band) m.set(r.slice, r);
    return m;
  }, [beforeReach, band]);

  const cellMap = useMemo(() => {
    const m = new Map<number, CellRow>();
    for (const c of cells) m.set(c.slice * 1000 + c.ring, c);
    return m;
  }, [cells]);

  // How far the cells reach, leaving out stray positions far beyond the rest (they'd shrink everything else).
  const countOf = useCallback((c: CellRow) => (band === -1 ? c.positions : c.bandPositions[band]), [band]);
  const extentKm = useMemo(() => reachExtent(positionsByRing(cells, countOf)).km, [cells, countOf]);
  const geom: Geometry = useMemo(() => {
    let maxKm = Math.max(extentKm, scaleKm ?? 0);
    if (maxKm === 0) maxKm = 100;
    // Rings at a fixed round step per unit: they're the sector bands, so they mustn't change with the scale.
    const step = ringStepOf(unit);
    const count = Math.max(1, Math.ceil(fromKm(maxKm, unit) / step - 1e-9));
    const size = width;
    const margin = 32;
    const radius = size / 2 - margin;
    const outerKm = (step * count) / fromKm(1, unit);
    return { size, cx: size / 2, cy: size / 2, radius, scale: radius / outerKm, ringStep: step, ringCount: count };
  }, [extentKm, unit, width, scaleKm]);
  const outerKm = geom.radius / geom.scale;
  const stray = useMemo(() => {
    let n = 0;
    for (const c of cells) if (c.ring * RING_KM >= outerKm - 1e-6) n += countOf(c);
    return n;
  }, [cells, countOf, outerKm]);

  // Draw.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { size, cx, cy, radius, scale } = geom;
    canvas.style.height = `${size}px`;
    const ctx = prepareCanvas(canvas, size, size);
    if (!ctx) return;
    // What the pointer is over, outlined; read here so moving within it doesn't redraw.
    const hover = hoverRef.current;

    const cs = getComputedStyle(canvas);
    const v = (name: string) => cs.getPropertyValue(name).trim();
    const surface = v("--surface");
    const ink = v("--ink");
    const ink2 = v("--ink-2");
    const grid = v("--grid");
    const axis = v("--axis");
    const reachColor = v("--reach");
    const ramp = seqColors(canvas);

    ctx.clearRect(0, 0, size, size);

    // Range rings, in both views: round numbers at a fixed step, and the sector band edges,
    // so each space between two rings is one sector. The outer one is the chart's edge.
    const rings: { r: number; value: number; outer: boolean }[] = [];
    for (let i = 1; i <= geom.ringCount; i++) rings.push({ r: (radius * i) / geom.ringCount, value: geom.ringStep * i, outer: i === geom.ringCount });


    // Cells, clipped to the chart circle.
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.clip();
    const ringPath = (r0: number, r1: number, a0: number, a1: number) => {
      ctx.beginPath();
      ctx.arc(cx, cy, r1, a0, a1);
      ctx.arc(cx, cy, r0, a1, a0, true);
      ctx.closePath();
    };
    /** Inner and outer radius and start and end angle of a sector, in pixels and radians. */
    const sectorGeom = (k: SectorKey) => {
      const { dir, band: b } = parseSector(k);
      const [inner, outer] = bandEdges(b, unit);
      const a0 = toRad(firstSliceOf(dir) * SLICE_DEG);
      // The outer band has no edge: draw it out to the farthest ring heard there, not to the chart's edge.
      const outerKm = outer ?? sectors?.sectors.get(k)?.outerKm ?? inner + 50;
      return { r0: Math.min(inner * scale, radius), r1: Math.min(outerKm * scale, radius), a0, a1: a0 + Math.PI / 4 };
    };
    if (view === "sectors" && sectors) {
      for (const [k, st] of sectors.sectors) {
        const value = sectorValue(st, metric);
        if (value === null) continue;
        const g = sectorGeom(k);
        if (g.r0 >= radius) continue;
        ringPath(g.r0, g.r1, g.a0, g.a1);
        ctx.fillStyle = ramp[binOf(metric, value)]!;
        ctx.fill();
      }
    }
    for (const c of view === "sectors" ? [] : cells) {
      const value = cellValue(c, metric, band);
      if (value === null) continue;
      const r0 = c.ring * RING_KM * scale;
      if (r0 >= radius) continue;
      ringPath(r0, (c.ring + 1) * RING_KM * scale, toRad(c.slice * SLICE_DEG), toRad((c.slice + 1) * SLICE_DEG));
      ctx.fillStyle = ramp[binOf(metric, value)]!;
      ctx.fill();
    }
    ctx.restore();

    // Range rings and spokes: hairlines, under the data lines.
    // Range rings (worked out above). Labels are drawn later, on top.
    ctx.lineWidth = 1;
    for (const ring of rings) {
      ctx.beginPath();
      ctx.arc(cx, cy, ring.r, 0, Math.PI * 2);
      ctx.strokeStyle = ring.outer ? axis : view === "sectors" ? axis : grid;
      ctx.stroke();
    }
    // Spokes: the edges of the eight sector directions, so each compass point sits in the
    // middle of its wedge (N covers 335° to 20°: whole 5° slices can't split at 337.5°).
    ctx.strokeStyle = view === "sectors" ? axis : grid;
    for (let d = 0; d < 8; d++) {
      const a = toRad(firstSliceOf(d) * SLICE_DEG);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + radius * Math.cos(a), cy + radius * Math.sin(a));
      ctx.stroke();
    }

    // Reach lines: stepped, one arc per slice, broken where a slice has no data.
    const drawReach = (pick: (r: ReachRow) => number, rows: Map<number, ReachRow> = bandReach) => {
      ctx.beginPath();
      let prev = false;
      let first: { r: number } | null = null;
      for (let s = 0; s < SLICES; s++) {
        const row = rows.get(s);
        if (!row) {
          prev = false;
          continue;
        }
        const r = Math.min(pick(row) * scale, radius);
        const a0 = toRad(s * SLICE_DEG);
        const a1 = toRad((s + 1) * SLICE_DEG);
        const x0 = cx + r * Math.cos(a0);
        const y0 = cy + r * Math.sin(a0);
        if (prev) ctx.lineTo(x0, y0);
        else ctx.moveTo(x0, y0);
        ctx.arc(cx, cy, r, a0, a1);
        if (s === 0) first = { r };
        prev = true;
      }
      if (prev && first && rows.has(SLICES - 1)) {
        ctx.lineTo(cx + first.r * Math.cos(toRad(0)), cy + first.r * Math.sin(toRad(0)));
      }
      ctx.stroke();
    };
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    if (beforeBandReach) {
      if (!hidden.before) {
        // Before's 99.5% reach: dashed, on a halo so it reads over the cells.
        ctx.setLineDash([7, 5]);
        ctx.lineWidth = 5;
        ctx.strokeStyle = surface;
        drawReach((r) => r.p995Km, beforeBandReach);
        ctx.lineWidth = 2;
        ctx.strokeStyle = ink;
        drawReach((r) => r.p995Km, beforeBandReach);
      }
    } else if (!hidden.farthest) {
      // Farthest: dashed, on a surface halo so it reads over any cell.
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 4.25;
      ctx.strokeStyle = surface;
      drawReach((r) => r.maxKm);
      ctx.lineWidth = 1.25;
      ctx.strokeStyle = ink2;
      drawReach((r) => r.maxKm);
    }
    // 99.5% reach: orange is close in lightness to some cell colors, so it's drawn on a surface halo.
    ctx.setLineDash([]);
    if (!hidden.reach) {
      ctx.lineWidth = 5.5;
      ctx.strokeStyle = surface;
      drawReach((r) => r.p995Km);
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = reachColor;
      drawReach((r) => r.p995Km);
    }

    // Watched sectors: a thick outline on a surface halo, and their number.
    for (const k of selected) {
      const g = sectorGeom(k);
      if (g.r0 >= radius) continue;
      ringPath(g.r0, g.r1, g.a0, g.a1);
      ctx.lineJoin = "round";
      ctx.lineWidth = 6;
      ctx.strokeStyle = surface;
      ctx.stroke();
      ctx.lineWidth = 3;
      ctx.strokeStyle = ink;
      ctx.stroke();
    }
    if (hover?.kind === "sector") {
      const g = sectorGeom(hover.key);
      ringPath(g.r0, g.r1, g.a0, g.a1);
      ctx.lineWidth = 2;
      ctx.strokeStyle = ink;
      ctx.stroke();
    }

    // Hovered cell: outline it so the reader sees what the tooltip describes.
    if (hover?.kind === "cell") {
      const r0 = hover.ring * RING_KM * scale;
      ringPath(r0, Math.min((hover.ring + 1) * RING_KM * scale, radius), toRad(hover.slice * SLICE_DEG), toRad((hover.slice + 1) * SLICE_DEG));
      ctx.lineWidth = 2;
      ctx.strokeStyle = ink;
      ctx.stroke();
    }

    // Aircraft heard now: 8px dots with a 2px surface ring.
    for (const a of aircraft) {
      const r = a.distKm * scale;
      if (r > radius) continue;
      const x = cx + r * Math.cos(toRad(a.bearing));
      const y = cy + r * Math.sin(toRad(a.bearing));
      const hovered = hover?.kind === "aircraft" && hover.ac.hex === a.hex;
      ctx.beginPath();
      ctx.arc(x, y, hovered ? 6 : 4, 0, Math.PI * 2);
      ctx.fillStyle = ink;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = surface;
      ctx.stroke();
    }

    // Labels on a surface halo so they read over cells. Distance labels sit
    // along the north line, in the main text color, each with its unit.
    ctx.lineJoin = "round";
    const fontPx = Math.round(Math.max(12, Math.min(15, size * 0.019)));
    const label = (text: string, x: number, y: number, color: string, align: CanvasTextAlign, baseline: CanvasTextBaseline) => {
      ctx.textAlign = align;
      ctx.textBaseline = baseline;
      ctx.lineWidth = 4;
      ctx.strokeStyle = surface;
      ctx.strokeText(text, x, y);
      ctx.fillStyle = color;
      ctx.fillText(text, x, y);
    };
    ctx.font = `600 ${fontPx}px system-ui, -apple-system, 'Segoe UI', sans-serif`;
    let lastLabelR = 0;
    for (const ring of rings) {
      // Skip a label that would crowd the one inside it.
      if (ring.r - lastLabelR < fontPx * 1.6) continue;
      lastLabelR = ring.r;
      const text = `${ring.value.toLocaleString()} ${UNIT_LABEL[unit]}`;
      // Just inside the ring, so the outer label stays clear of the "N".
      label(text, cx + 5, cy - ring.r + 4, ink, "left", "top");
    }
    const compass: [string, number, boolean][] = [
      ["N", 0, true],
      ["NE", 45, false],
      ["E", 90, true],
      ["SE", 135, false],
      ["S", 180, true],
      ["SW", 225, false],
      ["W", 270, true],
      ["NW", 315, false],
    ];
    for (const [text, deg, main] of compass) {
      ctx.font = `${main ? 700 : 500} ${main ? fontPx + 1 : fontPx - 1}px system-ui, -apple-system, 'Segoe UI', sans-serif`;
      const r = radius + (main ? 15 : 16);
      label(text, cx + r * Math.cos(toRad(deg)), cy + r * Math.sin(toRad(deg)), main ? ink : ink2, "center", "middle");
    }

    // Watched sectors' numbers, in an inverted badge in the middle of each.
    ctx.font = `700 ${fontPx - 1}px system-ui, -apple-system, 'Segoe UI', sans-serif`;
    selected.forEach((k, i) => {
      const g = sectorGeom(k);
      if (g.r0 >= radius) return;
      const rm = (g.r0 + g.r1) / 2;
      const am = (g.a0 + g.a1) / 2;
      const x = cx + rm * Math.cos(am);
      const y = cy + rm * Math.sin(am);
      ctx.beginPath();
      ctx.arc(x, y, fontPx * 0.8, 0, Math.PI * 2);
      ctx.fillStyle = ink;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = surface;
      ctx.stroke();
      ctx.fillStyle = surface;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(i + 1), x, y + 0.5);
    });
  }, [cells, aircraft, bandReach, beforeBandReach, geom, metric, band, hoverId, themeKey, unit, view, sectors, selected, hidden.reach, hidden.farthest, hidden.before]);

  // Hover: nearest aircraft within 12px wins, otherwise the cell under the pointer.
  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const { cx, cy, radius, scale } = geom;

    let best: LiveAircraft | null = null;
    let bestD = 12;
    for (const a of aircraft) {
      const r = a.distKm * scale;
      const ax = cx + r * Math.cos(toRad(a.bearing));
      const ay = cy + r * Math.sin(toRad(a.bearing));
      const d = Math.hypot(ax - x, ay - y);
      if (d < bestD) {
        bestD = d;
        best = a;
      }
    }
    if (best) {
      setHover({ kind: "aircraft", x, y, ac: best });
      return;
    }

    const dx = x - cx;
    const dy = y - cy;
    const r = Math.hypot(dx, dy);
    if (r > radius) {
      setHover(null);
      return;
    }
    const { slice, ring } = cellAt(x, y)!;
    if (view === "sectors") {
      const key = sectorKey(dirOfSlice(slice), bandOfKm(r / scale, unit));
      setHover((h) => (h?.kind === "sector" && h.key === key ? { ...h, x, y } : { kind: "sector", x, y, key }));
      return;
    }
    setHover((h) => (h?.kind === "cell" && h.slice === slice && h.ring === ring ? { ...h, x, y } : { kind: "cell", x, y, slice, ring }));
  };

  /** The slice and ring under a point, or null outside the chart. */
  const cellAt = (x: number, y: number) => {
    const { cx, cy, radius, scale } = geom;
    const dx = x - cx;
    const dy = y - cy;
    const r = Math.hypot(dx, dy);
    if (r > radius) return null;
    const bearing = ((Math.atan2(dy, dx) * 180) / Math.PI + 90 + 360) % 360;
    return { slice: Math.floor(bearing / SLICE_DEG) % SLICES, ring: Math.floor(r / scale / RING_KM), km: r / scale };
  };

  // The sector under the pointer, and whether a click on it would do nothing (all eight in use, and it isn't one).
  const hoverKey = hover?.kind === "sector" ? hover.key : hover?.kind === "cell" ? sectorAtCell(hover, unit) : null;
  const blocked = hoverKey !== null && selected.length >= MAX_WATCHED && !selected.includes(hoverKey);

  const onClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!onToggleSector) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const at = cellAt(e.clientX - rect.left, e.clientY - rect.top);
    if (at) onToggleSector(sectorKey(dirOfSlice(at.slice), bandOfKm(at.km, unit)));
  };

  return (
    <div className={`chart-wrap${stale ? " stale" : ""}`} ref={wrapRef}>
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={props.label ?? "Polar coverage chart. The same data is in the table below."}
        onPointerMove={onPointerMove}
        onPointerLeave={() => setHover(null)}
        onClick={onClick}
        style={onToggleSector && !blocked ? { cursor: "pointer" } : undefined}
      />
      <StrayNote stray={stray} km={outerKm} unit={unit} />
      {hover && (
        <Tooltip
          hover={hover}
          cellMap={cellMap}
          bandReach={bandReach}
          unit={unit}
          band={band}
          width={geom.size}
          sectors={sectors}
          watched={hoverKey === null ? -1 : selected.indexOf(hoverKey)}
          canSelect={!!onToggleSector}
          full={selected.length >= MAX_WATCHED}
        />
      )}
    </div>
  );
}

const BAND_NAME = ["below 10,000 ft", "10,000 to 30,000 ft", "above 30,000 ft"];

function Tooltip(props: {
  hover: Hover;
  cellMap: Map<number, CellRow>;
  bandReach: Map<number, ReachRow>;
  unit: Unit;
  band: Band;
  width: number;
  sectors?: SectorSummary;
  /** Index of the hovered sector among the watched ones, or -1. */
  watched: number;
  canSelect: boolean;
  /** All eight watch slots are in use. */
  full: boolean;
}) {
  const { hover, cellMap, bandReach, unit, band, width, sectors, watched, canSelect, full } = props;
  const clickHint = canSelect ? (
    <div className="row hint-row">
      <span>
        {watched >= 0
          ? `Watched as ${watched + 1}: click to stop`
          : full
            ? `${MAX_WATCHED} sectors watched, the most there can be: stop watching one to watch this one`
            : "Click to watch this sector"}
      </span>
    </div>
  ) : null;
  const style = tooltipStyle(hover.x, hover.y + 14, width);

  if (hover.kind === "aircraft") {
    const a = hover.ac;
    return (
      <div className="tooltip" style={style}>
        <div className="head">{a.flight ?? a.hex.toUpperCase()}</div>
        <div className="row"><b>{fmtDist(a.distKm, unit, 1)}</b><span>at {Math.round(a.bearing)}°</span></div>
        <div className="row"><b>{fmtAlt(a.altFt)}</b><span>altitude</span></div>
        {a.rssi !== null && <div className="row"><b>{a.rssi.toFixed(1)} dBFS</b><span>signal</span></div>}
      </div>
    );
  }

  if (hover.kind === "sector") {
    const st = sectors?.sectors.get(hover.key);
    return (
      <div className="tooltip" style={style}>
        <div className="head">{sectorName(hover.key, unit)}</div>
        <SectorTooltipRows stats={st} unit={unit} band={band} />
        {clickHint}
      </div>
    );
  }

  const c = cellMap.get(hover.slice * 1000 + hover.ring);
  const r = bandReach.get(hover.slice);
  const from = hover.slice * SLICE_DEG;
  const d0 = fmtDist(hover.ring * RING_KM, unit);
  const d1 = fmtDist((hover.ring + 1) * RING_KM, unit);
  const n = c ? (band === -1 ? c.positions : c.bandPositions[band]) : 0;
  return (
    <div className="tooltip" style={style}>
      <div className="head">
        {from}° to {from + SLICE_DEG}° · {d0.replace(/ \S+$/, "")} to {d1}
      </div>
      <div className="row"><b>{fmtInt(n)}</b><span>positions{band === -1 ? "" : ` ${BAND_NAME[band]}`}</span></div>
      {c && <div className="row"><b>{fmtInt(c.uniqueAircraft)}</b><span>aircraft</span></div>}
      {c && c.rssiCount > 0 && <div className="row"><b>{(c.rssiSum / c.rssiCount).toFixed(1)} dBFS</b><span>average signal</span></div>}
      {c && c.minAltFt !== null && <div className="row"><b>{fmtAlt(c.minAltFt)}</b><span>lowest</span></div>}
      {c && c.aircraftSeconds > 0 && (
        <>
          <div className="row" style={{ marginTop: 6 }}><b>{Math.round(Math.min(1, c.positions / c.aircraftSeconds) * 100)}%</b><span>position rate</span></div>
          <div className="row"><b>{(c.messages / c.aircraftSeconds).toFixed(1)}/s</b><span>messages per aircraft</span></div>
          <div className="row"><b>{fmtInt(c.aircraftSeconds)}</b><span>aircraft-seconds{c.aircraftSeconds < MIN_AIRCRAFT_SECONDS ? " (too few to color)" : ""}</span></div>
        </>
      )}
      {r && (
        <>
          <div className="row" style={{ marginTop: 6 }}><i className="key" style={{ borderColor: "var(--reach)" }} /><b>{fmtDist(r.p995Km, unit)}</b><span>99.5% reach</span></div>
          <div className="row"><i className="key" style={{ borderColor: "var(--ink-2)", borderTopStyle: "dashed" }} /><b>{fmtDist(r.maxKm, unit)}</b><span>farthest</span></div>
        </>
      )}
      {clickHint}
    </div>
  );
}

/** The sector a hovered cell is in (an aircraft has none). */
function sectorAtCell(h: Hover, unit: Unit): SectorKey {
  if (h.kind === "cell") return sectorKey(dirOfSlice(h.slice), bandOfRing(h.ring, unit));
  return "-1:-1";
}

/** A legend entry that shows or hides its line on the chart, like a chart library's legend. */
function LegendToggle(props: { line: PolarLine; hidden?: HiddenLines; onToggle?: (line: PolarLine) => void; children: React.ReactNode }) {
  if (!props.onToggle) return <div className="item">{props.children}</div>;
  const off = !!props.hidden?.[props.line];
  return (
    <button type="button" className="item toggle" aria-pressed={!off} title={off ? "Hidden: click to show" : "Click to hide"} onClick={() => props.onToggle!(props.line)}>
      {props.children}
    </button>
  );
}

export function PolarLegend({
  metric,
  themeKey,
  showAircraft = true,
  view = "cells",
  before = false,
  names = ["Before", "After"],
  hidden,
  onToggle,
}: {
  metric: Metric;
  themeKey: string;
  showAircraft?: boolean;
  view?: PolarView;
  /** Compare: the After chart draws Before's reach instead of the farthest line. */
  before?: boolean;
  /** What the two charts are called, with before: Before and After, or two stations' names. */
  names?: readonly [string, string];
  /** Lines hidden on the chart, and how to show or hide one: the line items become buttons. */
  hidden?: HiddenLines;
  onToggle?: (line: PolarLine) => void;
}) {
  const [ref, ramp] = useRamp<HTMLDivElement>(themeKey);
  const bins = BINS[metric];
  const t = { hidden, onToggle };
  return (
    <div className="legend" ref={ref}>
      <div className="item">
        <span>{view === "sectors" && metric === "positions" ? "Positions per cell, averaged over each sector" : bins.title}</span>
        <span>
          <span className="scale">
            {ramp.map((c, i) => (
              <span key={i} className="sw" style={{ background: c }} title={bins.labels[i]} />
            ))}
          </span>
          <span className="ticks">
            <span>{metric === "signal" ? "weaker" : bins.labels[0]}</span>
            <span>{metric === "signal" ? "stronger" : bins.labels[bins.labels.length - 1]}</span>
          </span>
        </span>
      </div>
      <LegendToggle line="reach" {...t}>
        <svg width="22" height="6" aria-hidden="true"><line x1="1" y1="3" x2="21" y2="3" stroke="var(--reach)" strokeWidth="2.5" strokeLinecap="round" /></svg>
        <span className="label">99.5% reach</span>
      </LegendToggle>
      <LegendToggle line="farthest" {...t}>
        <svg width="22" height="6" aria-hidden="true"><line x1="1" y1="3" x2="21" y2="3" stroke="var(--ink-2)" strokeWidth="1.25" strokeDasharray="4 4" /></svg>
        <span className="label">{before ? `Farthest (on ${names[0]})` : "Farthest"}</span>
      </LegendToggle>
      {before && (
        <LegendToggle line="before" {...t}>
          <svg width="26" height="6" aria-hidden="true"><line x1="1" y1="3" x2="25" y2="3" stroke="var(--ink)" strokeWidth="2" strokeDasharray="7 5" /></svg>
          <span className="label">{`${names[0]}'s 99.5% reach (on ${names[1]})`}</span>
        </LegendToggle>
      )}
      {showAircraft && (
        <LegendToggle line="aircraft" {...t}>
          <svg width="12" height="12" aria-hidden="true"><circle cx="6" cy="6" r="4" fill="var(--ink)" stroke="var(--surface)" strokeWidth="2" /></svg>
          <span className="label">Aircraft now</span>
        </LegendToggle>
      )}
    </div>
  );
}
