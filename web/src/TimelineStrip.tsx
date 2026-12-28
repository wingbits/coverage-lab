// The timeline you scrub on. Shows positions per 10-minute block as bars,
// hatched gaps where the feed was down, markers as labelled ticks, and the
// selected window as a band: drag it to move, drag an edge to resize, drag on
// empty space to draw a new one, click to jump there. The wheel, a trackpad
// pinch or a two-finger swipe up and down zooms, around the pointer; Shift+wheel,
// a sideways swipe or dragging the time labels pans.

import { useEffect, useMemo, useRef, useState } from "react";
import { tooltipStyle } from "./tooltip.ts";
import { useWidth } from "./useWidth.ts";
import type { BlockSummary, MarkerRow } from "./api.ts";
import { BLOCK_S, fmtDuration, fmtSpan, fmtDayTime, snap, tickLabel, ticks, type Span } from "./time.ts";

const H = 132;
const MARKER_LANE = 26;
const AXIS = 22;
const BARS_TOP = MARKER_LANE + 4;
/** Rough width of a marker-label character, px (11 px text), for keeping labels apart. */
const LABEL_CHAR_PX = 6.2;
const BARS_H = H - AXIS - BARS_TOP;
const HANDLE_HIT = 14;
/** Left gutter, the same as the line charts below, so time lines up. */
export const LEFT = 44;
export const MIN_WINDOW_S = BLOCK_S;

type Region = "axis" | "left" | "right" | "band" | "empty";

type Drag =
  | { mode: "move"; grabOffset: number }
  | { mode: "left" }
  | { mode: "right" }
  /** Pressed on empty space: a click jumps, a drag draws a new window. */
  | { mode: "pending"; startX: number; startT: number }
  | { mode: "draw"; startT: number }
  | { mode: "pan"; lastX: number };

/** Pixels the pointer must move before a press on empty space counts as a drag. */
const DRAG_SLOP = 4;

export interface TimelineStripProps {
  view: Span;
  /** Where stored data starts and ends. */
  data: Span;
  blocks: BlockSummary[];
  markers: MarkerRow[];
  /** Every marker, for the , and . keys when none is loaded in that direction. */
  loadAllMarkers?: () => Promise<MarkerRow[]>;
  /** Stretches when recording was paused, or history wasn't saved (drive nearly full): drawn apart from feed outages. */
  paused?: (Span & { why?: "full" })[];
  window: Span;
  onWindow: (w: Span) => void;
  onPan: (deltaSeconds: number) => void;
  /** Zoom by this factor (above 1 zooms out), keeping time `at` in place. */
  onZoom: (factor: number, at?: number) => void;
  /** Zoom to show the window. */
  onShowWindow: () => void;
}

export function TimelineStrip(props: TimelineStripProps) {
  const { view, data, blocks, markers, loadAllMarkers, window: win, onWindow, onPan, onZoom, onShowWindow } = props;
  /** Read out by screen readers after a jump to a marker. */
  const [announced, setAnnounced] = useState("");
  const paused = props.paused ?? [];
  const svgRef = useRef<SVGSVGElement>(null);
  const [wrapRef, width] = useWidth<HTMLDivElement>(800);
  const drag = useRef<Drag | null>(null);
  const [hoverMarker, setHoverMarker] = useState<MarkerRow | null>(null);


  const span = view.to - view.from;
  const plotW = Math.max(10, width - LEFT);
  const x = (t: number) => LEFT + ((t - view.from) / span) * plotW;
  const tAt = (px: number) => view.from + ((px - LEFT) / plotW) * span;

  // Wheel zooms, sideways or Shift+wheel pans. Needs a non-passive listener to stop the page scrolling.
  const latest = useRef({ onPan, onZoom, tAt, span });
  latest.current = { onPan, onZoom, tAt, span };
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      // Lines and pages to pixels, so a mouse wheel and a trackpad zoom at a similar rate.
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1;
      const dx = e.deltaX * unit;
      const dy = e.deltaY * unit;
      const { onPan: pan, onZoom: zoom, tAt: at, span: sp } = latest.current;
      // Shift+wheel (some browsers turn it into deltaX themselves) and sideways swipes pan.
      const sideways = e.shiftKey || Math.abs(dx) > Math.abs(dy);
      if (sideways) {
        const d = dx !== 0 ? dx : dy;
        if (d === 0) return;
        e.preventDefault();
        pan((d / el.clientWidth) * sp);
        return;
      }
      if (dy === 0) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      // A trackpad pinch arrives as a wheel event with ctrlKey set and small deltas.
      const rate = e.ctrlKey ? 0.01 : 0.002;
      const factor = Math.exp(Math.max(-0.5, Math.min(0.5, dy * rate)));
      zoom(factor, at(Math.max(LEFT, e.clientX - rect.left)));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const maxPositions = useMemo(() => {
    let m = 0;
    for (const b of blocks) if (b.end > view.from && b.start < view.to) m = Math.max(m, b.positions);
    return m || 1;
  }, [blocks, view]);

  // Gaps: blocks inside the stored range with no row, or where most polls failed.
  const gaps = useMemo(() => {
    const byStart = new Map(blocks.map((b) => [b.start, b]));
    const out: Span[] = [];
    const from = Math.max(snap(view.from - BLOCK_S / 2), data.from);
    const to = Math.min(view.to, data.to);
    let open: Span | null = null;
    for (let t = from; t < to; t += BLOCK_S) {
      const b = byStart.get(t);
      const polls = b ? (b.pollsOk ?? 0) + (b.pollsFailed ?? 0) : 0;
      const missing = !b || (polls > 0 && (b.pollsOk ?? 0) / polls < 0.5);
      if (missing) {
        if (open) open.to = t + BLOCK_S;
        else open = { from: t, to: t + BLOCK_S };
      } else if (open) {
        out.push(open);
        open = null;
      }
    }
    if (open) out.push(open);
    return out;
  }, [blocks, data, view]);

  const tk = ticks(view, plotW);
  const clampWin = (w: Span): Span => {
    const len = w.to - w.from;
    let from = w.from;
    if (from + len > data.to) from = data.to - len;
    if (from < data.from) from = data.from;
    return { from, to: from + len };
  };

  const pointerT = (e: React.PointerEvent) => {
    const rect = svgRef.current!.getBoundingClientRect();
    return tAt(e.clientX - rect.left);
  };

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    // A marker's flag: put the window just after it.
    const markerTime = (e.target as Element).getAttribute?.("data-marker-time");
    if (markerTime) {
      const len = win.to - win.from;
      const from = snap(Number(markerTime));
      onWindow(clampWin({ from, to: from + len }));
      return;
    }
    const t = pointerT(e);
    const region = regionAt(e);
    if (region === "axis") drag.current = { mode: "pan", lastX: e.clientX };
    else if (region === "left") drag.current = { mode: "left" };
    else if (region === "right") drag.current = { mode: "right" };
    else if (region === "band") drag.current = { mode: "move", grabOffset: t - win.from };
    else drag.current = { mode: "pending", startX: e.clientX, startT: t };
    setDragging(drag.current.mode);
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus();
  };

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (!d) {
      setHover(regionAt(e));
      return;
    }
    const t = pointerT(e);
    let cur: Drag = d;
    if (cur.mode === "pending") {
      if (Math.abs(e.clientX - cur.startX) < DRAG_SLOP) return;
      cur = { mode: "draw", startT: cur.startT };
      drag.current = cur;
      setDragging("draw");
    }
    if (cur.mode === "draw") {
      let from = snap(Math.min(cur.startT, t));
      let to = snap(Math.max(cur.startT, t));
      if (to - from < MIN_WINDOW_S) {
        if (t < cur.startT) from = to - MIN_WINDOW_S;
        else to = from + MIN_WINDOW_S;
      }
      onWindow({ from: Math.max(data.from, from), to: Math.min(data.to, Math.max(to, Math.max(data.from, from) + MIN_WINDOW_S)) });
    } else if (cur.mode === "pan") {
      onPan(-((e.clientX - cur.lastX) / plotW) * span);
      drag.current = { mode: "pan", lastX: e.clientX };
    } else if (d.mode === "move") {
      const len = win.to - win.from;
      const from = snap(t - d.grabOffset);
      onWindow(clampWin({ from, to: from + len }));
    } else if (d.mode === "left") {
      const from = Math.max(data.from, Math.min(snap(t), win.to - MIN_WINDOW_S));
      onWindow({ from, to: win.to });
    } else if (d.mode === "right") {
      const to = Math.min(data.to, Math.max(snap(t), win.from + MIN_WINDOW_S));
      onWindow({ from: win.from, to });
    }
  };

  const endDrag = (e: React.PointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    drag.current = null;
    setDragging(null);
    if (d?.mode === "pending" && e.type === "pointerup") {
      // A click on empty space: centre the window there.
      const len = win.to - win.from;
      onWindow(clampWin({ from: snap(d.startT - len / 2), to: snap(d.startT - len / 2) + len }));
    }
  };

  /** What the pointer is over: it decides what a press does and which cursor shows. */
  const regionAt = (e: React.PointerEvent): Region => {
    const rect = svgRef.current!.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    if (py > H - AXIS) return "axis";
    const left = x(win.from);
    const right = x(win.to);
    if (Math.abs(px - left) <= HANDLE_HIT / 2) return "left";
    if (Math.abs(px - right) <= HANDLE_HIT / 2) return "right";
    if (px > left && px < right) return "band";
    return "empty";
  };
  const [hover, setHover] = useState<Region>("empty");
  const [dragging, setDragging] = useState<Drag["mode"] | null>(null);
  const cursor =
    dragging === "move" || dragging === "pan"
      ? "grabbing"
      : dragging === "left" || dragging === "right"
        ? "ew-resize"
        : dragging === "draw" || dragging === "pending"
          ? "crosshair"
          : hover === "band" || hover === "axis"
            ? "grab"
            : hover === "left" || hover === "right"
              ? "ew-resize"
              : "crosshair";

  const onKeyDown = (e: React.KeyboardEvent) => {
    const len = win.to - win.from;
    const step = e.shiftKey ? 3600 : BLOCK_S;
    let next: Span | null = null;
    if (e.key === "ArrowLeft") next = clampWin({ from: win.from - step, to: win.to - step });
    else if (e.key === "ArrowRight") next = clampWin({ from: win.from + step, to: win.to + step });
    // A whole window's length at a time: the next or previous stretch, side by side.
    else if (e.key === "PageUp") next = clampWin({ from: win.from - len, to: win.to - len });
    else if (e.key === "PageDown") next = clampWin({ from: win.from + len, to: win.to + len });
    // To the previous or next marker: the window starts at the block it's in, as "Show on timeline" does.
    else if (e.key === "," || e.key === ".") {
      e.preventDefault();
      const later = e.key === ".";
      const pick = (list: MarkerRow[]) => {
        const starts = list.map((m) => ({ m, at: Math.floor(m.time / BLOCK_S) * BLOCK_S })).sort((a, b) => a.at - b.at);
        return later ? starts.find((s) => s.at > win.from) : starts.reverse().find((s) => s.at < win.from);
      };
      const jump = (hit: ReturnType<typeof pick>) => {
        if (!hit) return setAnnounced(later ? "No later marker" : "No earlier marker");
        onWindow(clampWin({ from: hit.at, to: hit.at + len }));
        setAnnounced(`Marker: ${hit.m.label}, ${fmtDayTime(hit.m.time)}`);
      };
      // The markers loaded cover the view and around it, so one found there is the nearest.
      // Otherwise look through them all.
      const hit = pick(markers);
      if (hit || !loadAllMarkers) jump(hit);
      else loadAllMarkers().then((all) => jump(pick(all)), () => setAnnounced("Couldn't load the markers"));
      return;
    }
    else if (e.key === "[" && len > MIN_WINDOW_S) {
      const nl = Math.max(MIN_WINDOW_S, snap(len / 2));
      next = { from: win.to - nl, to: win.to };
    } else if (e.key === "]") {
      const nl = Math.min(data.to - data.from, len * 2);
      next = clampWin({ from: win.to - nl, to: win.to });
    } else if (e.key === "End") next = clampWin({ from: data.to - len, to: data.to });
    else if (e.key === "Home") next = clampWin({ from: data.from, to: data.from + len });
    else if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      onZoom(1 / 1.6);
      return;
    } else if (e.key === "-" || e.key === "_") {
      e.preventDefault();
      onZoom(1.6);
      return;
    }
    if (next) {
      e.preventDefault();
      onWindow(next);
    }
  };

  // Marker labels: skip a label when it would overlap the last one drawn. Near the
  // right edge a label sits on the left of its tick, so compare where each one
  // actually spans (its width estimated from its length), not just where it starts.
  let lastLabelEnd = -Infinity;
  const markerEls = markers
    .filter((m) => m.time >= view.from && m.time <= view.to)
    .map((m) => {
      const mx = x(m.time);
      const text = m.label.length > 40 ? `${m.label.slice(0, 39)}…` : m.label;
      const onLeft = mx > width - 180;
      const w = text.length * LABEL_CHAR_PX;
      const [l0, l1] = onLeft ? [mx - 7 - w, mx - 7] : [mx + 7, mx + 7 + w];
      const showLabel = l0 > lastLabelEnd + 8;
      if (showLabel) lastLabelEnd = l1;
      const manual = m.source === "manual";
      return (
        <g key={m.id} className="marker" onPointerEnter={() => setHoverMarker(m)} onPointerLeave={() => setHoverMarker(null)}>
          <line x1={mx} x2={mx} y1={6} y2={H - AXIS} stroke={manual ? "var(--ink)" : "var(--ink-2)"} strokeWidth={manual ? 2 : 1.25} strokeDasharray={manual ? undefined : "3 3"} />
          <path d={`M${mx - 5},2 L${mx + 5},2 L${mx},9 Z`} fill={manual ? "var(--ink)" : "var(--ink-2)"} />
          {showLabel && (
            // Near the right edge the label goes on the left of the tick, so it isn't cut off.
            <text x={onLeft ? mx - 7 : mx + 7} y={10} textAnchor={onLeft ? "end" : "start"} className="marker-label">
              {text}
            </text>
          )}
          <rect x={mx - 6} y={0} width={12} height={MARKER_LANE} fill="transparent" data-marker-time={m.time} style={{ cursor: "pointer" }} />
        </g>
      );
    });

  const wx0 = x(win.from);
  const wx1 = x(win.to);

  return (
    <div className="strip-wrap" ref={wrapRef}>
      <span className="visually-hidden" aria-live="polite">
        {announced}
      </span>
      <svg
        ref={svgRef}
        width={width}
        height={H}
        className="strip"
        tabIndex={0}
        role="slider"
        aria-label="Time window. Arrow keys move it by 10 minutes, Shift+arrows by an hour, Page Up and Page Down by its own length, comma and period to the previous or next marker, [ and ] change its width, + and − zoom the timeline."
        aria-valuemin={data.from}
        aria-valuemax={data.to}
        aria-valuenow={win.from}
        aria-valuetext={`${fmtSpan(win)}, ${fmtDuration(win.to - win.from)}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={() => !drag.current && setHover("empty")}
        onDoubleClick={(e) => {
          const rect = svgRef.current!.getBoundingClientRect();
          const px = e.clientX - rect.left;
          if (px > x(win.from) && px < x(win.to)) onShowWindow();
        }}
        style={{ cursor }}
        onKeyDown={onKeyDown}
      >
        <defs>
          <pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="6" height="6" fill="var(--surface)" />
            <line x1="0" y1="0" x2="0" y2="6" stroke="var(--ink-2)" strokeWidth="1.5" />
          </pattern>
          <clipPath id="strip-plot">
            <rect x={LEFT} y={0} width={plotW} height={H} />
          </clipPath>
        </defs>
        <g clipPath="url(#strip-plot)">

        {/* Outside the stored range. */}
        <text x={LEFT - 6} y={BARS_TOP + 10} textAnchor="end" className="tick">{maxPositions.toLocaleString()}</text>
        <text x={LEFT - 6} y={BARS_TOP + BARS_H} textAnchor="end" className="tick">0</text>
        {data.from > view.from && <rect x={LEFT} y={BARS_TOP} width={Math.max(0, x(data.from) - LEFT)} height={BARS_H} className="outside" />}
        {data.to < view.to && <rect x={x(data.to)} y={BARS_TOP} width={Math.max(0, width - x(data.to))} height={BARS_H} className="outside" />}
        {[
          [LEFT, x(data.from)],
          [x(data.to), width],
        ].map(([a, b]) =>
          b! - a! > 110 ? (
            <text key={a} x={(a! + b!) / 2} y={BARS_TOP + BARS_H / 2} textAnchor="middle" dominantBaseline="middle" className="tick">
              Not recorded
            </text>
          ) : null,
        )}

        {gaps.map((g) => (
          <rect key={g.from} x={x(g.from)} y={BARS_TOP} width={Math.max(1, x(g.to) - x(g.from))} height={BARS_H} fill="url(#hatch)">
            <title>{`No data ${fmtSpan(g)}: the feed was down or the tool wasn't running`}</title>
          </rect>
        ))}

        {blocks.map((b) => {
          if (b.end <= view.from || b.start >= view.to) return null;
          const bx = x(b.start);
          const bw = Math.max(1, x(b.end) - bx - (x(b.end) - bx > 4 ? 1 : 0));
          const h = Math.max(1, (b.positions / maxPositions) * (BARS_H - 4));
          const inWin = b.start >= win.from && b.start < win.to;
          return <rect key={b.start} x={bx} y={BARS_TOP + BARS_H - h} width={bw} height={h} className={inWin ? "bar in" : "bar"} />;
        })}

        {/* Pauses, over the bars: a 10-minute bar can run on into a pause. */}
        {paused.map((p) => {
          const px0 = Math.max(LEFT, x(p.from));
          const px1 = Math.min(width, x(p.to));
          if (px1 <= px0) return null;
          return (
            <g key={p.from} className="paused-span">
              <rect x={px0} y={BARS_TOP} width={Math.max(1, px1 - px0)} height={BARS_H}>
                <title>{p.why === "full" ? `History not saved ${fmtSpan(p)}: the drive was nearly full` : `Recording paused ${fmtSpan(p)}`}</title>
              </rect>
              {px1 - px0 > (p.why === "full" ? 90 : 60) && (
                <text x={(px0 + px1) / 2} y={BARS_TOP + BARS_H / 2} textAnchor="middle" dominantBaseline="middle" className="tick">
                  {p.why === "full" ? "Drive full" : "Paused"}
                </text>
              )}
            </g>
          );
        })}

        </g>

        {/* Axis */}
        <line x1={LEFT} x2={width} y1={H - AXIS + 0.5} y2={H - AXIS + 0.5} className="axis" />
        {tk.list.map(({ t, major }) => {
          const tx = x(t);
          return (
            <g key={t}>
              <line x1={tx} x2={tx} y1={H - AXIS} y2={H - AXIS + (major ? 6 : 4)} className="axis" />
              <text x={tx} y={H - 6} textAnchor="middle" className={major ? "tick major" : "tick"}>
                {tickLabel(t, major, tk.step)}
              </text>
            </g>
          );
        })}

        <g clipPath="url(#strip-plot)">
        {markerEls}

        {/* The window band, on top. */}
        <rect x={wx0} y={MARKER_LANE - 2} width={Math.max(2, wx1 - wx0)} height={H - AXIS - MARKER_LANE + 2} className="band" />
        <line x1={wx0} x2={wx0} y1={MARKER_LANE - 2} y2={H - AXIS} className="band-edge" />
        <line x1={wx1} x2={wx1} y1={MARKER_LANE - 2} y2={H - AXIS} className="band-edge" />
        <rect x={wx0 - 3} y={BARS_TOP + BARS_H / 2 - 10} width={6} height={20} rx={2} className="grip" />
        <rect x={wx1 - 3} y={BARS_TOP + BARS_H / 2 - 10} width={6} height={20} rx={2} className="grip" />
        </g>
      </svg>
      {hoverMarker && (
        <div className="tooltip" style={tooltipStyle(x(hoverMarker.time), 0, width, 10)}>
          <div className="head">{fmtDayTime(hoverMarker.time)}</div>
          <div className="row"><b>{hoverMarker.label}</b><span>{hoverMarker.source === "auto" ? "automatic" : hoverMarker.kind}</span></div>
          {hoverMarker.notes && <div className="row"><span>{hoverMarker.notes}</span></div>}
        </div>
      )}
    </div>
  );
}
