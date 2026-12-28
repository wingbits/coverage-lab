// The time zone hours and days are counted in. In Docker on Windows or macOS the server only
// sees UTC, so the page offers the browser's zone once, and the Stations page can change it.

import { useState } from "react";
import { setTimeZone, type StationList, type TimeZoneStatus } from "./api.ts";
import { Select } from "./Select.tsx";

const ASKED = "coverage-lab.timeZoneAsked";
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Whether to offer this browser's zone: the server fell back to UTC and nobody chose. */
export function offerBrowserZone(list: StationList): boolean {
  const z = list.timeZone;
  return !list.locked && !list.demo && z.source === "machine" && z.zone === "UTC" && browserZone() !== "UTC" && !localStorage.getItem(ASKED);
}

/** Above every page: use this browser's zone instead of UTC? */
export function TimeZoneNotice(props: { onChanged: () => void }) {
  const zone = browserZone();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  if (hidden) return null;
  const done = () => {
    localStorage.setItem(ASKED, "1");
    setHidden(true);
  };
  return (
    <div className="notice" role="status">
      <p>
        <strong>Hours and days are counted in UTC.</strong> Use this browser's time zone, {zone}?
      </p>
      <button
        type="button"
        className="btn primary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await setTimeZone(zone);
            done();
            props.onChanged();
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        Use {zone}
      </button>
      <button type="button" className="btn" disabled={busy} onClick={done}>
        Keep UTC
      </button>
      {error && (
        <span className="inline-error" role="alert">
          ⚠ {error}
        </span>
      )}
    </div>
  );
}

const SOURCE: Record<TimeZoneStatus["source"], string> = { env: "set by TIME_ZONE", saved: "chosen here", machine: "this machine's" };

/** Stations page, This device: the zone, and changing it. */
export function TimeZoneRow(props: { timeZone: TimeZoneStatus; locked: boolean; onChanged: () => void }) {
  const { zone, source } = props.timeZone;
  const [editing, setEditing] = useState(false);
  const [pick, setPick] = useState(zone);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canChange = !props.locked && source !== "env";

  if (!editing) {
    return (
      <p className="time-zone-row">
        Hours and days are counted in <strong>{zone}</strong> <span className="muted">({SOURCE[source]})</span>
        {canChange && (
          <button
            type="button"
            className="btn small"
            onClick={() => {
              setPick(zone);
              setEditing(true);
            }}
          >
            Change
          </button>
        )}
      </p>
    );
  }

  const zones = Intl.supportedValuesOf("timeZone");
  if (!zones.includes(pick)) zones.unshift(pick);
  const here = browserZone();
  return (
    <div className="time-zone-row">
      <Select label="Time zone" className="sel" value={pick} onChange={setPick} options={zones.map((z) => ({ value: z, label: z === here ? `${z} (this browser)` : z }))} />
      <button
        type="button"
        className="btn primary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await setTimeZone(pick);
            localStorage.setItem(ASKED, "1");
            setEditing(false);
            props.onChanged();
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        Save
      </button>
      <button type="button" className="btn" disabled={busy} onClick={() => setEditing(false)}>
        Cancel
      </button>
      <p className="muted small">From now on: the hour and day so far are kept as they were counted.</p>
      {error && (
        <p className="inline-error" role="alert">
          ⚠ {error}
        </p>
      )}
    </div>
  );
}
