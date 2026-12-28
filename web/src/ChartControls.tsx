// The controls for the coverage chart, the same on Live, Timeline and Compare: what the
// cells are colored by and which altitudes count. Saved in this browser and shared by the pages.
// (Whether the distance scale stays steady or fits the data is in the settings menu, for every chart.)

import type { Band, PolarView } from "./PolarChart.tsx";
import { Segmented } from "./Segmented.tsx";
import { Select } from "./Select.tsx";
import type { Metric } from "./scales.ts";
import { usePref } from "./usePref.ts";
import { useId } from "react";
import { fmtDist, type Unit } from "./units.ts";

const METRICS: readonly { value: Metric; label: string }[] = [
  { value: "positions", label: "Positions" },
  { value: "signal", label: "Signal" },
  { value: "rate", label: "Position rate" },
  { value: "messages", label: "Messages" },
  { value: "lowest", label: "Lowest altitude" },
];

const BANDS = [
  { value: "all", label: "All" },
  { value: "0", label: "Below 10k ft" },
  { value: "1", label: "10k–30k" },
  { value: "2", label: "Above 30k" },
] as const;

export interface ChartPrefs {
  metric: Metric;
  band: Band;
  view: PolarView;
  setView: (v: PolarView) => void;
  /** Cells | Sectors, as tabs across the top of the chart card. */
  viewTabs: React.ReactNode;
  /** For the element holding what the tabs switch (everything under them). */
  panelProps: { id: string; role: "tabpanel"; "aria-labelledby": string };
  controls: React.ReactNode;
}

const VIEWS: { value: PolarView; label: string; hint: (unit: Unit) => string }[] = [
  // Cells are stored 10 km deep; said in the chosen unit (5.4 NM, 6.2 mi).
  { value: "cells", label: "Cells", hint: (unit) => `every 5° by ${fmtDist(10, unit, unit === "km" ? 0 : 1)}` },
  { value: "sectors", label: "Sectors", hint: () => "whole areas to watch" },
];

/** Tabs for the chart's two views; arrow keys move between them, as for any tab list. */
function ViewTabs({ view, onChange, unit, idBase }: { view: PolarView; onChange: (v: PolarView) => void; unit: Unit; idBase: string }) {
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const i = VIEWS.findIndex((v) => v.value === view);
    const next = VIEWS[(i + (e.key === "ArrowRight" ? 1 : VIEWS.length - 1)) % VIEWS.length]!;
    onChange(next.value);
    (e.currentTarget.parentElement?.querySelector(`[data-view="${next.value}"]`) as HTMLElement | null)?.focus();
  };
  return (
    <div className="view-tabs" role="tablist" aria-label="Chart view">
      {VIEWS.map((v) => (
        <button
          key={v.value}
          type="button"
          role="tab"
          id={`${idBase}-tab-${v.value}`}
          aria-controls={`${idBase}-panel`}
          data-view={v.value}
          aria-selected={v.value === view}
          tabIndex={v.value === view ? 0 : -1}
          onClick={() => onChange(v.value)}
          onKeyDown={onKey}
        >
          <span className="tab-label">{v.label}</span>
          <span className="tab-hint">{v.hint(unit)}</span>
        </button>
      ))}
    </div>
  );
}

export function useChartPrefs(unit: Unit): ChartPrefs {
  const [metric, setMetric] = usePref<Metric>("metric", "positions", METRICS.map((m) => m.value));
  const [bandPref, setBandPref] = usePref("band", "all", BANDS.map((b) => b.value));
  const [view, setView] = usePref<PolarView>("polarView", "cells", ["cells", "sectors"]);
  // Lowest altitude is already about altitude: no band, and the outlines are for all altitudes.
  const band: Band = bandPref === "all" || metric === "lowest" ? -1 : (Number(bandPref) as Band);
  const idBase = useId();

  const controls = (
    <div className="chart-controls">
      <Select label="Color by" value={metric} onChange={setMetric} options={METRICS} />
      {metric !== "lowest" && <Segmented label="Altitude" value={bandPref} onChange={setBandPref} options={BANDS} />}
      {/* Only positions are kept per altitude band: for the rest, the band picks the outlines. */}
      {metric !== "lowest" && metric !== "positions" && <span className="muted small">Altitude sets the outlines only</span>}
    </div>
  );

  return {
    metric,
    band,
    view,
    setView,
    viewTabs: <ViewTabs view={view} onChange={setView} unit={unit} idBase={idBase} />,
    panelProps: { id: `${idBase}-panel`, role: "tabpanel", "aria-labelledby": `${idBase}-tab-${view}` },
    controls,
  };
}
