// Settings you choose once, behind a button in the header: units, theme, whether the
// charts' distance scale stays steady, and whether the Timeline shows automatic gain markers.

import { useEffect, useId, useRef, useState } from "react";
import { Segmented } from "./Segmented.tsx";
import type { Unit } from "./units.ts";

export type Theme = "system" | "light" | "dark";
/** Whether the Timeline shows automatic gain markers (the user's own markers always show). */
export type GainMarkers = "show" | "hide";
/** The distance scale of the Live and Timeline charts: steady while scrubbing or as data comes in, or fitted to each. */
export type DistScale = "steady" | "fit";

export function SettingsMenu(props: {
  unit: Unit;
  onUnit: (u: Unit) => void;
  theme: Theme;
  onTheme: (t: Theme) => void;
  scale: DistScale;
  onScale: (s: DistScale) => void;
  gainMarkers: GainMarkers;
  onGainMarkers: (g: GainMarkers) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        button.current?.focus();
      }
    };
    // Tabbing out of the panel closes it, as clicking outside does.
    const onFocus = (e: FocusEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    document.addEventListener("focusin", onFocus);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("focusin", onFocus);
    };
  }, [open]);

  return (
    <div className="settings" ref={wrap}>
      <button
        ref={button}
        type="button"
        className="btn icon"
        aria-expanded={open}
        aria-controls={id}
        aria-label="Settings"
        title="Settings"
        onClick={() => setOpen((o) => !o)}
      >
        <GearIcon />
      </button>
      {open && (
        <div className="settings-panel" id={id} role="group" aria-label="Settings">
          <Segmented
            label="Units"
            value={props.unit}
            onChange={props.onUnit}
            options={[
              { value: "km", label: "km" },
              { value: "nm", label: "NM" },
              { value: "mi", label: "mi" },
            ]}
          />
          <Segmented
            label="Theme"
            value={props.theme}
            onChange={props.onTheme}
            options={[
              { value: "dark", label: "Dark" },
              { value: "light", label: "Light" },
              { value: "system", label: "Auto" },
            ]}
          />
          <Segmented
            label="Distance scale"
            title="Steady: the charts keep one scale while you scrub the Timeline or as Live updates, so they can be compared by eye. Fit: each chart fits its own data. Compare always puts both charts on one scale."
            value={props.scale}
            onChange={props.onScale}
            options={[
              { value: "steady", label: "Steady" },
              { value: "fit", label: "Fit" },
            ]}
          />
          <Segmented
            label="Auto-gain markers"
            title="The gain changes the collector marks by itself, on the Timeline. Your own markers always show, and the Markers page lists everything."
            value={props.gainMarkers}
            onChange={props.onGainMarkers}
            options={[
              { value: "show", label: "Show" },
              { value: "hide", label: "Hide" },
            ]}
          />
          <p className="settings-version">Version {__APP_VERSION__}</p>
        </div>
      )}
    </div>
  );
}

function GearIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}
