import { useCallback, useEffect, useRef, useState } from "react";
import { addMarker, deleteMarker, listMarkers, updateMarker, withStation, type MarkerRecord } from "./api.ts";
import { CATEGORIES, kindName } from "./markerKinds.ts";
import { inApp } from "./navigate.ts";
import { Segmented } from "./Segmented.tsx";
import { Select } from "./Select.tsx";
import { fmtDay, fmtTime, fromLocalInput, toLocalInput } from "./time.ts";


export function compareLink(id: number): string {
  return `/compare?marker=${id}`;
}

export function timelineLink(t: number): string {
  return `/timeline?at=${Math.round(t)}`;
}

function MarkerForm(props: {
  initial?: MarkerRecord;
  submitLabel: string;
  onSubmit: (m: { time: number; kind: string; label: string; notes: string | null }) => Promise<void>;
  onCancel?: () => void;
}) {
  const { initial } = props;
  const auto = initial?.source === "auto";
  const [when, setWhen] = useState<"now" | "at">(initial ? "at" : "now");
  const [at, setAt] = useState(() => toLocalInput(initial?.time ?? Date.now() / 1000));
  const [kind, setKind] = useState(initial?.kind ?? "gain");
  const [label, setLabel] = useState(initial?.label ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const example = CATEGORIES.find((c) => c.value === kind)?.example ?? "";

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const time = when === "now" ? Math.round(Date.now() / 1000) : fromLocalInput(at);
    if (time === null) return setError("Pick a date and time.");
    if (!label.trim()) return setError("Give the marker a label, for example “" + example + "”.");
    setBusy(true);
    setError(null);
    try {
      await props.onSubmit({ time, kind, label: label.trim(), notes: notes.trim() || null });
      if (!initial) {
        setLabel("");
        setNotes("");
        setWhen("now");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const id = initial ? `m${initial.id}` : "new";
  return (
    <form className="marker-form" onSubmit={submit}>
      {!auto && (
        <div className="field">
          <span className="field-label" id={`${id}-when`}>When</span>
          <div className="when" role="radiogroup" aria-labelledby={`${id}-when`}>
            {!initial && (
              <label>
                <input type="radio" name={`${id}-when`} checked={when === "now"} onChange={() => setWhen("now")} /> Now
              </label>
            )}
            <label>
              <input type="radio" name={`${id}-when`} checked={when === "at"} onChange={() => setWhen("at")} /> {initial ? "At" : "Earlier, at"}
            </label>
            <input type="datetime-local" aria-label="Date and time" value={at} disabled={when === "now"} onChange={(e) => setAt(e.target.value)} />
          </div>
        </div>
      )}
      {!auto && (
        <Select className="field" labelClassName="field-label" label="Category" value={kind} onChange={setKind} options={CATEGORIES} />
      )}
      <label className="field grow">
        <span className="field-label">Label</span>
        {/* Editing a marker starts in its label, so keyboard users land in the form that replaced the row. */}
        <input type="text" value={label} maxLength={120} placeholder={example} autoFocus={!!initial} onChange={(e) => setLabel(e.target.value)} />
      </label>
      <label className="field full">
        <span className="field-label">Notes (optional)</span>
        <textarea value={notes} maxLength={2000} rows={2} onChange={(e) => setNotes(e.target.value)} />
      </label>
      <div className="actions full">
        <button type="submit" className="btn primary" disabled={busy}>
          {props.submitLabel}
        </button>
        {props.onCancel && (
          <button type="button" className="btn" onClick={props.onCancel}>
            Cancel
          </button>
        )}
        {error && (
          <span className="error" role="alert">
            {error}
          </span>
        )}
      </div>
    </form>
  );
}

/** For a collapsed run of gain changes: each step, oldest first. */
function GainSteps({ marker }: { marker: MarkerRecord }) {
  const steps = marker.data?.steps as { time: number; db: number }[] | undefined;
  if (marker.kind !== "gain" || marker.source !== "auto" || !steps || steps.length < 2) return null;
  const shown = steps.slice(0, 12);
  return (
    <div className="steps">
      <span className="visually-hidden">Steps: </span>
      {String(marker.data?.fromDb)}
      {shown.map((st) => (
        <span key={st.time}>
          {" → "}
          <span title={fmtTime(st.time)}>{st.db}</span>
        </span>
      ))}
      {steps.length > shown.length && ` … +${steps.length - shown.length} more, ending at ${steps[steps.length - 1]!.db}`}
      <span className="when"> · {fmtTime(steps[0]!.time)} to {fmtTime(steps[steps.length - 1]!.time)}</span>
    </div>
  );
}

type Show = "all" | "manual" | "auto";

export function MarkersPage({ go, locked }: { go: (path: string) => void; locked: boolean }) {
  const [markers, setMarkers] = useState<MarkerRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [show, setShow] = useState<Show>("all");
  const [editing, setEditing] = useState<number | null>(null);
  const [confirming, setConfirming] = useState<number | null>(null);
  const [rowError, setRowError] = useState<{ id: number; message: string } | null>(null);
  // Where keyboard focus goes after a row's buttons are swapped (Edit, Delete, Keep, Save): the
  // button that was used goes away, and focus would otherwise drop to the top of the page.
  const focusNext = useRef<string | null>(null);
  useEffect(() => {
    if (!focusNext.current) return;
    document.getElementById(focusNext.current)?.focus();
    focusNext.current = null;
  });
  const btnId = (id: number, what: string) => `marker-${id}-${what}`;

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const list = await listMarkers(signal);
      if (signal?.aborted) return;
      setMarkers(list);
      setError(null);
    } catch (e) {
      if (signal?.aborted) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    const ctrl = new AbortController();
    void load(ctrl.signal);
    return () => ctrl.abort();
  }, [load]);

  const shown = (markers ?? []).filter((m) => show === "all" || m.source === show);
  let lastDay = "";

  return (
    <div className="markers">
      {/* LOCK_SETTINGS: markers can be read but not added, changed or deleted. */}
      {!locked && (
      <section className="card" aria-labelledby="add-title">
        <h2 id="add-title">Add a marker</h2>
        <p className="subtitle">Gain changes, feed outages, receiver restarts and pauses are marked automatically.</p>
        <MarkerForm
          submitLabel="Add marker"
          onSubmit={async (m) => {
            await addMarker(m);
            await load();
          }}
        />
      </section>
      )}

      <section className="card" aria-labelledby="list-title">
        <div className="list-head">
          <h2 id="list-title" tabIndex={-1}>
            Markers
          </h2>
          <Segmented
            label="Show"
            value={show}
            onChange={setShow}
            options={[
              { value: "all", label: "All" },
              { value: "manual", label: "Yours" },
              { value: "auto", label: "Automatic" },
            ]}
          />
          <span className="spacer" />
          <a className="btn" href={withStation("/api/markers/export.csv")} download>
            Export CSV
          </a>
          <a className="btn" href={withStation("/api/markers/export.json")} download>
            Export JSON
          </a>
        </div>

        {error && <p className="error" role="alert">Can't load markers: {error}</p>}
        {markers && shown.length === 0 && <p className="empty">{markers.length === 0 ? "No markers yet." : "No markers match."}</p>}

        {shown.length > 0 && (
          // Wider than a phone: it scrolls sideways in its card rather than widening the page.
          <div className="table-scroll">
          <table className="marker-table">
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Type</th>
                <th scope="col">Label and notes</th>
                <th scope="col"><span className="visually-hidden">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {shown.map((m) => {
                const day = fmtDay(m.time);
                const dayRow =
                  day !== lastDay ? (
                    <tr key={`d${m.id}`} className="day-row">
                      <th colSpan={4} scope="rowgroup">{day}</th>
                    </tr>
                  ) : null;
                lastDay = day;
                if (editing === m.id && !locked) {
                  return [
                    dayRow,
                    <tr key={m.id} className="editing">
                      <td colSpan={4}>
                        <MarkerForm
                          initial={m}
                          submitLabel="Save"
                          onCancel={() => {
                            focusNext.current = btnId(m.id, "edit");
                            setEditing(null);
                          }}
                          onSubmit={async (v) => {
                            await updateMarker(m.id, m.source === "auto" ? { label: v.label, notes: v.notes } : v);
                            focusNext.current = btnId(m.id, "edit");
                            setEditing(null);
                            await load();
                          }}
                        />
                      </td>
                    </tr>,
                  ];
                }
                return [
                  dayRow,
                  <tr key={m.id}>
                    <td className="time">{fmtTime(m.time)}</td>
                    <td>
                      <span className={`kind ${m.source}`}>{kindName(m.source, m.kind)}</span>
                      <span className="source">{m.source === "auto" ? "automatic" : "yours"}</span>
                    </td>
                    <td>
                      <div className="label">{m.label}</div>
                      {m.notes && <div className="notes">{m.notes}</div>}
                      <GainSteps marker={m} />
                    </td>
                    <td className="row-actions">
                      {confirming === m.id && !locked ? (
                        <>
                          <span>Delete this marker?</span>
                          <button
                            type="button"
                            className="btn danger"
                            onClick={async () => {
                              setRowError(null);
                              try {
                                await deleteMarker(m.id);
                              } catch (e) {
                                setRowError({ id: m.id, message: e instanceof Error ? e.message : String(e) });
                                return;
                              }
                              setConfirming(null);
                              // The row is gone: carry on from the list's heading.
                              focusNext.current = "list-title";
                              await load();
                            }}
                          >
                            Delete
                          </button>
                          <button
                            type="button"
                            className="btn"
                            id={btnId(m.id, "keep")}
                            onClick={() => {
                              setRowError(null);
                              focusNext.current = btnId(m.id, "delete");
                              setConfirming(null);
                            }}
                          >
                            Keep
                          </button>
                          {rowError?.id === m.id && (
                            <span className="inline-error" role="alert">
                              ⚠ Couldn't delete it: {rowError.message}
                            </span>
                          )}
                        </>
                      ) : (
                        <>
                          <a
                            href={timelineLink(m.time)}
                            className="btn"
                            onClick={inApp(go, timelineLink(m.time))}
                          >
                            Show on timeline
                          </a>
                          <a href={compareLink(m.id)} className="btn" onClick={inApp(go, compareLink(m.id))}>
                            Compare before/after
                          </a>
                          {!locked && (
                            <>
                          <button type="button" className="btn" id={btnId(m.id, "edit")} onClick={() => setEditing(m.id)}>
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn"
                            id={btnId(m.id, "delete")}
                            onClick={() => {
                              // Start on Keep: the safe choice if Enter is pressed again.
                              focusNext.current = btnId(m.id, "keep");
                              setConfirming(m.id);
                            }}
                          >
                            Delete
                          </button>
                            </>
                          )}
                        </>
                      )}
                    </td>
                  </tr>,
                ];
              })}
            </tbody>
          </table>
          </div>
        )}
      </section>
    </div>
  );
}
