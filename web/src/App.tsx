import { DemoNotice } from "./Demo.tsx";
import { offerBrowserZone, TimeZoneNotice } from "./TimeZone.tsx";
import { TourHost, type TourRequest } from "./TourHost.tsx";
import { useCallback, useEffect, useRef, useState, useLayoutEffect } from "react";
import { fetchStations, resumeFeed, setStation, type DiskGuardStatus, type FeedRow, type FeedType, type StationList, type StationRow } from "./api.ts";
import { FEED_TYPE_LABEL } from "../../src/stations/feed-types.ts";
import { ComparePage } from "./ComparePage.tsx";
import { LivePage } from "./LivePage.tsx";
import { MarkersPage } from "./MarkersPage.tsx";
import { inApp } from "./navigate.ts";
import { Select } from "./Select.tsx";
import { FirstRun, fmtBytes, formatWord, StationsPage } from "./StationsPage.tsx";
import { TimelinePage } from "./TimelinePage.tsx";
import { SettingsMenu, type DistScale, type GainMarkers, type Theme } from "./SettingsMenu.tsx";
import { fmtSince } from "./time.ts";
import { usePoll } from "./usePoll.ts";
import { usePref } from "./usePref.ts";
import { useHeaderHeight, useStuck } from "./useStuck.ts";
import type { Unit } from "./units.ts";
import { WingbitsLogo } from "./WingbitsLogo.tsx";

function useTheme(theme: Theme): string {
  const [systemDark, setSystemDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const on = () => setSystemDark(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  // A layout effect, so the page's colors change before any chart's effect redraws with them
  // (children's effects run before their parent's).
  useLayoutEffect(() => {
    if (theme === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  }, [theme]);
  return theme === "system" ? (systemDark ? "dark" : "light") : theme;
}

function FeedHealth({ feed: f, error }: { feed: FeedRow | null; error: string | null }) {
  if (error) return <span className="feed down"><i className="dot" />Collector not responding</span>;
  if (!f) return null;
  if (f.state === "paused") return <span className="feed paused"><i className="dot" />Paused</span>;
  if (f.state === "connecting") return <span className="feed paused"><i className="dot" />Connecting…</span>;
  if (f.state === "searching") return <span className="feed down" title={f.search?.message}><i className="dot" />Receiver not found</span>;
  if (f.feed.ok) return <span className="feed ok"><i className="dot" />Feed OK</span>;
  if (!f.feed.failingSince) return <span className="feed paused"><i className="dot" />Connecting…</span>;
  const since = f.feed.failingSince ? fmtSince(f.feed.failingSince) : "";
  return (
    <span className="feed down" title={f.feed.reason}>
      <i className="dot" />Feed down since {since}
    </span>
  );
}

const STATION_REFRESH_MS = 5000;

/** The station list, refreshed every few seconds (not while the tab is hidden). */
function useStations(): { list: StationList | null; error: string | null; reload: () => void } {
  const { data, error, reload: now } = usePoll(fetchStations, STATION_REFRESH_MS, []);
  // Once now, and again a moment later: a station just added or resumed has its first poll by then.
  const reload = useCallback(() => {
    now();
    window.setTimeout(now, 1500);
  }, [now]);
  return { list: data, error, reload };
}

/** A station's feeds that have something to show: one whose data can't be opened is on the Stations page only. */
export function viewableFeeds(s: StationRow): FeedRow[] {
  return s.feeds.filter((f) => f.state !== "broken");
}

/** "Roof", or "Roof ADS-B" when the station has more than one feed. */
export function feedName(s: StationRow, f: FeedRow): string {
  return s.feeds.length > 1 ? `${s.name} ${FEED_TYPE_LABEL[f.type]}` : s.name;
}

function useChosenStation(list: StationList | null) {
  const [chosen, setChosen] = useState<string | null>(() => localStorage.getItem("coverage-lab.station"));
  const [chosenFeed, setChosenFeed] = useState<string | null>(() => localStorage.getItem("coverage-lab.feed"));
  const choose = useCallback((id: string) => {
    setChosen(id);
    localStorage.setItem("coverage-lab.station", id);
  }, []);
  const chooseFeed = useCallback((type: string) => {
    setChosenFeed(type);
    localStorage.setItem("coverage-lab.feed", type);
  }, []);
  const viewable = list?.stations.filter((s) => viewableFeeds(s).length > 0) ?? [];
  const station = viewable.find((s) => s.id === chosen) ?? viewable[0] ?? null;
  // The same type on every station, when it has one: switching stations keeps showing ADS-B, say.
  const feeds = station ? viewableFeeds(station) : [];
  const feed = feeds.find((f) => f.type === chosenFeed) ?? feeds[0] ?? null;
  return { station, feed, viewable, choose, chooseFeed };
}

/** Shown above every page, the Stations page too, while the data drive is too full to save history. */
function DiskNotice(props: { saving: DiskGuardStatus; page: string; go: (path: string) => void }) {
  const s = props.saving;
  return (
    <div className="notice" role="alert">
      <p>
        <strong>History isn't being saved</strong>
        {s.since ? ` since ${fmtSince(s.since)}` : ""}: the drive holding the data has only {fmtBytes(s.freeBytes)} free. Coverage Lab stops below{" "}
        {fmtBytes(s.floorBytes)} so the station's own software never runs out of room, and starts again by itself at {fmtBytes(s.resumeBytes)}. Live
        still works, and nothing has been deleted.
      </p>
      {props.page !== "stations" && (
        <button type="button" className="btn" onClick={() => props.go("/stations")}>
          See disk use
        </button>
      )}
    </div>
  );
}

/** Shown above every page while the feed on show isn't recording. */
function StationNotice(props: { station: StationRow; feed: FeedRow; locked: boolean; onChanged: () => void; go: (path: string) => void }) {
  const { feed: s } = props;
  const name = feedName(props.station, s);
  const [busy, setBusy] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  if (s.saveError) {
    return (
      <div className="notice" role="alert">
        <p>
          <strong>{name}'s history can't be saved</strong> since {fmtSince(s.saveError.since)}: {s.saveError.message}. What's recorded meanwhile is
          kept in memory and saving is tried again every 30 s. Live still works.
        </p>
      </div>
    );
  }
  if (s.state === "paused") {
    return (
      <div className="notice" role="status">
        <p>
          <strong>Recording is paused</strong> for {name}
          {s.pausedAt ? ` since ${fmtSince(s.pausedAt)}` : ""}: nothing new is recorded until it's resumed.
        </p>
        {resumeError && (
          <p className="inline-error" role="alert">
            ⚠ Couldn't resume: {resumeError}
          </p>
        )}
        {!props.locked && (
          <button
            type="button"
            className="btn primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setResumeError(null);
              try {
                await resumeFeed(props.station.id, s.type);
              } catch (e) {
                setResumeError(e instanceof Error ? e.message : String(e));
              } finally {
                setBusy(false);
                props.onChanged();
              }
            }}
          >
            Resume
          </button>
        )}
      </div>
    );
  }
  if (s.state === "searching") {
    return (
      <div className="notice" role="status">
        <p>
          <strong>Looking for {name}'s receiver</strong> at <code>{s.address}</code>
          {s.search ? `: ${s.search.message}` : ""}. It keeps trying.
        </p>
        <button type="button" className="btn" onClick={() => props.go("/stations")}>
          Check the address
        </button>
      </div>
    );
  }
  return null;
}

type Page = "live" | "timeline" | "compare" | "markers" | "stations";

const PAGES: { page: Page; path: string; label: string }[] = [
  { page: "live", path: "/", label: "Live" },
  { page: "timeline", path: "/timeline", label: "Timeline" },
  { page: "compare", path: "/compare", label: "Compare" },
  { page: "markers", path: "/markers", label: "Markers" },
  { page: "stations", path: "/stations", label: "Stations" },
];

function pageOf(path: string): Page {
  if (path.startsWith("/timeline")) return "timeline";
  if (path.startsWith("/compare")) return "compare";
  if (path.startsWith("/markers")) return "markers";
  if (path.startsWith("/stations")) return "stations";
  return "live";
}

/** Path-based pages without a router library: the server serves index.html for any path. */
function usePage(): [Page, (path: string) => void, number] {
  const [page, setPage] = useState<Page>(() => pageOf(location.pathname));
  // Bumped on every navigation, so a page can re-read its URL (e.g. /timeline?at=...).
  const [nav, setNav] = useState(0);
  useEffect(() => {
    const on = () => {
      setPage(pageOf(location.pathname));
      setNav((n) => n + 1);
    };
    addEventListener("popstate", on);
    return () => removeEventListener("popstate", on);
  }, []);
  const go = (path: string) => {
    history.pushState(null, "", path);
    setPage(pageOf(path));
    setNav((n) => n + 1);
    window.scrollTo(0, 0);
  };
  return [page, go, nav];
}

export function App() {
  const [page, go, nav] = usePage();
  const [unit, setUnit] = usePref<Unit>("unit", "km", ["km", "nm", "mi"]);
  const [theme, setTheme] = usePref<Theme>("theme", "dark", ["dark", "light", "system"]);
  const themeKey = useTheme(theme);
  const [gainMarkers, setGainMarkers] = usePref<GainMarkers>("autoGainMarkers", "show", ["show", "hide"]);
  const [scale, setScale] = usePref<DistScale>("scale", "steady", ["steady", "fit"]);
  const { list, error, reload } = useStations();
  const { station, feed, viewable, choose, chooseFeed } = useChosenStation(list);
  // Data requests go to the station and feed on show; pages are keyed on them, so they reload when either changes.
  const stationId = station?.id ?? null;
  const feedType: FeedType | null = feed?.type ?? null;
  // Set before any page's effects run: layout effects run before effects, so the
  // pages' first fetches (all in effects) already go to the right station.
  useLayoutEffect(() => setStation(stationId, feedType), [stationId, feedType]);
  const many = viewable.length > 1;
  const feeds = station ? viewableFeeds(station) : [];
  const showKey = `${stationId}:${feedType}`;
  const [headerRef, headerStuck] = useStuck<HTMLElement>();
  const [tourRequest, setTourRequest] = useState<TourRequest | null>(null);
  const tourRequested = useCallback(() => setTourRequest(null), []);
  useHeaderHeight(headerRef);

  return (
    <div className="app">
      <header className={`top${headerStuck ? " stuck" : ""}`} ref={headerRef}>
        <div className="pin-fade" aria-hidden="true" />
        <h1>
          <a
            href="/"
            onClick={inApp(go, "/")}
          >
            <WingbitsLogo height={26} />
            <span>Coverage Lab</span>
          </a>
        </h1>
        <nav aria-label="Pages">
          {PAGES.map((p) => (
            <a
              key={p.page}
              href={p.path}
              aria-current={page === p.page ? "page" : undefined}
              onClick={inApp(go, p.path)}
            >
              {p.label}
            </a>
          ))}
        </nav>
        {/* What's on show (which station, is its feed OK) sits with the settings, apart from the page links. */}
        <div className="top-right">
        {many && station && (
          <Select
            label="Station"
            labelClassName="visually-hidden"
            className="sel station-pick"
            value={station.id}
            onChange={choose}
            options={viewable.map((s) => {
              // With one feed, its state; with several, the station's name alone (the feed picker says the rest).
              const fs = viewableFeeds(s);
              const f = fs.length === 1 ? fs[0]! : null;
              // A demo receiver's format means nothing: its name already says what it is.
              const extra = !f ? null : f.state === "paused" ? "paused" : f.state === "searching" ? "not found" : s.demo ? null : formatWord(f)?.toLowerCase();
              return { value: s.id, label: extra ? `${s.name} · ${extra}` : s.name };
            })}
          />
        )}
        {/* Only when the station has more than one feed (ADS-B and, later, other types). */}
        {feeds.length > 1 && feed && (
          <Select
            label="Feed"
            labelClassName="visually-hidden"
            className="sel feed-pick"
            value={feed.type}
            onChange={chooseFeed}
            options={feeds.map((f) => ({ value: f.type, label: f.state === "paused" ? `${FEED_TYPE_LABEL[f.type]} · paused` : FEED_TYPE_LABEL[f.type] }))}
          />
        )}
        <FeedHealth feed={feed} error={error} />
        {list && (station || page === "stations") && (
          <button type="button" className="btn icon tour-help" aria-label="Tour of this page" title="Tour of this page" onClick={() => setTourRequest({ kind: "page", page })}>
            ?
          </button>
        )}
        <SettingsMenu unit={unit} onUnit={setUnit} theme={theme} onTheme={setTheme} scale={scale} onScale={setScale} gainMarkers={gainMarkers} onGainMarkers={setGainMarkers} />
        </div>
      </header>
      <main>
        {list?.saving?.stopped && <DiskNotice saving={list.saving} page={page} go={go} />}
        {list && offerBrowserZone(list) && <TimeZoneNotice onChanged={reload} />}
        {!list && (error ? <div className="empty">Can't reach the collector: {error}</div> : <div className="empty">Loading…</div>)}
        {list && page === "stations" && <StationsPage list={list} selected={stationId} onSelect={choose} reload={reload} />}
        {list && page !== "stations" && !station && list.stations.length === 0 && <FirstRun locked={list.locked} demo={list.demo} onAdded={reload} />}
        {list && page !== "stations" && !station && list.stations.length > 0 && (
          <div className="empty">No station's data can be opened. The Stations page says why.</div>
        )}
        {list && page !== "stations" && station && feed && (
          <>
            <StationNotice key={showKey} station={station} feed={feed} locked={list.locked} onChanged={reload} go={go} />
            {station.demo && <DemoNotice locked={list.locked} full={page === "live"} onRemoved={reload} onTour={() => setTourRequest({ kind: "demo" })} />}
            {page === "live" && <LivePage key={showKey} unit={unit} themeKey={themeKey} steady={scale === "steady"} showAircraft={list.showAircraft !== false} />}
            {page === "timeline" && <TimelinePage key={`${showKey}:${nav}`} unit={unit} themeKey={themeKey} steady={scale === "steady"} gainMarkers={gainMarkers} />}
            {page === "compare" && (
              <ComparePage key={`${showKey}:${nav}`} unit={unit} themeKey={themeKey} gainMarkers={gainMarkers} go={go} stations={list.stations} stationId={station.id} feedType={feed.type} locked={list.locked} chooseStation={choose} />
            )}
            {page === "markers" && <MarkersPage key={showKey} go={go} locked={list.locked} />}
          </>
        )}
      </main>
      {list && <TourHost list={list} page={page} go={go} choose={choose} reload={reload} request={tourRequest} onRequestDone={tourRequested} />}
      <footer className="site">
        <span className="name">Wingbits Coverage Lab</span>
        <span className="about">
          Made by <a href="https://wingbits.com" target="_blank" rel="noopener noreferrer">Wingbits</a> for anyone running an ADS-B receiver. It only reads your receiver's own feed and sends nothing anywhere.
        </span>
        <span className="legal">© 2026 Wingbits · Apache 2.0</span>
      </footer>
    </div>
  );
}
