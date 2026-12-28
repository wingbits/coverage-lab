// The demo stations on the page: their progress while being made, the notice above every page while
// one is on show, and removing them (which leaves the page as a new install has it).

import { useEffect, useRef, useState } from "react";
import { addDemo, fetchDemo, removeDemo, type DemoStatus } from "./api.ts";

/** While they're being made: a bar, asked twice a second. No time left: the pace isn't steady enough to tell it. */
export function DemoProgress(props: { demo: DemoStatus; onDone?: () => void }) {
  const [progress, setProgress] = useState(props.demo.progress);
  const onDone = useRef(props.onDone);
  onDone.current = props.onDone;
  useEffect(() => {
    let stop = false;
    const ask = async () => {
      if (stop) return;
      try {
        const d = await fetchDemo();
        if (stop) return;
        if (!d) {
          setProgress(1);
          onDone.current?.();
          return;
        }
        setProgress(d.progress);
      } catch {
        // Asked again in a moment.
      }
      if (!stop) setTimeout(ask, 500);
    };
    void ask();
    return () => {
      stop = true;
    };
  }, []);
  const pct = Math.round(progress * 100);
  return (
    <div className="demo-progress">
      <div className="demo-progress-label">
        <span>Making the demo stations</span>
        <span className="muted">
          {pct}%
        </span>
      </div>
      <div className="demo-progress-track" role="progressbar" aria-label="Making the demo stations" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <div className="demo-progress-fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** "Remove demo stations", asking first. */
export function RemoveDemo(props: { onRemoved: () => void; label?: string }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  if (!confirming) {
    return (
      <button type="button" className="btn" ref={openRef} onClick={() => setConfirming(true)}>
        {props.label ?? "Remove demo stations"}
      </button>
    );
  }
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await removeDemo();
      props.onRemoved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  return (
    <span className="confirm-inline" role="group" aria-label="Remove the demo stations">
      <span>Remove both demo stations and their data?</span>
      <button type="button" className="btn primary" disabled={busy} onClick={remove} autoFocus>
        Remove
      </button>
      <button
        type="button"
        className="btn"
        disabled={busy}
        onClick={() => {
          setConfirming(false);
          requestAnimationFrame(() => openRef.current?.focus());
        }}
      >
        Keep
      </button>
      {error && (
        <span className="inline-error" role="alert">
          ⚠ {error}
        </span>
      )}
    </span>
  );
}

/** Above every page while a demo station is on show. */
/** The demo banner: what the demo is on Live, only that it's made up elsewhere. */
export function DemoNotice(props: { locked: boolean; full: boolean; onRemoved: () => void; onTour: () => void }) {
  return (
    <div className="notice demo-notice" role="status">
      <p>
        <strong>Demo station</strong>: made-up data
        {props.full ? (
          <>
            , recorded as a real station's would be. Two receivers share one roof: the main one, low among trees and houses, and a test bed beside it whose
            mast was raised. Compare them, or look for the mast marker on the test bed.
          </>
        ) : (
          "."
        )}
      </p>
      <button type="button" className="btn" onClick={props.onTour}>
        Take the tour
      </button>
      {!props.locked && <RemoveDemo onRemoved={props.onRemoved} />}
    </div>
  );
}

/** Stations page: add the demo stations back. */
export function AddDemo(props: { onAdded: () => void }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        className="btn"
        onClick={async () => {
          setError(null);
          try {
            await addDemo();
            props.onAdded();
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          }
        }}
      >
        Add demo stations
      </button>
      {error && (
        <span className="inline-error" role="alert">
          ⚠ {error}
        </span>
      )}
    </>
  );
}
