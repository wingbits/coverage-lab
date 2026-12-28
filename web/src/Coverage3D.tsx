// Coverage in 3D: every 5° × 10 km cell around the station drawn as a block at the
// altitude it's heard from, so something blocking a direction (a house, a tree grove,
// a hill) shows as a raised floor or a gap, the way you'd see it standing there.
//
// Two ways to show it:
//   Floor:  one block per cell at the lowest altitude it's heard from: below 10,000 ft
//           the lowest 1,000 ft step holding 1% of its low positions (so one odd report
//           doesn't set it), else the lowest altitude heard.
//   Layers: below 10,000 ft only, one block per 1,000 ft step with positions.
// Colored by positions, on the same ramp as the other charts. Height is stretched, or
// everything would be flat: 400 km across is 1.3 million feet.
//
// Drawn on a 2D canvas: an orthographic camera, blocks sorted back to front, and only
// the faces turned toward the camera. A few thousand blocks redraw in a few ms.

import { useEffect, useMemo, useRef, useState } from "react";
import { DIR_LABELS, RING_KM, positionsByRing, reachExtent } from "../../src/collector/grid.ts";
import { StrayNote } from "./StrayNote.tsx";
import type { AltitudeResult, CellRow, LowResult } from "./api.ts";
import { LOW_TOP_FT, RATE_LABELS, STEP_FT, blocksOf, byDirection, clearViewFt, rateBin, type Mode3D } from "./view3d.ts";
import { prepareCanvas } from "./canvas.ts";
import { seqColors, useRamp } from "./scales.ts";
import { tooltipStyle } from "./tooltip.ts";
import { useWidth } from "./useWidth.ts";
import { fmtDist, fmtInt, fromKm, rangeRings, type Unit } from "./units.ts";

export type { Mode3D };

/** Heights are stretched so the top of the scale stands this share of the distance shown. */
const TALL = 0.33;
const FT_KM = 0.0003048;
const DEG = Math.PI / 180;
const VIEW0 = { az: 200, el: 28, zoom: 1 };
/** Tilt limits, degrees above the horizon. Lower than this, edge on, the tops vanish and little can be told apart. */
const MIN_EL = 10;
const MAX_EL = 85;
const clampEl = (el: number) => Math.max(MIN_EL, Math.min(MAX_EL, el));
/** Where the station is drawn, down the canvas: shared by the drawing and by dragging. */
const stationY = (height: number, elDeg: number) => height * (0.5 + 0.18 * Math.cos(elDeg * DEG));
/** Face brightness from straight above: inner, outer, sides, top. Nearer 1 as the view drops, where the sides are most of what's seen. */
const SHADES = [0.62, 0.72, 0.82, 1] as const;

/** Antenna height is asked in feet, except with km, in metres. */
const HEIGHT_UNIT = (unit: Unit) => (unit === "km" ? "m" : "ft");
/** The highest antenna height taken: a tall tower or a roof well above the land around it. Above it the rings say nothing useful. */
const MAX_HEIGHT = (unit: Unit) => (unit === "km" ? 300 : 1000);

type Pt = [number, number];

export interface Coverage3DProps {
  cells: CellRow[];
  low: LowResult | null;
  /** The 8 directions by 1,000 ft, for dirs. */
  alt: AltitudeResult | null;
  mode: Mode3D;
  /** The window's length, for positions per hour. */
  hours: number;
  unit: Unit;
  themeKey: string;
  stale: boolean;
  /** Distance shown, km: the farthest in the visible span, so it holds still while scrubbing; null fits the data. */
  scaleKm: number | null;
  label: string;
}

/** Whether a point is inside a polygon (even-odd). */
function inside(p: Pt, poly: Pt[]): boolean {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

export function Coverage3D(props: Coverage3DProps) {
  const { cells, low, alt, mode, unit, themeKey, stale, scaleKm, label } = props;
  // The 8 directions are kept by the hour: their rate is over the hours used.
  const hours = byDirection(mode) ? Math.max(1 / 60, (alt?.coveredSeconds ?? 0) / 3600) : props.hours;
  const [wrapRef, width] = useWidth<HTMLDivElement>(760);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [cam, setCam] = useState(VIEW0);
  const [hover, setHover] = useState<{ x: number; y: number; i: number } | null>(null);
  // Antenna height for the clear-view rings, as typed; not kept anywhere.
  const [heightText, setHeightText] = useState("");
  const heightNum = Number(heightText);
  const heightOk = heightText.trim() !== "" && Number.isFinite(heightNum) && heightNum >= 0 && heightNum <= MAX_HEIGHT(unit);
  const heightBad = heightText.trim() !== "" && !heightOk;
  const antennaM = heightOk ? (unit === "km" ? heightNum : heightNum * 0.3048) : null;
  const drag = useRef<{ x: number; y: number; az: number; el: number; turn: number } | null>(null);
  /** Each drawn block's faces on screen, in drawing order, for finding what's under the pointer. */
  const drawn = useRef<{ i: number; faces: Pt[][] }[]>([]);

  const allBlocks = useMemo(() => blocksOf(cells, low, mode, alt), [cells, low, mode, alt]);
  // Positions by ring and direction: a 5° cell's steps share its count, so it's taken once; the 8 directions' blocks are separate altitudes.
  const counts = useMemo(() => {
    if (byDirection(mode)) return allBlocks.map((b) => ({ ring: b.ring, n: b.n }));
    const m = new Map<string, { ring: number; n: number }>();
    for (const b of allBlocks) {
      const k = `${b.a0}|${b.ring}`;
      const e = m.get(k);
      if (!e || b.n > e.n) m.set(k, { ring: b.ring, n: b.n });
    }
    return [...m.values()];
  }, [allBlocks, mode]);
  const height = Math.max(320, Math.min(620, Math.round(width * 0.62)));

  // Distance shown: round numbers of the chosen unit, as the other charts; stray positions far beyond the rest left out.
  const extentKm = useMemo(() => reachExtent(positionsByRing(counts, (c) => c.n)).km, [counts]);
  const dataKm = Math.max(50, extentKm);
  const { step, count } = rangeRings(fromKm(Math.max(scaleKm ?? 0, dataKm), unit));
  const axisKm = (step * count) / fromKm(1, unit);
  const blocks = useMemo(() => allBlocks.filter((b) => b.ring * RING_KM < axisKm - 1e-6), [allBlocks, axisKm]);
  const stray = useMemo(() => counts.reduce((t, c) => (c.ring * RING_KM >= axisKm - 1e-6 ? t + c.n : t), 0), [counts, axisKm]);
  // The hovered block is an index into these: new data, new blocks, so let it go.
  useEffect(() => setHover(null), [blocks]);
  const topFt = mode === "layers" ? LOW_TOP_FT : byDirection(mode) ? 50_000 : 40_000;
  const stretch = (TALL * axisKm) / (topFt * FT_KM);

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
    const surface = v("--surface");

    const az = cam.az * DEG;
    const el = cam.el * DEG;
    const ca = Math.cos(az);
    const sa = Math.sin(az);
    const ce = Math.cos(el);
    const se = Math.sin(el);
    const S = ((Math.min(width, height * 1.6) / 2) * 0.9 * cam.zoom) / axisKm;
    const cx = width / 2;
    const cy = stationY(height, cam.el);
    // x east, y north, z up, km; the camera is far away at bearing az, looking down el.
    const proj = (x: number, y: number, zFt: number): Pt => {
      const z = zFt * FT_KM * stretch;
      const h = x * sa + y * ca;
      return [cx + (-x * ca + y * sa) * S, cy - (z * ce - h * se) * S];
    };
    const depth = (x: number, y: number, zFt: number) => -((x * sa + y * ca) * ce + zFt * FT_KM * stretch * se);
    const at = (r: number, a: number, zFt: number) => proj(r * Math.sin(a), r * Math.cos(a), zFt);

    // Ground: range rings, labelled on the side away from the camera's left.
    ctx.lineWidth = 1;
    ctx.font = "12px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    for (let i = 1; i <= count; i++) {
      const r = (i * step) / fromKm(1, unit);
      ctx.strokeStyle = gridColor;
      ctx.beginPath();
      for (let a = 0; a <= 360; a += 3) {
        const p = at(r, a * DEG, 0);
        if (a) ctx.lineTo(p[0], p[1]);
        else ctx.moveTo(p[0], p[1]);
      }
      ctx.stroke();
      // Labelled on the near side, a little to the right, where blocks rarely cover them.
      const lp = at(r, az + 25 * DEG, 0);
      ctx.fillStyle = ink2;
      ctx.textAlign = "left";
      ctx.fillText(fmtDist(r, unit), lp[0] + 4, lp[1] + 8);
    }
    for (const [lab, b] of [
      ["N", 0],
      ["E", 90],
      ["S", 180],
      ["W", 270],
    ] as const) {
      const p = at(axisKm * 1.07, b * DEG, 0);
      ctx.fillStyle = ink;
      ctx.font = "bold 14px system-ui, sans-serif";
      ctx.textAlign = "center";
      // Kept inside the canvas: the near one can fall off the bottom.
      ctx.fillText(lab, Math.max(10, Math.min(width - 10, p[0])), Math.max(10, Math.min(height - 10, p[1])));
    }

    // Clear-view rings: where aircraft are first in line of sight over smooth ground, from the antenna height given.
    // Cut into short pieces sorted with the blocks, so a block in front hides the part of a ring behind it.
    const RING_STEP = 3;
    const ringPieces: { r: number; ft: number; a: number }[] = [];
    if (antennaM !== null) {
      const every = step / fromKm(1, unit);
      for (let r = every; r <= axisKm + 1e-6; r += every) {
        const ft = clearViewFt(r, antennaM);
        // Within the horizon a ring would lie on the ground, on top of the range ring: left out.
        if (ft <= 0) continue;
        if (ft > topFt) break;
        for (let a = 0; a < 360; a += RING_STEP) ringPieces.push({ r, ft, a });
      }
    }

    // Blocks and ring pieces, back to front; of each block, only the faces turned toward the camera.
    const order: { i: number; ring: boolean; d: number }[] = blocks.map((b, i) => {
      const am = ((b.a0 + b.a1) / 2) * DEG;
      const rm = (b.ring + 0.5) * RING_KM;
      return { i, ring: false, d: depth(rm * Math.sin(am), rm * Math.cos(am), (b.lo + b.hi) / 2) };
    });
    ringPieces.forEach((p, i) => {
      const am = (p.a + RING_STEP / 2) * DEG;
      order.push({ i, ring: true, d: depth(p.r * Math.sin(am), p.r * Math.cos(am), p.ft) });
    });
    order.sort((p, q) => q.d - p.d);
    const reach = v("--reach");
    // Dashes carry on from piece to piece around each ring: the offset is the screen length before the piece.
    const dashAt = new Map<number, number>();
    {
      let len = 0;
      let last = -1;
      ringPieces.forEach((p, i) => {
        if (p.r !== last) len = 0;
        last = p.r;
        dashAt.set(i, len);
        const q0 = at(p.r, p.a * DEG, p.ft);
        const q1 = at(p.r, (p.a + RING_STEP) * DEG, p.ft);
        len += Math.hypot(q1[0] - q0[0], q1[1] - q0[1]);
      });
    }
    const drawRingPiece = (i: number) => {
      const p = ringPieces[i]!;
      const pts: Pt[] = [];
      for (let a = p.a; a <= p.a + RING_STEP + 1e-9; a += 1) pts.push(at(p.r, a * DEG, p.ft));
      ctx.setLineDash([6, 5]);
      ctx.lineDashOffset = dashAt.get(i)!;
      for (const [stroke, w] of [
        [surface, 3.5],
        [reach, 1.8],
      ] as const) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = w;
        ctx.beginPath();
        ctx.moveTo(pts[0]![0], pts[0]![1]);
        for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k]![0], pts[k]![1]);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.lineDashOffset = 0;
      ctx.strokeStyle = surface;
      ctx.lineWidth = 0.6;
    };
    const shade = (hex: string, f: number) => {
      const n = parseInt(hex.slice(1), 16);
      return `rgb(${((n >> 16) * f) | 0},${(((n >> 8) & 255) * f) | 0},${((n & 255) * f) | 0})`;
    };
    // Every ramp step in every face's brightness, made once per draw.
    const flat = Math.min(1, cam.el / 50);
    const fills = ramp.map((c) => SHADES.map((f) => shade(c, 1 - (1 - f) * flat)));
    ctx.strokeStyle = surface;
    ctx.lineWidth = 0.6;
    // Faces against a neighbouring block of the same height can't be seen: not drawn, which is most of a solid stack.
    const norm = (a: number) => ((a % 360) + 360) % 360;
    const keyOf = (a0: number, ring: number, lo: number, hi: number) => `${norm(a0)}|${ring}|${lo}|${hi}`;
    const has = new Set(blocks.map((b) => keyOf(b.a0, b.ring, b.lo, b.hi)));
    const above = new Set(blocks.map((b) => keyOf(b.a0, b.ring, b.lo, 0)));
    const out: { i: number; faces: Pt[][] }[] = [];
    for (const { i, ring } of order) {
      if (ring) {
        drawRingPiece(i);
        continue;
      }
      const b = blocks[i]!;
      const a0 = b.a0 * DEG;
      const a1 = b.a1 * DEG;
      const am = (a0 + a1) / 2;
      const r0 = b.ring * RING_KM;
      const r1 = r0 + RING_KM;
      const lo = Math.min(b.lo, topFt);
      const hi = Math.min(b.hi, topFt + STEP_FT);
      const fill = fills[Math.min(fills.length - 1, rateBin(b.n / b.per / hours))]!;
      const faces: Pt[][] = [];
      // Every face gets an edge, as a grid does: on a wall of blocks it's what shows each 1,000 ft and 10 km apart.
      const face = (pts: Pt[], s: number) => {
        faces.push(pts);
        ctx.beginPath();
        ctx.moveTo(pts[0]![0], pts[0]![1]);
        for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k]![0], pts[k]![1]);
        ctx.closePath();
        ctx.fillStyle = fill[s]!;
        ctx.fill();
        ctx.stroke();
      };
      // Which way each side faces, as a bearing; seen when within 90° of the camera's.
      const seen = (bearing: number) => Math.cos(bearing - az) > 0;
      // Curved faces: a point every 5° or so (a 5° cell's inner edge is near enough straight).
      const segs = Math.max(1, Math.round((b.a1 - b.a0) / 5));
      const arc = (r: number, z: number, back: boolean, outer: boolean): Pt[] => {
        const n = outer ? Math.max(2, segs) : segs;
        const pts: Pt[] = [];
        for (let k = 0; k <= n; k++) pts.push(at(r, a0 + ((a1 - a0) * (back ? n - k : k)) / n, z));
        return pts;
      };
      const w = b.a1 - b.a0;
      const open = (da: number, dr: number) => !has.has(keyOf(b.a0 + da, b.ring + dr, b.lo, b.hi));
      if (seen(am + Math.PI) && r0 > 0 && open(0, -1)) face([...arc(r0, lo, false, false), ...arc(r0, hi, true, false)], 0);
      if (seen(am) && open(0, 1)) face([...arc(r1, lo, false, true), ...arc(r1, hi, true, true)], 1);
      if (seen(a0 - Math.PI / 2) && open(-w, 0)) face([at(r0, a0, lo), at(r1, a0, lo), at(r1, a0, hi), at(r0, a0, hi)], 2);
      if (seen(a1 + Math.PI / 2) && open(w, 0)) face([at(r0, a1, lo), at(r1, a1, lo), at(r1, a1, hi), at(r0, a1, hi)], 2);
      if (!above.has(keyOf(b.a0, b.ring, b.hi, 0)) || b.hi > topFt) face([...arc(r0, hi, false, false), ...arc(r1, hi, true, true)], 3);
      if (!faces.length) continue;
      out.push({ i, faces });
    }
    drawn.current = out;

    // The station, with an altitude scale up from it.
    const base = proj(0, 0, 0);
    const tickFt = mode === "layers" ? 5000 : 10_000;
    const top = proj(0, 0, topFt);
    for (const [stroke, w] of [
      [surface, 4],
      [ink2, 1.5],
    ] as const) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = w;
      ctx.beginPath();
      ctx.moveTo(base[0], base[1]);
      ctx.lineTo(top[0], top[1]);
      ctx.stroke();
    }
    ctx.font = "12px system-ui, sans-serif";
    ctx.textAlign = "left";
    for (let ft = tickFt; ft <= topFt; ft += tickFt) {
      const p = proj(0, 0, ft);
      const text = `${ft / 1000}k ft`;
      const w = ctx.measureText(text).width;
      ctx.fillStyle = surface;
      ctx.globalAlpha = 0.85;
      ctx.fillRect(p[0] + 5, p[1] - 9, w + 8, 18);
      ctx.globalAlpha = 1;
      ctx.fillStyle = ink2;
      ctx.fillRect(p[0] - 4, p[1] - 0.75, 8, 1.5);
      ctx.fillStyle = ink;
      ctx.fillText(text, p[0] + 9, p[1]);
    }
    ctx.fillStyle = ink;
    ctx.beginPath();
    ctx.arc(base[0], base[1], 4, 0, 2 * Math.PI);
    ctx.fill();

    // The block under the pointer, outlined.
    const h = hover && out.find((d) => d.i === hover.i);
    if (h) {
      ctx.strokeStyle = ink;
      ctx.lineWidth = 2;
      for (const f of h.faces) {
        ctx.beginPath();
        f.forEach((p, k) => (k ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
        ctx.closePath();
        ctx.stroke();
      }
    }
  }, [blocks, cam, width, height, axisKm, step, count, unit, themeKey, hover, mode, topFt, hours, stretch, antennaM]);

  const pick = (x: number, y: number): number | null => {
    const list = drawn.current;
    for (let k = list.length - 1; k >= 0; k--) if (list[k]!.faces.some((f) => inside([x, y], f))) return list[k]!.i;
    return null;
  };

  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    // Like turning a turntable by hand: the side grabbed follows the pointer, so grabbed on the near side
    // (below the station) a drag turns it the other way from one on the far side.
    const near = e.clientY - e.currentTarget.getBoundingClientRect().top > stationY(height, cam.el);
    drag.current = { x: e.clientX, y: e.clientY, az: cam.az, el: cam.el, turn: near ? -1 : 1 };
    e.currentTarget.setPointerCapture(e.pointerId);
    setHover(null);
  };
  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    if (d) {
      setCam((c) => ({ ...c, az: (((d.az - (e.clientX - d.x) * 0.4 * d.turn) % 360) + 360) % 360, el: clampEl(d.el + (e.clientY - d.y) * 0.3) }));
      return;
    }
    if (e.pointerType !== "mouse") return;
    const r = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const i = pick(x, y);
    setHover(i === null ? null : { x, y, i });
  };
  const onUp = () => {
    drag.current = null;
  };
  const zoomBy = (f: number) => setCam((c) => ({ ...c, zoom: Math.max(0.6, Math.min(6, c.zoom * f)) }));
  const onKey = (e: React.KeyboardEvent) => {
    const k = e.key;
    if (k === "ArrowLeft" || k === "ArrowRight") setCam((c) => ({ ...c, az: (c.az + (k === "ArrowLeft" ? 10 : 350)) % 360 }));
    else if (k === "ArrowUp" || k === "ArrowDown") setCam((c) => ({ ...c, el: clampEl(c.el + (k === "ArrowUp" ? 5 : -5)) }));
    else if (k === "+" || k === "=") zoomBy(1.25);
    else if (k === "-") zoomBy(0.8);
    else if (k === "0") setCam(VIEW0);
    else return;
    e.preventDefault();
  };

  // Looking toward the opposite of where the camera is.
  const facing = DIR_LABELS[Math.round(((cam.az + 180) % 360) / 45) % 8];

  let tip = null;
  const hb = hover ? blocks[hover.i] : undefined;
  if (hover && hb) {
    const steps = hb.steps;
    const total = steps?.reduce((a, b) => a + b, 0) ?? 0;
    tip = (
      <div className="tooltip" style={tooltipStyle(hover.x, hover.y + 14, width)}>
        <div className="head">
          {hb.dir !== undefined ? `${DIR_LABELS[hb.dir]} (${(hb.a0 + 360) % 360}°–${hb.a1}°)` : `${hb.a0}°–${hb.a1}°`} · {fmtDist(hb.ring * RING_KM, unit)}–{fmtDist((hb.ring + 1) * RING_KM, unit)}
        </div>
        {mode !== "floor" ? (
          <div className="row">
            <b>{fmtInt(hb.n)}</b>
            <span>
              positions at {byDirection(mode) && hb.lo >= 50_000 ? `${fmtInt(hb.lo)} ft and up` : `${fmtInt(hb.lo)}–${fmtInt(hb.hi)} ft`}
            </span>
          </div>
        ) : (
          <>
            <div className="row">
              <b>{fmtInt(hb.lo)} ft</b>
              <span>{steps && total > 0 ? "floor: lowest 1,000 ft step with 1% of its positions" : "lowest altitude heard"}</span>
            </div>
            <div className="row">
              <b>{fmtInt(hb.n)}</b>
              <span>positions in this cell</span>
            </div>
          </>
        )}
        {mode === "floor" && steps && total > 0 && (
          <div className="row">
            <b>{fmtInt(total)}</b>
            <span>below 10,000 ft</span>
          </div>
        )}
        {antennaM !== null && (
          <div className="row">
            <i className="key" style={{ borderColor: "var(--reach)", borderTopStyle: "dashed" }} />
            <b>{fmtInt(Math.round(clearViewFt((hb.ring + 0.5) * RING_KM, antennaM) / 100) * 100)} ft</b>
            <span>clear view from {heightText} {HEIGHT_UNIT(unit)}</span>
          </div>
        )}
      </div>
    );
  }

  // The table: by 5° direction, the lowest floor and where.
  const rows = useMemo(() => {
    const floor = mode === "floor" ? blocks : blocksOf(cells, low, "floor");
    const by = new Map<number, { lo: number; ring: number; low: number }>();
    for (const b of floor) {
      const slice = b.a0 / 5;
      const m = by.get(slice);
      const lowN = b.steps?.reduce((a, c) => a + c, 0) ?? 0;
      if (!m) by.set(slice, { lo: b.lo, ring: b.ring, low: lowN });
      else {
        m.low += lowN;
        if (b.lo < m.lo || (b.lo === m.lo && b.ring > m.ring)) Object.assign(m, { lo: b.lo, ring: b.ring });
      }
    }
    return [...by].sort((a, b) => a[0] - b[0]);
  }, [blocks, cells, low, mode]);

  return (
    <>
      <div className="view3d-tools">
        <span className="view3d-facing" aria-live="polite">
          Looking {facing}
        </span>
        <label className="view3d-height">
          <span>Clear view from</span>
          <input
            type="number"
            inputMode="decimal"
            min={0}
            max={MAX_HEIGHT(unit)}
            step="any"
            aria-invalid={heightBad}
            placeholder="antenna height"
            value={heightText}
            onChange={(e) => setHeightText(e.target.value)}
            aria-describedby="view3d-height-help"
          />
          <span>{HEIGHT_UNIT(unit)}</span>
        </label>
        {heightBad && (
          <span className="view3d-height-bad" role="status">
            ⚠ 0 to {fmtInt(MAX_HEIGHT(unit))} {HEIGHT_UNIT(unit)}
          </span>
        )}
        {heightText !== "" && (
          <button type="button" className="btn small" onClick={() => setHeightText("")} aria-label="Clear the antenna height">
            Clear
          </button>
        )}
        <button type="button" className="btn icon" onClick={() => zoomBy(1.25)} aria-label="Zoom in">
          +
        </button>
        <button type="button" className="btn icon" onClick={() => zoomBy(0.8)} aria-label="Zoom out">
          −
        </button>
        <button type="button" className="btn" onClick={() => setCam(VIEW0)}>
          Reset view
        </button>
      </div>
      <div ref={wrapRef} className={stale ? "chart-wrap wide stale" : "chart-wrap wide"}>
        <canvas
          ref={canvasRef}
          className="view3d"
          style={{ height }}
          tabIndex={0}
          role="img"
          aria-label={`Coverage in 3D, ${ARIA_WHAT[mode]}, looking ${facing}, ${label}`}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          onPointerLeave={() => !drag.current && setHover(null)}
          onKeyDown={onKey}
        />
        {tip}
        <StrayNote stray={stray} km={axisKm} unit={unit} />
      </div>
      <p className="help" id="view3d-height-help">
        {antennaM !== null
          ? "Dashed rings: the lowest an aircraft can be and still be in sight over smooth ground, from the antenna height above the ground around it. Coverage well above them in a direction means something is in the way. "
          : "Give the antenna's height above the ground around it to draw where a clear view would reach. "}
        Heights stretched {Math.round(stretch)}× · Drag to turn and tilt · with the view selected: ← → turn · ↑ ↓ tilt · + − zoom · 0 resets</p>
      <details className="table">
        <summary>Table: lowest floor in each 5° direction</summary>
        <table>
          <thead>
            <tr>
              <th>Direction</th>
              <th>Lowest floor</th>
              <th>At</th>
              <th>Positions below 10,000 ft</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([slice, r]) => (
              <tr key={slice}>
                <td>
                  {slice * 5}°–{slice * 5 + 5}°
                </td>
                <td>{fmtInt(r.lo)} ft</td>
                <td>
                  {fmtDist(r.ring * RING_KM, unit)}–{fmtDist((r.ring + 1) * RING_KM, unit)}
                </td>
                <td>{fmtInt(r.low)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </>
  );
}

const ARIA_WHAT: Record<Mode3D, string> = {
  floor: "lowest altitude heard in each 5° cell",
  layers: "positions below 10,000 ft by 1,000 ft in each 5° cell",
  dirs: "positions by 1,000 ft in each of 8 directions",
};

const LEGEND_NOTE: Record<Mode3D, string> = {
  floor: "Each block: one 5° cell at its floor",
  layers: "Each block: one 5° cell, 1,000 ft of altitude",
  dirs: "Each block: 45°, 1,000 ft · colored per 5° of it",
};

export function Coverage3DLegend({ themeKey, mode }: { themeKey: string; mode: Mode3D }) {
  const [ref, ramp] = useRamp<HTMLDivElement>(themeKey);
  return (
    <div className="legend" ref={ref}>
      <span className="item">
        positions per hour
        <span className="scale" aria-hidden="true">
          {ramp.map((c, i) => (
            <span key={c} className="sw-l">
              <i className="sw" style={{ background: c }} />
              <small>{RATE_LABELS[i]}</small>
            </span>
          ))}
        </span>
      </span>
      <span className="item">{LEGEND_NOTE[mode]}</span>
    </div>
  );
}
