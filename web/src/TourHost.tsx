// When the tour runs. On a first run with the demo stations, it's offered once; finished or skipped,
// the owner is asked whether to remove the demo and connect their own receiver. A page's "?" button
// runs that page's own short tour.

import { useCallback, useEffect, useMemo, useState } from "react";
import { removeDemo, type StationList } from "./api.ts";
import { demoTour, pageTour, Tour, TourDialog, type TourCtx, type TourPage } from "./Tour.tsx";

const OFFERED = "coverage-lab.tourOffered";

/** What's asked for: the full tour, or one page's. */
export type TourRequest = { kind: "demo" } | { kind: "page"; page: TourPage };

export function TourHost(props: {
  list: StationList;
  page: TourPage;
  go: (path: string) => void;
  choose: (id: string) => void;
  reload: () => void;
  request: TourRequest | null;
  onRequestDone: () => void;
}) {
  const { list, page, go, choose, reload, request, onRequestDone } = props;
  const demoAddress = (key: string) => list.stations.find((s) => s.demo && s.feeds.some((f) => f.address === `demo:${key}`)) ?? null;
  const roof = demoAddress("roof");
  const testBed = demoAddress("test-bed");
  const hasDemo = list.stations.some((s) => s.demo);
  const [running, setRunning] = useState<TourRequest | null>(null);
  const [ask, setAsk] = useState<"offer" | "after" | null>(null);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Offered once, the first time the demo stations are there.
  useEffect(() => {
    if (hasDemo && page !== "stations" && !running && !ask && !localStorage.getItem(OFFERED)) setAsk("offer");
  }, [hasDemo, page, running, ask]);

  useEffect(() => {
    if (request) {
      setAsk(null);
      setRunning(request);
      onRequestDone();
    }
  }, [request, onRequestDone]);

  // A page's tour covers what's on the page now (it's already loaded when "?" is clicked).
  const steps = useMemo(
    () => (running?.kind === "demo" ? demoTour() : running ? pageTour(running.page).filter((st) => !st.target || document.querySelector(st.target)) : []),
    [running],
  );
  const ctx: TourCtx = { go, choose, roof, testBed };

  const onEnd = useCallback(() => {
    const full = running?.kind === "demo";
    setRunning(null);
    if (full) setAsk("after");
  }, [running]);

  const offered = () => localStorage.setItem(OFFERED, "1");

  if (running) return <Tour steps={steps} ctx={ctx} strict={running.kind === "demo"} onEnd={onEnd} />;

  if (ask === "offer") {
    const skip = () => {
      offered();
      setAsk(hasDemo && !list.locked ? "after" : null);
    };
    return (
      <TourDialog
        title="Welcome to Coverage Lab"
        onClose={skip}
        buttons={
          <>
            <button type="button" className="btn" onClick={skip}>
              Skip
            </button>
            <span className="spacer" />
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                offered();
                setAsk(null);
                setRunning({ kind: "demo" });
              }}
            >
              Take the tour
            </button>
          </>
        }
      >
        <p>Two demo stations with 8 days of made-up data are set up, so there's something to look at before you connect your own receiver.</p>
        <p>A short tour shows what each page is for, using them as the example.</p>
      </TourDialog>
    );
  }

  if (ask === "after" && hasDemo && !list.locked) {
    const others = list.stations.some((s) => !s.demo);
    const remove = async () => {
      setRemoving(true);
      setError(null);
      try {
        await removeDemo();
        setAsk(null);
        reload();
        go(others ? "/stations" : "/");
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setRemoving(false);
      }
    };
    return (
      <TourDialog
        title="Ready for your own receiver?"
        onClose={() => setAsk(null)}
        buttons={
          <>
            <button type="button" className="btn" onClick={() => setAsk(null)} disabled={removing}>
              Keep the demo
            </button>
            <span className="spacer" />
            <button type="button" className="btn primary" onClick={remove} disabled={removing}>
              Remove the demo
            </button>
          </>
        }
      >
        <p>Remove the demo stations and their data{others ? "" : ", then connect your receiver"}.</p>
        <p className="muted small">The Stations page can add the demo back, and the ? button at the top gives a tour of any page.</p>
        {error && (
          <p className="inline-error" role="alert">
            ⚠ {error}
          </p>
        )}
      </TourDialog>
    );
  }
  return null;
}
