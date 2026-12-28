// The guided tour: one step at a time, the part of the page it's about lit and outlined and the rest
// dimmed, with a card saying what it's for. The full tour walks the demo stations through every page
// (offered on a first run); each page's "?" button gives a short tour of that page alone. Our own
// small component: the page loads nothing from the internet, and a library would be more than this.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { listMarkers, type StationRow } from "./api.ts";

export type TourPage = "live" | "timeline" | "compare" | "markers" | "stations";

export interface TourCtx {
  go: (path: string) => void;
  choose: (stationId: string) => void;
  /** The demo stations, when they're there. */
  roof: StationRow | null;
  testBed: StationRow | null;
}

export interface Step {
  /** CSS selector of what the step is about; none: a card in the middle. */
  target?: string;
  title: string;
  body: ReactNode;
  /** Get the page ready first: go to it, choose a station. Returns once done. */
  enter?: (c: TourCtx) => void | Promise<void>;
}

const sel = (id: string) => `section[aria-labelledby="${id}"]`;
const POLAR_LIVE = sel("polar-title");

/** The full tour, on the demo stations. */
export function demoTour(): Step[] {
  const onRoof = (path: string) => (c: TourCtx) => {
    if (c.roof) c.choose(c.roof.id);
    c.go(path);
  };
  return [
    {
      enter: onRoof("/"),
      target: ".station-pick",
      title: "Two demo stations on one roof",
      body: (
        <>
          <p>
            <b>Roof</b> is the station as installed: its antenna is 5 m up, among trees and houses. <b>Test bed</b> sits beside it with the same
            hardware, and two days ago its mast went up to 10 m.
          </p>
          <p>That's a good way to try a change: run a second receiver next to your working one, and compare the two. Switch between them here.</p>
        </>
      ),
    },
    { target: ".tiles", title: "Live", body: <p>What the receiver hears right now, refreshed every few seconds.</p> },
    {
      target: POLAR_LIVE,
      title: "Coverage around the station",
      body: (
        <p>
          Each cell is 5° by 10 km, colored by how many positions came from there. The orange line is the 99.5% reach: how far out it hears in each
          direction, leaving out the odd far-off position. Dots are aircraft in view now.
        </p>
      ),
    },
    {
      target: `${POLAR_LIVE} .chart-controls`,
      title: "What the colors show",
      body: <p>Color by signal, position rate, messages or lowest altitude heard. Lowest altitude shows where low aircraft get through: that's what raising an antenna changes.</p>,
    },
    {
      enter: (c) => c.go("/timeline"),
      target: ".strip-card",
      title: "Timeline",
      body: (
        <p>
          Everything recorded, in 10-minute blocks. Drag on it to choose a window: every chart below shows that window. Markers along the top note
          changes; gain changes are added by themselves.
        </p>
      ),
    },
    { target: ".strip-tools .seg", title: "Window length", body: <p>A preset length, or drag your own on the timeline: its length shows here either way.</p> },
    {
      target: sel("alt-title"),
      title: "How low it hears",
      body: (
        <p>
          Farther aircraft have to be higher to be heard. The chart's orange line is the lowest altitude heard at each distance: trees, roofs and hills
          push it up, and a higher or clearer antenna brings it down. 3D shows the same for every 5° cell, to turn around.
        </p>
      ),
    },
    {
      enter: (c) => {
        if (c.testBed) c.choose(c.testBed.id);
        c.go(`/compare?mode=stations${c.roof ? `&b=${c.roof.id}` : ""}`);
      },
      target: ".cmp-mode",
      title: "Compare",
      body: <p>Two ways to judge a change: one station before and after it, or two stations over the same time.</p>,
    },
    {
      target: sel("pair-polar"),
      title: "Test bed against Roof",
      body: <p>Same time, same sky, different mounts. The test bed's antenna clears the trees and houses, so it hears more low aircraft and reaches farther in most directions.</p>,
    },
    {
      target: sel("pair-alt"),
      title: "Where the difference is",
      body: <p>Low down. High aircraft clear the obstacles from either antenna; the gap is in the lower rows, where the test bed's line sits lower.</p>,
    },
    {
      enter: async (c) => {
        if (!c.testBed) return c.go("/compare");
        c.choose(c.testBed.id);
        const feed = c.testBed.feeds[0];
        const markers = feed ? await listMarkers(undefined, { station: c.testBed.id, feed: feed.type }).catch(() => []) : [];
        const mast = markers.find((m) => m.kind === "antenna");
        c.go(mast ? `/compare?marker=${mast.id}` : "/compare");
      },
      target: sel("cmp-title"),
      title: "Before and after a change",
      body: (
        <p>
          The test bed alone, before and after its mast went up. Before is the same time of day, a day earlier, so the traffic is alike. Reference
          is a day before that: compared with Before, it shows how much changes when nothing was done.
        </p>
      ),
    },
    {
      target: sel("cmp-changed"),
      title: "What changed",
      body: <p>Each measure before and after, with a verdict where there's enough traffic to tell a real change from a busy day.</p>,
    },
    {
      enter: (c) => c.go("/markers"),
      target: sel("list-title"),
      title: "Markers",
      body: <p>Note each change you make: antenna, cable, gain, a move. Compare starts from a marker. The mast marker was added by hand; gain markers are added by themselves.</p>,
    },
    {
      enter: (c) => c.go("/stations"),
      target: sel("stations-title"),
      title: "Stations",
      body: <p>Add your own receivers here: the address of any readsb or dump1090 on your network. Each records on its own, and can be paused or removed here.</p>,
    },
  ];
}

/** Each page's own short tour, for any station. Steps whose part of the page isn't there are left out. */
export function pageTour(page: TourPage): Step[] {
  const pages: Record<TourPage, Step[]> = {
    live: [
      { target: ".tiles", title: "Live", body: <p>What the receiver hears right now, refreshed every few seconds.</p> },
      {
        target: POLAR_LIVE,
        title: "Coverage around the station",
        body: <p>Each cell is 5° by 10 km, colored by how many positions came from there. The orange line is the 99.5% reach in each direction. Dots are aircraft in view now.</p>,
      },
      { target: `${POLAR_LIVE} .chart-controls`, title: "What the colors show", body: <p>Color by signal, position rate, messages or lowest altitude heard, and pick which altitudes the reach line covers.</p> },
    ],
    timeline: [
      { target: ".strip-card", title: "Timeline", body: <p>Everything recorded, in 10-minute blocks. Drag on it to choose a window: every chart below shows that window. Markers note changes.</p> },
      { target: ".strip-tools .seg", title: "Window length", body: <p>A preset length, or drag your own on the timeline: its length shows here either way.</p> },
      { target: sel("tl-title"), title: "Coverage in the window", body: <p>The same chart as Live, for the window chosen above. Sectors adds whole areas to watch as you scrub.</p> },
      { target: sel("alt-title"), title: "How low it hears", body: <p>The lowest altitude heard at each distance. Trees, roofs and hills push it up; a higher or clearer antenna brings it down. 3D shows it for every 5° cell.</p> },
      { target: sel("stats-title"), title: "Receiver over time", body: <p>Gain, signal, noise and strong signals, from the receiver's own stats, over the same span as the timeline.</p> },
    ],
    compare: [
      { target: ".cmp-mode", title: "Compare", body: <p>One station before and after a change, or two stations over the same time.</p> },
      { target: sel("cmp-title"), title: "Before and after", body: <p>Start from a marker, or a time. Before is a day earlier by default, so the traffic is alike. Reference, a day before that, shows how much changes when nothing was done.</p> },
      { target: sel("cmp-changed"), title: "What changed", body: <p>Each measure before and after, with a verdict where there's enough traffic to tell.</p> },
      { target: sel("pair-title"), title: "Two stations", body: <p>Pick the other station and a length of time: both are shown over exactly the same window. Results are about the station on show; Swap turns them round.</p> },
      { target: sel("pair-polar"), title: "Side by side", body: <p>Each station's coverage, with the other's reach drawn over it.</p> },
    ],
    markers: [
      { target: sel("add-title"), title: "Add a marker", body: <p>Note each change you make: antenna, cable, gain, a move. Compare starts from a marker.</p> },
      { target: sel("list-title"), title: "Markers", body: <p>All of this station's markers. Gain changes are added by themselves; they can be hidden in the settings.</p> },
    ],
    stations: [
      { target: sel("stations-title"), title: "Stations", body: <p>Your receivers: add one by its address on your network, pause it, or remove it and its data.</p> },
      { target: sel("system-title"), title: "This device", body: <p>How much room the data takes now, and at its limits, on the drive it's on.</p> },
    ],
  };
  return pages[page];
}

/** Wait for an element to be on the page and laid out, for up to `ms`. */
async function waitFor(selector: string, ms: number): Promise<HTMLElement | null> {
  const end = performance.now() + ms;
  for (;;) {
    const el = document.querySelector<HTMLElement>(selector);
    if (el && el.getBoundingClientRect().height > 0) return el;
    if (performance.now() > end) return null;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Wait until an element stops moving (charts above it still loading push it down), up to 3 s. */
async function settled(el: HTMLElement): Promise<void> {
  let last = NaN;
  let still = 0;
  const end = performance.now() + 3000;
  while (still < 3 && performance.now() < end) {
    await new Promise((r) => setTimeout(r, 100));
    const top = el.getBoundingClientRect().top + scrollY;
    still = top === last ? still + 1 : 0;
    last = top;
  }
}

/** How far down the page's pinned bars reach: the header, and the Timeline strip, where they pin (not on a phone). */
function pinnedHeight(target: HTMLElement): number {
  const pins = (el: HTMLElement | null) => el !== null && getComputedStyle(el).position === "sticky";
  const header = document.querySelector<HTMLElement>("header.top");
  const strip = document.querySelector<HTMLElement>(".strip-card");
  return (pins(header) ? header!.offsetHeight : 0) + (pins(strip) && !strip!.contains(target) ? strip!.offsetHeight + 8 : 0);
}

/** Where a step is shown: the page (with its link) and the station on show. */
const shownAt = () => `${location.pathname}${location.search}|${localStorage.getItem("coverage-lab.station") ?? ""}`;

const PAD = 6;
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Runs a tour. `strict`: a step whose target doesn't come is shown as a card in the middle (the full
 * tour); otherwise it's left out (a page's tour, where a part may not be there for this station).
 */
export function Tour(props: { steps: Step[]; ctx: TourCtx; strict: boolean; onEnd: (finished: boolean) => void }) {
  const { steps, ctx, strict, onEnd } = props;
  const [i, setI] = useState(0);
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [ready, setReady] = useState(false);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const dir = useRef(1);
  // Where each step was shown, so Back can return to it when it's on another page or station.
  const places = useRef(new Map<number, string>());
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const step = steps[i];

  // Enter the step: get the page ready, find what it's about, bring it into view.
  useEffect(() => {
    if (!step) return;
    let gone = false;
    setReady(false);
    (async () => {
      const place = places.current.get(i);
      if (place === undefined) await step.enter?.(ctxRef.current);
      else if (place !== shownAt()) {
        // Shown before, on a page or station since left (Back): open it again, with the step that
        // opened it (this one, or the one before that a step on the same page relies on).
        let j = i;
        while (j > 0 && !steps[j]!.enter) j--;
        await steps[j]!.enter?.(ctxRef.current);
      }
      const found = step.target ? await waitFor(step.target, strict ? 5000 : 1500) : null;
      if (gone) return;
      if (step.target && !found && !strict) {
        // Not on the page for this station: on to the next (or back to the previous).
        const next = i + dir.current;
        if (next < 0 || next >= steps.length) onEnd(next >= steps.length);
        else setI(next);
        return;
      }
      if (found) {
        await settled(found);
        if (gone) return;
        const top = found.getBoundingClientRect().top + scrollY - pinnedHeight(found) - 12;
        scrollTo({ top: Math.max(0, top), behavior: reducedMotion() ? "auto" : "smooth" });
      }
      places.current.set(i, shownAt());
      setEl(found);
      setReady(true);
    })();
    return () => {
      gone = true;
    };
  }, [step, i, steps.length, strict, onEnd]);

  // Follow the target as the page scrolls, resizes or redraws.
  useEffect(() => {
    if (!el) {
      setRect(null);
      return;
    }
    let raf = 0;
    const tick = () => {
      setRect((old) => {
        const r = el.getBoundingClientRect();
        return old && old.top === r.top && old.left === r.left && old.width === r.width && old.height === r.height ? old : r;
      });
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [el]);

  useEffect(() => {
    if (ready) titleRef.current?.focus({ preventScroll: true });
  }, [ready, i]);

  const next = useCallback(() => {
    dir.current = 1;
    if (i + 1 >= steps.length) onEnd(true);
    else setI(i + 1);
  }, [i, steps.length, onEnd]);
  const back = useCallback(() => {
    dir.current = -1;
    if (i > 0) setI(i - 1);
  }, [i]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onEnd(false);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      next();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      back();
    } else if (e.key === "Tab") {
      // Keep the keyboard in the card while the tour is on.
      const f = cardRef.current?.querySelectorAll<HTMLElement>("button, [tabindex='-1']");
      if (!f || f.length === 0) return;
      const first = f[0]!;
      const last = f[f.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  if (!step) return null;
  return (
    <div className="tour" onKeyDown={onKey}>
      {/* Clicks on the dimmed page do nothing while the tour is on. */}
      <div className="tour-block" />
      {rect && ready ? (
        <div
          className="tour-spot"
          style={{ left: rect.left - PAD, top: rect.top - PAD, width: rect.width + 2 * PAD, height: rect.height + 2 * PAD }}
          aria-hidden="true"
        />
      ) : (
        <div className="tour-dim" aria-hidden="true" />
      )}
      <TourCard ref={cardRef} rect={ready ? rect : null}>
        <div role="dialog" aria-modal="true" aria-labelledby="tour-title" aria-describedby="tour-body">
          <p className="tour-count">
            {i + 1} of {steps.length}
          </p>
          <h2 id="tour-title" ref={titleRef} tabIndex={-1}>
            {step.title}
          </h2>
          <div id="tour-body">{step.body}</div>
          <div className="tour-buttons">
            <button type="button" className="btn" onClick={() => onEnd(false)}>
              {i + 1 >= steps.length ? "Close" : "Skip tour"}
            </button>
            <span className="spacer" />
            {i > 0 && (
              <button type="button" className="btn" onClick={back}>
                Back
              </button>
            )}
            <button type="button" className="btn primary" onClick={next}>
              {i + 1 >= steps.length ? "Done" : "Next"}
            </button>
          </div>
        </div>
      </TourCard>
    </div>
  );
}

/** The card: below what it's about if it fits, else above, else in the bottom corner over it. */
function TourCard(props: { rect: DOMRect | null; children: ReactNode; ref: React.Ref<HTMLDivElement> }) {
  const own = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const { rect } = props;
  // After every render (the card's height follows its text), but only set when it moves.
  useLayoutEffect(() => {
    const card = own.current;
    if (!card) return;
    const vw = innerWidth;
    const vh = innerHeight;
    const w = card.offsetWidth;
    const h = card.offsetHeight;
    let next: { left: number; top: number };
    if (!rect) next = { left: Math.max(12, (vw - w) / 2), top: Math.max(12, (vh - h) / 2) };
    else {
      const left = Math.min(Math.max(12, rect.left), vw - w - 12);
      const header = document.querySelector<HTMLElement>("header.top")?.offsetHeight ?? 0;
      if (rect.bottom + PAD + 12 + h < vh) next = { left, top: rect.bottom + PAD + 12 };
      else if (rect.top - PAD - 12 - h > header) next = { left, top: rect.top - PAD - 12 - h };
      else next = { left: vw - w - 16, top: vh - h - 16 };
    }
    // Always on screen, so its buttons can be reached.
    next = { left: Math.round(next.left), top: Math.round(Math.min(Math.max(12, next.top), vh - h - 12)) };
    setPos((old) => (old && old.left === next.left && old.top === next.top ? old : next));
  });
  return (
    <div
      className="tour-card"
      style={pos ?? { visibility: "hidden" }}
      ref={(node) => {
        own.current = node;
        if (typeof props.ref === "function") props.ref(node);
        else if (props.ref) (props.ref as React.RefObject<HTMLDivElement | null>).current = node;
      }}
    >
      {props.children}
    </div>
  );
}

/** A card in the middle of the dimmed page, for the offer before the tour and the question after it. */
export function TourDialog(props: { title: string; children: ReactNode; buttons: ReactNode; onClose: () => void }) {
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => titleRef.current?.focus(), []);
  return (
    <div
      className="tour"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          props.onClose();
        }
      }}
    >
      <div className="tour-block" />
      <div className="tour-dim" aria-hidden="true" />
      <div className="tour-card tour-center" role="dialog" aria-modal="true" aria-labelledby="tour-dialog-title">
        <h2 id="tour-dialog-title" ref={titleRef} tabIndex={-1}>
          {props.title}
        </h2>
        {props.children}
        <div className="tour-buttons">{props.buttons}</div>
      </div>
    </div>
  );
}
