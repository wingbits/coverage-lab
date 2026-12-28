// "How low it hears at each distance": airborne positions by distance (x) and
// altitude (y), shaded by count, with a line at the lowest altitude heard at
// each distance (1st percentile). Raising the antenna or clearing what blocks
// it should push that line down, and the shading further out near the ground.
//
// A second line can be kept from another window to compare against: the kept
// line is dashed, the current one solid, so they never rely on color.

import { prepareCanvas } from "./canvas.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import { ALT_BIN_FT, DIR_LABELS, RING_KM, positionsByRing, reachExtent } from "../../src/collector/grid.ts";
import { LOW_MIN_POSITIONS, altGrid, lowestLine, type AltCell, type LowPoint } from "../../src/server/altitude.ts";
import { StrayNote } from "./StrayNote.tsx";

/** How far a distance-by-altitude grid reaches, and the stray positions beyond (see reachExtent). */
function gridExtent(grid: readonly (readonly number[])[]): { km: number; stray: number } {
  return reachExtent(positionsByRing(grid.map((col, ring) => ({ ring, n: col.reduce((t, k) => t + k, 0) })), (r) => r.n));
}
import { seqColors, useRamp } from "./scales.ts";
import { tooltipStyle } from "./tooltip.ts";
import { useWidth } from "./useWidth.ts";
import { UNIT_LABEL, fmtDist, fmtInt, fromKm, rangeRings, type Unit } from "./units.ts";

const TOP = 10;
const LEFT = 58;
const RIGHT = 14;
const BOTTOM = 36;
/** Altitude axis: fixed, so it doesn't move while scrubbing. */
const MAX_ALT_FT = 45_000;
const ALT_TICK_FT = 5_000;

export interface KeptLine {
  label: string;
  cells: AltCell[];
}

export interface AltitudeChartProps {
  cells: AltCell[];
  /** Direction: null for all, 0..7 for N..NW. */
  dir: number | null;
  kept: KeptLine | null;
  unit: Unit;
  themeKey: string;
  stale: boolean;
  /** Distance axis length in km; null fits the data. */
  scaleKm: number | null;
  label: string;
}

export function AltitudeChart(props: AltitudeChartProps) {
  const { cells, dir, kept, unit, themeKey, stale, scaleKm, label } = props;
  const [wrapRef, width] = useWidth<HTMLDivElement>(760);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hover, setHover] = useState<{ x: number; y: number; ring: number; altBin: number } | null>(null);

  const { grid } = useMemo(() => altGrid(cells, dir), [cells, dir]);
  const line = useMemo(() => lowestLine(grid), [grid]);
  const keptGrid = useMemo(() => (kept ? altGrid(kept.cells, dir).grid : null), [kept, dir]);
  const keptLine = useMemo(() => (keptGrid ? lowestLine(keptGrid) : null), [keptGrid]);
  // How far each reaches, leaving out stray positions far beyond the rest (they'd squeeze everything else).
  const extentKm = useMemo(() => gridExtent(grid).km, [grid]);
  const keptKm = useMemo(() => (keptGrid ? gridExtent(keptGrid).km : 0), [keptGrid]);

  const height = Math.max(260, Math.min(460, Math.round(width * 0.5)));
  const plotW = Math.max(10, width - LEFT - RIGHT);
  const plotH = height - TOP - BOTTOM;

  // Distance axis in round numbers of the chosen unit.
  const dataKm = Math.max(extentKm, keptKm);
  const { step, count } = rangeRings(fromKm(Math.max(scaleKm ?? 0, dataKm, 50), unit));
  const axisKm = (step * count) / fromKm(1, unit);
  let stray = 0;
  for (let ring = Math.ceil(axisKm / RING_KM - 1e-6); ring < grid.length; ring++) for (const k of grid[ring]!) stray += k;
  const xOf = (km: number) => LEFT + (km / axisKm) * plotW;
  const yOf = (ft: number) => TOP + (1 - Math.min(ft, MAX_ALT_FT) / MAX_ALT_FT) * plotH;

  let maxCount = 0;
  for (const col of grid) for (const n of col) if (n > maxCount) maxCount = n;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = prepareCanvas(canvas, width, height);
    if (!ctx) return;
    const cs = getComputedStyle(canvas);
    const v = (n: string) => cs.getPropertyValue(n).trim();
    const ramp = seqColors(canvas);
    const ink = v("--ink");
    const ink2 = v("--ink-2");
    const gridColor = v("--grid") || v("--border");
    const reach = v("--reach");
    const surface = v("--surface");

    // Cells, log-shaded into the 7 ramp steps.
    const lmax = Math.log1p(maxCount);
    for (let ring = 0; ring < grid.length; ring++) {
      const x0 = xOf(ring * RING_KM);
      const x1 = xOf((ring + 1) * RING_KM);
      if (x0 >= LEFT + plotW) break;
      const col = grid[ring]!;
      for (let bin = 0; bin < col.length; bin++) {
        const n = col[bin]!;
        if (n === 0 || bin * ALT_BIN_FT >= MAX_ALT_FT) continue;
        const stepIdx = Math.min(ramp.length - 1, Math.floor((Math.log1p(n) / lmax) * ramp.length));
        ctx.fillStyle = ramp[stepIdx]!;
        const y0 = yOf((bin + 1) * ALT_BIN_FT);
        const y1 = yOf(bin * ALT_BIN_FT);
        ctx.fillRect(x0, y0, Math.min(x1, LEFT + plotW) - x0, y1 - y0);
      }
    }

    // Grid and axes.
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.font = "12px system-ui, sans-serif";
    ctx.fillStyle = ink2;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let ft = 0; ft <= MAX_ALT_FT; ft += ALT_TICK_FT) {
      const y = Math.round(yOf(ft)) + 0.5;
      ctx.globalAlpha = 0.5;
      ctx.beginPath();
      ctx.moveTo(LEFT, y);
      ctx.lineTo(LEFT + plotW, y);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillText(ft === 0 ? "0 ft" : `${ft / 1000}k`, LEFT - 8, y);
    }
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (let i = 0; i <= count; i++) {
      const km = (i * step) / fromKm(1, unit);
      const x = Math.round(xOf(km)) + 0.5;
      ctx.globalAlpha = 0.5;
      ctx.beginPath();
      ctx.moveTo(x, TOP);
      ctx.lineTo(x, TOP + plotH);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillText(i === count ? `${fmtInt(i * step)} ${UNIT_LABEL[unit]}` : fmtInt(i * step), Math.min(x, LEFT + plotW - 20), TOP + plotH + 8);
    }

    // Lines: current (solid, reach orange) and kept (dashed, main ink), each on a surface halo.
    const draw = (pts: LowPoint[], color: string, widthPx: number, dash: number[]) => {
      if (pts.length === 0) return;
      for (const [stroke, w] of [
        [surface, widthPx + 3],
        [color, widthPx],
      ] as const) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = w;
        ctx.setLineDash(dash);
        ctx.lineJoin = "round";
        ctx.lineCap = dash.length ? "butt" : "round";
        ctx.beginPath();
        let prev: LowPoint | null = null;
        for (const p of pts) {
          if (p.distKm > axisKm) break;
          const x = xOf(p.distKm);
          const y = yOf(p.altFt);
          // Break the line across distances without enough positions.
          if (!prev || p.distKm - prev.distKm > RING_KM * 1.5) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
          prev = p;
        }
        ctx.stroke();
      }
      ctx.setLineDash([]);
    };
    // Current line first, kept line on top: dashed, so where they match both still show.
    draw(line, reach, 2.5, []);
    if (keptLine) draw(keptLine, ink, 2, [8, 6]);

    if (hover) {
      ctx.strokeStyle = ink;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(xOf(hover.ring * RING_KM) + 0.5, yOf((hover.altBin + 1) * ALT_BIN_FT) + 0.5, xOf(RING_KM) - LEFT - 1, yOf(0) - yOf(ALT_BIN_FT) - 1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [grid, line, keptLine, width, height, axisKm, unit, themeKey, hover]);

  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    if (x < LEFT || x > LEFT + plotW || y < TOP || y > TOP + plotH) return setHover(null);
    const km = ((x - LEFT) / plotW) * axisKm;
    const ft = (1 - (y - TOP) / plotH) * MAX_ALT_FT;
    setHover({ x, y, ring: Math.floor(km / RING_KM), altBin: Math.floor(ft / ALT_BIN_FT) });
  };

  const at = (pts: LowPoint[] | null, ring: number) => pts?.find((p) => Math.floor(p.distKm / RING_KM) === ring) ?? null;

  let tip = null;
  if (hover) {
    const n = grid[hover.ring]?.[hover.altBin] ?? 0;
    const col = grid[hover.ring];
    const colTotal = col ? col.reduce((a, b) => a + b, 0) : 0;
    const cur = at(line, hover.ring);
    const old = at(keptLine, hover.ring);
    const style = tooltipStyle(hover.x, hover.y + 14, width);
    tip = (
      <div className="tooltip" style={style}>
        <div className="head">
          {fmtDist(hover.ring * RING_KM, unit)}–{fmtDist((hover.ring + 1) * RING_KM, unit)} · {fmtInt(hover.altBin * ALT_BIN_FT)}–{fmtInt((hover.altBin + 1) * ALT_BIN_FT)} ft
        </div>
        <div className="row">
          <b>{fmtInt(n)}</b>
          <span>positions in this cell</span>
        </div>
        <div className="row">
          <i className="key" style={{ borderColor: "var(--reach)" }} />
          <b>{cur ? `${fmtInt(cur.altFt)} ft` : "–"}</b>
          <span>{cur ? "lowest at this distance" : colTotal > 0 ? `under ${LOW_MIN_POSITIONS} positions here` : "nothing at this distance"}</span>
        </div>
        {keptLine && (
          <div className="row">
            <i className="key" style={{ borderColor: "var(--ink)", borderTopStyle: "dashed" }} />
            <b>{old ? `${fmtInt(old.altFt)} ft` : "–"}</b>
            <span>kept line</span>
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <div ref={wrapRef} className={stale ? "chart-wrap wide stale" : "chart-wrap wide"}>
        <canvas
          ref={canvasRef}
          style={{ height }}
          role="img"
          aria-label={`Positions by distance and altitude${dir === null ? "" : `, ${DIR_LABELS[dir]}`}, ${label}`}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
        />
        {tip}
        <StrayNote stray={stray} km={axisKm} unit={unit} />
      </div>
      <details className="table">
        <summary>Table: lowest altitude heard at each distance</summary>
        <table>
          <thead>
            <tr>
              <th>Distance</th>
              <th>Lowest (1st percentile)</th>
              {keptLine && <th>Kept line</th>}
              <th>Positions</th>
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: Math.max(grid.length, keptLine ? Math.ceil((keptLine.at(-1)?.distKm ?? 0) / RING_KM) : 0) }, (_, ring) => {
              const cur = at(line, ring);
              const old = at(keptLine, ring);
              if (!cur && !old) return null;
              return (
                <tr key={ring}>
                  <td>
                    {fmtDist(ring * RING_KM, unit)}–{fmtDist((ring + 1) * RING_KM, unit)}
                  </td>
                  <td>{cur ? `${fmtInt(cur.altFt)} ft` : "–"}</td>
                  {keptLine && <td>{old ? `${fmtInt(old.altFt)} ft` : "–"}</td>}
                  <td>{cur ? fmtInt(cur.positions) : "–"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </details>
    </>
  );
}

export function AltitudeLegend({ themeKey, kept, lineLabel = "Lowest heard, this window", keptPrefix = "Kept: " }: { themeKey: string; kept: KeptLine | null; lineLabel?: string; keptPrefix?: string }) {
  const [ref, ramp] = useRamp<HTMLDivElement>(themeKey);
  return (
    <div className="legend" ref={ref}>
      <span className="item">
        fewer
        <span className="scale" aria-hidden="true">
          {ramp.map((c) => (
            <i key={c} className="sw" style={{ background: c }} />
          ))}
        </span>
        more positions
      </span>
      <span className="item">
        <svg width="22" height="6" aria-hidden="true">
          <line x1="1" y1="3" x2="21" y2="3" stroke="var(--reach)" strokeWidth="2.5" strokeLinecap="round" />
        </svg>
        {lineLabel}
      </span>
      {kept && (
        <span className="item">
          <svg width="26" height="6" aria-hidden="true">
            <line x1="1" y1="3" x2="25" y2="3" stroke="var(--ink)" strokeWidth="2" strokeDasharray="8 6" />
          </svg>
          {keptPrefix}
          {kept.label}
        </span>
      )}
    </div>
  );
}
