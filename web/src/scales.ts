// Color bins for cells. Fixed edges, so colors mean the same thing from one
// refresh to the next and between windows.

import { useEffect, useRef, useState } from "react";

export type Metric = "positions" | "signal" | "rate" | "messages" | "lowest";

export interface Bins {
  /** Lower edge of each bin; values below the first edge use bin 0. */
  edges: number[];
  labels: string[];
  title: string;
}

export const BINS: Record<Metric, Bins> = {
  positions: {
    edges: [1, 2, 5, 10, 20, 50, 100],
    labels: ["1", "2", "5", "10", "20", "50", "100+"],
    title: "Positions per cell",
  },
  signal: {
    edges: [-Infinity, -30, -25, -20, -15, -10, -5],
    labels: ["", "−30", "−25", "−20", "−15", "−10", "−5"],
    title: "Average signal, dBFS",
  },
  rate: {
    edges: [0, 0.3, 0.5, 0.6, 0.7, 0.8, 0.9],
    labels: ["0%", "30%", "50%", "60%", "70%", "80%", "90%+"],
    title: "Position rate (positions per aircraft-second)",
  },
  messages: {
    edges: [0, 1, 2, 3, 5, 8, 12],
    labels: ["0", "1", "2", "3", "5", "8", "12+"],
    title: "Messages per aircraft per second",
  },
  // Lowest altitude heard, as minus feet so that lower comes out stronger on the ramp.
  lowest: {
    edges: [-Infinity, -30000, -20000, -10000, -5000, -2000, -1000],
    labels: ["30k+ ft", "20k", "10k", "5k", "2k", "1k", "under 1k"],
    title: "Lowest altitude heard",
  },
};

/** A cell needs this many aircraft-seconds before its rates are shown. */
export const MIN_AIRCRAFT_SECONDS = 10;

/** Position rate and message rate need the counters added in schema v2; older cells have 0. */
export const RATE_METRICS: Metric[] = ["rate", "messages"];

export function binOf(metric: Metric, value: number): number {
  const edges = BINS[metric].edges;
  let bin = 0;
  for (let i = 0; i < edges.length; i++) if (value >= edges[i]!) bin = i;
  return bin;
}

/** The sequential ramp's colors as the theme sets them, for a legend; read again when the theme changes. */
export function useRamp<T extends HTMLElement>(themeKey: string): [React.RefObject<T | null>, string[]] {
  const ref = useRef<T>(null);
  const [ramp, setRamp] = useState<string[]>([]);
  useEffect(() => {
    if (ref.current) setRamp(seqColors(ref.current));
  }, [themeKey]);
  return [ref, ramp];
}

export function seqColors(el: Element): string[] {
  const cs = getComputedStyle(el);
  return Array.from({ length: 7 }, (_, i) => cs.getPropertyValue(`--seq-${i}`).trim());
}
