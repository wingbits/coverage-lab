// Stations: connect the first receiver, add more, and pause, edit or remove them.
// The same address form, with its Test button, is used for all of it.

import { AddDemo, DemoProgress, RemoveDemo } from "./Demo.tsx";
import { useEffect, useRef, useState } from "react";
import { addStation, ApiError, deleteBackups, fetchSystem, pauseFeed, readdressFeed, removeStation, renameStation, resumeFeed, testAddress, type FeedRow, type StationList, type StationRow, type SystemInfo, type TestResult, type BackupInfo, type DemoStatus, type TimeZoneStatus } from "./api.ts";
import { TimeZoneRow } from "./TimeZone.tsx";
import { FEED_TYPE_LABEL } from "../../src/stations/feed-types.ts";
import { fmtSince } from "./time.ts";
import { usePoll } from "./usePoll.ts";
import { usePref } from "./usePref.ts";

export function fmtBytes(n: number): string {
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

/** "Compressed" or "Uncompressed", for a feed that's recording; null otherwise. */
export function formatWord(s: FeedRow): string | null {
  if (s.state !== "recording" || !s.format) return null;
  return s.format === "bincraft" ? "Compressed" : "Uncompressed";
}

const SOFTWARE: Record<string, string> = { readsb: "readsb", dump1090: "dump1090-fa" };

/** What a test found, or why it found nothing, in plain words. */
function TestReport({ test }: { test: TestResult }) {
  const c = test.check;
  if (test.ok && c) {
    return (
      <div className="test-report ok" role="status">
        <p>
          <strong>✓ Found {SOFTWARE[c.software ?? ""] ?? "a receiver"}</strong>
          {c.version ? ` ${c.version.split(" ")[0]}` : ""} at <code>{c.location}</code>, with {c.aircraft ?? 0} aircraft right now.
        </p>
        <p>
          {c.format === "bincraft"
            ? `Compressed feed available: about ${fmtBytes(c.binCraftBytes ?? 0)} per second instead of ${fmtBytes(c.jsonBytes ?? 0)}.`
            : `Uncompressed feed: about ${fmtBytes(c.jsonBytes ?? 0)} per second.`}
        </p>
        {c.notes.length > 0 && (
          <ul>
            {c.notes.map((n) => (
              <li key={n}>{n[0]!.toUpperCase() + n.slice(1)}.</li>
            ))}
          </ul>
        )}
        {test.duplicateOf && (
          <p>
            <strong>This looks like {test.duplicateOf.name}, already added</strong> (the same receiver at another address).
          </p>
        )}
      </div>
    );
  }
  return (
    <div className="test-report fail" role="alert">
      <p>
        <strong>✗ No receiver found.</strong>
      </p>
      {test.hints.length > 0 && (
        <ul>
          {test.hints.map((h) => (
            <li key={h}>{h}</li>
          ))}
        </ul>
      )}
      {test.tried.length > 0 && (
        <details>
          <summary>Where it looked</summary>
          <ul className="tried">
            {test.tried.map((t) => (
              <li key={t.location}>
                <code>{t.location}</code>: {t.ok ? "works" : (t.error ?? "no")}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

const ADDRESS_PLACEHOLDER = "192.0.2.10, receiver.local, or http://…/tar1090/";

/** Name and address, with Test; adds a station, or saves an edit to a station and its feed. */
export function StationForm(props: {
  initial?: { station: StationRow; feed: FeedRow };
  submitLabel: string;
  onDone: () => void;
  onCancel?: () => void;
  autoFocus?: boolean;
}) {
  const station = props.initial?.station;
  const feedRow = props.initial?.feed;
  const [name, setName] = useState(station?.name ?? "");
  const [address, setAddress] = useState(feedRow?.address ?? "");
  const [test, setTest] = useState<TestResult | null>(null);
  const [testedFor, setTestedFor] = useState<string | null>(null);
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [duplicate, setDuplicate] = useState(false);
  const initial = station;
  // The address is pinned when FEED or FEEDS sets it; the name only by FEEDS (and then there's no form).
  const pinned = feedRow?.pinned ?? false;
  const id = station ? `s-${station.id}-${feedRow!.type}` : "s-new";

  const runTest = async () => {
    if (!address.trim()) return setError("Enter the receiver's address.");
    setBusy("test");
    setError(null);
    try {
      setTest(await testAddress(address.trim(), initial?.id, feedRow?.type));
      setTestedFor(address.trim());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setError("Give the station a name, for example “Roof”.");
    if (!pinned && !address.trim()) return setError("Enter the receiver's address.");
    setBusy("save");
    setError(null);
    try {
      if (initial && feedRow) {
        // The address first: it's the part that can be refused, and then nothing has changed.
        if (!pinned && address.trim() !== feedRow.address) await readdressFeed(initial.id, feedRow.type, address.trim());
        if (name.trim() !== initial.name) await renameStation(initial.id, name.trim());
      } else {
        await addStation({ name: name.trim(), address: address.trim(), allowDuplicate: duplicate });
      }
      props.onDone();
    } catch (err) {
      if (err instanceof ApiError && err.body?.test) {
        setTest(err.body.test as TestResult);
        setTestedFor(address.trim());
        if (err.status === 409 && !initial) setDuplicate(false);
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const showTest = test && testedFor === address.trim();
  const isDuplicate = !!(showTest && test.duplicateOf && !initial);

  return (
    <form className="station-form" onSubmit={submit}>
      <label className="field">
        <span className="field-label">Name</span>
        <input type="text" value={name} maxLength={40} placeholder="Roof" autoFocus={props.autoFocus} onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="field grow">
        <label className="field-label" htmlFor={`${id}-addr`}>
          Receiver address
        </label>
        <div className="address-row">
          <input
            id={`${id}-addr`}
            type="text"
            value={address}
            placeholder={ADDRESS_PLACEHOLDER}
            disabled={pinned}
            aria-describedby={`${id}-help`}
            spellCheck={false}
            autoCapitalize="off"
            onChange={(e) => setAddress(e.target.value)}
          />
          {!pinned && (
            <button type="button" className="btn" onClick={runTest} disabled={busy !== null}>
              {busy === "test" ? "Testing…" : "Test"}
            </button>
          )}
        </div>
        <span className="help" id={`${id}-help`}>
          {pinned
            ? "Set by FEED in the environment, so it can only be changed there."
            : "Its IP address or name: look in your router's list of devices. A data folder URL or a folder such as /run/readsb works too."}
        </span>
      </div>
      {showTest && <div className="full">{<TestReport test={test} />}</div>}
      <div className="actions full">
        {isDuplicate && (
          <label className="check">
            <input type="checkbox" checked={duplicate} onChange={(e) => setDuplicate(e.target.checked)} /> Add it anyway
          </label>
        )}
        <button type="submit" className="btn primary" disabled={busy !== null || (isDuplicate && !duplicate)}>
          {busy === "save" ? "Checking…" : props.submitLabel}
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

/** The first thing a new install shows: one field to connect a receiver. */
export function FirstRun(props: { locked: boolean; demo?: DemoStatus | null; onAdded: () => void }) {
  return (
    <section className="card first-run" aria-labelledby="first-title">
      <h2 id="first-title">Connect your receiver</h2>
      {props.locked ? (
        <p className="explain">
          No receiver is set up, and settings are locked (LOCK_SETTINGS), so one can't be added here. Set FEED to the receiver's address and restart.
        </p>
      ) : (
        <>
          <p className="explain">
            Coverage Lab reads your receiver's own feed on your network and records its coverage. Enter the receiver's address and test it, then add it.
          </p>
          <StationForm submitLabel="Add and start recording" onDone={props.onAdded} autoFocus />
          {props.demo && <DemoProgress demo={props.demo} onDone={props.onAdded} />}
        </>
      )}
    </section>
  );
}

function stateLine(s: FeedRow): string {
  if (s.state === "broken") return "Not recording · its data can't be opened";
  if (s.state === "paused") return `Paused${s.pausedAt ? ` since ${fmtSince(s.pausedAt)}` : ""}`;
  if (s.state === "connecting") return "Connecting…";
  if (s.state === "searching") return "Looking for the receiver";
  if (!s.feed.ok && !s.feed.failingSince) return "Recording · Connecting…";
  if (!s.feed.ok) return `Recording · Feed down${s.feed.failingSince ? ` since ${fmtSince(s.feed.failingSince)}` : ""}`;
  return `Recording · Feed OK · ${s.aircraft} aircraft`;
}

/** Pause or Resume one feed. */
function PauseButton(props: { station: StationRow; feed: FeedRow; busy: boolean; act: (fn: () => Promise<unknown>) => void }) {
  const { station: st, feed: f } = props;
  if (f.state === "broken") return null;
  const label = f.state === "paused" ? "Resume" : "Pause";
  return (
    <button
      type="button"
      className="btn small"
      disabled={props.busy}
      aria-label={st.feeds.length > 1 ? `${label} ${FEED_TYPE_LABEL[f.type]}` : undefined}
      onClick={() => props.act(() => (f.state === "paused" ? resumeFeed(st.id, f.type) : pauseFeed(st.id, f.type)))}
    >
      {label}
    </button>
  );
}

/** One feed's facts and notes, inside its station's card. */
function FeedFacts(props: { station: StationRow; feed: FeedRow; locked: boolean; busy: boolean; act: (fn: () => Promise<unknown>) => void }) {
  const { station: st, feed: s } = props;
  const fmt = formatWord(s);
  const several = st.feeds.length > 1;
  return (
    <div className="feed-facts">
      {several && (
        <div className="station-head">
          <h4>{FEED_TYPE_LABEL[s.type]}</h4>
          {s.pinned && <span className="tag">set by environment</span>}
          <span className="spacer" />
          {!props.locked && <PauseButton station={st} feed={s} busy={props.busy} act={props.act} />}
        </div>
      )}
      <dl className="station-facts">
        <div>
          <dt>Status</dt>
          <dd>{stateLine(s)}</dd>
        </div>
        <div>
          <dt>Address</dt>
          <dd>
            <code>{s.address || "none"}</code>
            {s.location && s.location !== s.address && (
              <span className="muted">
                {" "}
                → <code>{s.location}</code>
              </span>
            )}
          </dd>
        </div>
        {s.software && (
          <div>
            <dt>Receiver</dt>
            <dd>
              {SOFTWARE[s.software] ?? s.software}
              {s.version ? ` ${s.version.split(" ")[0]}` : ""}
              {s.receiverPosition === "rounded" && " · position rounded to about 1 km"}
            </dd>
          </div>
        )}
        <div>
          <dt>Feed</dt>
          <dd>
            {FEED_TYPE_LABEL[s.type]}
            {fmt && ` · ${fmt} (${s.format === "bincraft" ? "binCraft" : "JSON"})${s.bytesPerSecond !== null ? ` · ${fmtBytes(s.bytesPerSecond)}/s` : ""}`}
          </dd>
        </div>
        <div>
          <dt>Data</dt>
          <dd>{fmtBytes(s.diskBytes)}</dd>
        </div>
      </dl>
      {s.state === "searching" && s.search && (
        <div className="test-report fail">
          <p>
            Not found yet ({s.search.message}). It keeps trying; check the address if it doesn't connect.
          </p>
          {s.search.hints.length > 0 && (
            <ul>
              {s.search.hints.map((h) => (
                <li key={h}>{h}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {s.state === "broken" && (
        <div className="test-report fail">
          <p>
            <strong>✗ This {several ? `${FEED_TYPE_LABEL[s.type]} feed's` : "station's"} data couldn't be opened</strong>, so it isn't recording ({s.search?.message}).
          </p>
          <p>
            Restore its folder from a backup and restart, or remove the station to delete its data and add it again from scratch.
          </p>
        </div>
      )}
      {s.state === "paused" && <p className="muted small">Paused feeds aren't polled. Resume a day before a change, so there's a "before" to compare with.</p>}
    </div>
  );
}

function StationCard(props: { s: StationRow; locked: boolean; onChange: () => void; selected: boolean; onShow: () => void }) {
  const { s, locked } = props;
  const [mode, setMode] = useState<"view" | "edit" | "remove">("view");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      props.onChange();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const titleId = `st-${s.id}`;
  // Where keyboard focus goes after the card swaps its buttons or form: the control used goes away.
  const focusNext = useRef<string | null>(null);
  useEffect(() => {
    if (!focusNext.current) return;
    document.getElementById(focusNext.current)?.focus();
    focusNext.current = null;
  });
  const back = (to: string) => {
    focusNext.current = `${titleId}-${to}`;
    setMode("view");
  };
  // With one feed, the card reads as it did before feeds: its Pause and Edit are the station's.
  const only = s.feeds.length === 1 ? s.feeds[0]! : null;
  const viewable = s.feeds.some((f) => f.state !== "broken");
  const diskBytes = s.feeds.reduce((n, f) => n + f.diskBytes, 0);

  return (
    <li className="station" aria-labelledby={titleId}>
      {mode === "edit" && only ? (
        <StationForm
          initial={{ station: s, feed: only }}
          submitLabel="Save"
          autoFocus
          onDone={() => {
            back("edit");
            props.onChange();
          }}
          onCancel={() => back("edit")}
        />
      ) : (
        <>
          <div className="station-head">
            <h3 id={titleId}>{s.name}</h3>
            {s.pinned && <span className="tag">set by environment</span>}
            {s.demo && <span className="tag">demo</span>}
            {props.selected && <span className="tag">showing</span>}
            <span className="spacer" />
            {!props.selected && viewable && (
              <button type="button" className="btn small" onClick={props.onShow}>
                Show
              </button>
            )}
            {!locked && (
              <>
                {only && <PauseButton station={s} feed={only} busy={busy} act={act} />}
                {/* Editing several feeds' addresses comes with the second feed type. */}
                {only && s.pinnedBy !== "FEEDS" && only.state !== "broken" && (
                  <button type="button" className="btn small" id={`${titleId}-edit`} onClick={() => setMode("edit")}>
                    {only.pinned ? "Rename" : "Edit"}
                  </button>
                )}
                {!s.pinned && (
                  <button
                    type="button"
                    className="btn small"
                    id={`${titleId}-remove`}
                    onClick={() => {
                      // Start on Cancel: the safe choice if Enter is pressed again.
                      focusNext.current = `${titleId}-cancel`;
                      setMode("remove");
                    }}
                  >
                    Remove
                  </button>
                )}
              </>
            )}
          </div>
          {s.feeds.map((f) => (
            <FeedFacts key={f.id} station={s} feed={f} locked={locked} busy={busy} act={act} />
          ))}
          {mode === "remove" && (
            <div className="confirm" role="alert">
              <span>
                Remove {s.name} and delete its {fmtBytes(diskBytes)} of recorded data? This can't be undone.
              </span>
              <button
                type="button"
                className="btn danger"
                disabled={busy}
                onClick={() =>
                  act(async () => {
                    await removeStation(s.id);
                    // The card goes away: carry on from the list's heading.
                    document.getElementById("stations-title")?.focus();
                  })
                }
              >
                Remove
              </button>
              <button type="button" className="btn" id={`${titleId}-cancel`} onClick={() => back("remove")}>
                Cancel
              </button>
            </div>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </>
      )}
    </li>
  );
}

export function StationsPage(props: { list: StationList; selected: string | null; onSelect: (id: string) => void; reload: () => void }) {
  const { list } = props;
  const [adding, setAdding] = useState(false);
  const hasDemo = list.stations.some((s) => s.demo);
  return (
    <div className="stations-page">
      <section className="card" aria-labelledby="stations-title">
        <div className="list-head">
          <h2 id="stations-title" tabIndex={-1}>
            Stations
          </h2>
          <span className="spacer" />
          {!list.locked && !adding && hasDemo && <RemoveDemo onRemoved={props.reload} />}
          {!list.locked && !adding && !hasDemo && !list.demo && <AddDemo onAdded={props.reload} />}
          {!list.locked && !adding && (
            <button type="button" className="btn primary" id="add-station" onClick={() => setAdding(true)}>
              Add station
            </button>
          )}
        </div>
        {list.demo && <DemoProgress demo={list.demo} onDone={props.reload} />}
        {list.locked && <p className="explain">Settings are locked (LOCK_SETTINGS): stations can't be added, changed, paused or removed here.</p>}
        {adding && (
          <div className="add-station">
            <h3>Add a station</h3>
            <StationForm
              submitLabel="Add and start recording"
              autoFocus
              onDone={() => {
                setAdding(false);
                props.reload();
                // Back to the button, once it's there again.
                window.setTimeout(() => document.getElementById("add-station")?.focus());
              }}
              onCancel={() => {
                setAdding(false);
                window.setTimeout(() => document.getElementById("add-station")?.focus());
              }}
            />
          </div>
        )}
        <ul className="station-list">
          {list.stations.map((s) => (
            <StationCard key={s.id} s={s} locked={list.locked} onChange={props.reload} selected={s.id === props.selected} onShow={() => props.onSelect(s.id)} />
          ))}
        </ul>
      </section>
      {list.stations.length > 0 && <SystemSection stationIds={list.stations.map((s) => s.id).join(",")} locked={list.locked} timeZone={list.timeZone} onChanged={props.reload} />}
    </div>
  );
}

/**
 * Copies kept from before upgrades to a newer data format. They're what makes
 * going back to an older version possible, so deleting them asks for DELETE
 * to be typed.
 */
function Backups(props: { backups: BackupInfo[]; locked: boolean; onDeleted: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const total = props.backups.reduce((n, b) => n + b.bytes, 0);
  const many = new Set(props.backups.map((b) => b.stationId)).size > 1 || props.backups.length > 1;
  const date = (t: number) => new Date(t * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  const ok = typed === "DELETE";

  useEffect(() => {
    if (confirming) inputRef.current?.focus();
  }, [confirming]);

  const cancel = () => {
    setConfirming(false);
    setTyped("");
    setError(null);
    requestAnimationFrame(() => openRef.current?.focus());
  };

  return (
    <div className="backups">
      {/* One quiet line with the disk figures: housekeeping, not news. Which stations and when are in the tooltip. */}
      <p className="small muted">
        <span
          title={props.backups.map((b) => `${b.name}${b.type === "adsb" ? "" : ` ${FEED_TYPE_LABEL[b.type]}`}, ${date(b.madeAt)}, ${fmtBytes(b.bytes)}`).join("\n")}
        >
          Backup{many ? "s" : ""} from before an update: {fmtBytes(total)}, kept so the older version can be put back.
        </span>{" "}
        {!props.locked && !confirming && (
          <button type="button" className="btn small" ref={openRef} onClick={() => setConfirming(true)}>
            Delete…
          </button>
        )}
      </p>
      {confirming && (
        <form
          className="confirm"
          role="alert"
          onSubmit={(e) => {
            e.preventDefault();
            if (!ok || busy) return;
            setBusy(true);
            setError(null);
            deleteBackups(typed)
              .then(() => {
                setConfirming(false);
                setTyped("");
                props.onDeleted();
              })
              .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
              .finally(() => setBusy(false));
          }}
        >
          <label className="confirm-type">
            <span>
              Delete {fmtBytes(total)} of backups? After this, going back to an older version isn't possible. Type <strong>DELETE</strong> to confirm.
            </span>
            <input
              ref={inputRef}
              type="text"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && cancel()}
              autoComplete="off"
              spellCheck={false}
              aria-describedby={error ? "backups-error" : undefined}
            />
          </label>
          <button type="submit" className="btn danger" disabled={!ok || busy}>
            Delete
          </button>
          <button type="button" className="btn" onClick={cancel}>
            Cancel
          </button>
          {error && (
            <p className="error" id="backups-error">
              {error}
            </p>
          )}
        </form>
      )}
    </div>
  );
}

/** "kept forever", "for 30 days". */
function keptFor(days: number): string {
  return days > 0 ? `for ${days} days` : "kept forever";
}

/**
 * The drive the data is on, and what the stations take now and once their
 * limits are reached, so it's plain whether they'll fit.
 */
function SystemSection(props: { stationIds: string; locked: boolean; timeZone: TimeZoneStatus; onChanged: () => void }) {
  // Every minute, and again when a station is added or removed.
  const { data: info, error, reload } = usePoll(fetchSystem, 60_000, [props.stationIds]);
  const [details, setDetails] = usePref("systemDetails", "closed", ["open", "closed"]);

  if (!info) {
    return (
      <section className="card" aria-labelledby="system-title">
        <h2 id="system-title">This device</h2>
        <p className="muted small">{error ? `Couldn't read the disk: ${error}` : "Loading…"}</p>
      </section>
    );
  }

  const known = info.stations.filter((s) => s.fullBytes !== null);
  const fullTotal = known.reduce((n, s) => n + s.fullBytes!, 0);
  const nowKnown = known.reduce((n, s) => n + s.nowBytes, 0);
  const needed = known.reduce((n, s) => n + Math.max(0, s.fullBytes! - s.nowBytes), 0);
  const perYear = info.stations.reduce((n, s) => n + s.perYearBytes, 0);
  const anyRough = info.stations.some((s) => s.fullBytes !== null && s.rough);
  const disk = info.disk;
  const r = info.retentionDays;

  let verdict: { ok: boolean; text: string } | null = null;
  if (disk && known.length > 0) {
    const left = disk.freeBytes - needed;
    // History stops being saved below the floor, so that much is never theirs to use.
    const room = disk.freeBytes - disk.floorBytes;
    if (needed > room) {
      verdict = {
        ok: false,
        text:
          `Won't fit: the stations need about ${fmtBytes(needed)} more to reach their limits, and ${room > 0 ? `only ${fmtBytes(room)} can be used` : "there's no room left to use"} ` +
          `(new history stops being saved when less than ${fmtBytes(disk.floorBytes)} is free). Lower the limits, remove a station, or free up space.`,
      };
    } else {
      const years = perYear > 0 ? (left - disk.floorBytes) / perYear : null;
      verdict = {
        ok: left >= disk.totalBytes * 0.1,
        text:
          `Fits: at their limits the stations take about ${fmtBytes(fullTotal)}, ${fmtBytes(needed)} more than now, leaving about ${fmtBytes(left)} free.` +
          (years !== null
            ? ` After that, daily totals add about ${fmtBytes(perYear)} a year${years < 1 ? ", so the disk fills within a year" : years > 50 ? "" : `, so there's room for about ${Math.floor(years)} year${Math.floor(years) === 1 ? "" : "s"} of them`}.`
            : "") +
          (left < disk.totalBytes * 0.1 ? " That's less than a tenth of the drive, which is tight." : ""),
      };
    }
  }

  // The drive bar: other files, the stations at their limits, free.
  const pct = (n: number) => (disk ? `${Math.max(0, (n / disk.totalBytes) * 100)}%` : "0%");
  const otherUsed = disk ? Math.max(0, disk.usedBytes - info.stationsBytes) : 0;
  const growth = disk ? Math.min(needed, disk.freeBytes) : 0;
  // The stations bar: its whole width is the stations at their limits.
  const share = (n: number) => `${Math.max(0, (n / Math.max(1, info.stationsBytes + needed)) * 100)}%`;

  return (
    <section className="card system" aria-labelledby="system-title">
      <h2 id="system-title">This device</h2>
      <p className="muted small">
        Coverage Lab {info.version}
        {/* After an update, a page left open is still the old one. */}
        {info.version !== __APP_VERSION__ && <> · this page is {__APP_VERSION__}: reload it to update</>}
      </p>
      <TimeZoneRow timeZone={props.timeZone} locked={props.locked} onChanged={props.onChanged} />
      {disk ? (
        <>
          <p>
            The drive holding the data: <strong>{fmtBytes(disk.freeBytes)} free</strong> of {fmtBytes(disk.totalBytes)} ({Math.round((disk.usedBytes / disk.totalBytes) * 100)}% used). The stations take{" "}
            {fmtBytes(info.stationsBytes)} of it now.
          </p>
          {/* Two bars: the drive, where the stations are often a sliver, and the stations alone, to scale. */}
          <div className="disk-row">
            <span className="disk-label">Drive</span>
            <div className="disk-bar" role="img" aria-label={`Drive: other files ${fmtBytes(otherUsed)}, stations at their limits ${fmtBytes(info.stationsBytes + growth)}, free after that ${fmtBytes(Math.max(0, disk.freeBytes - growth))}`}>
              <span className="seg-other" style={{ width: pct(otherUsed) }} title={`Other files: ${fmtBytes(otherUsed)}`} />
              <span className="seg-stations" style={{ width: pct(info.stationsBytes + growth) }} title={`Stations at their limits: ${fmtBytes(info.stationsBytes + growth)}`} />
            </div>
          </div>
          <ul className="disk-legend">
            <li><i className="sw seg-other" />Other files {fmtBytes(otherUsed)}</li>
            <li><i className="sw seg-stations" />Stations at their limits {fmtBytes(info.stationsBytes + growth)}</li>
            <li><i className="sw seg-free" />Free after that {fmtBytes(Math.max(0, disk.freeBytes - growth))}</li>
          </ul>
          {info.stationsBytes + needed > 0 && (
            <>
              <div className="disk-row">
                <span className="disk-label">Stations</span>
                <div className="disk-bar" role="img" aria-label={`Stations: now ${fmtBytes(info.stationsBytes)}, growth to their limits ${fmtBytes(needed)}`}>
                  <span className="seg-now" style={{ width: share(info.stationsBytes) }} title={`Now: ${fmtBytes(info.stationsBytes)}`} />
                  <span className="seg-growth" style={{ width: share(needed) }} title={`Growth to their limits: ${fmtBytes(needed)}`} />
                </div>
              </div>
              <ul className="disk-legend">
                <li><i className="sw seg-now" />Now {fmtBytes(info.stationsBytes)}</li>
                <li><i className="sw seg-growth" />Growth to their limits {fmtBytes(needed)}</li>
              </ul>
            </>
          )}
        </>
      ) : (
        <p className="muted small">The drive's size can't be read here.</p>
      )}
      {info.backups.length > 0 && <Backups backups={info.backups} locked={props.locked} onDeleted={reload} />}

      {/* A warning stays in view even with the details closed: that's the part to see. */}
      {verdict && !verdict.ok && details === "closed" && <VerdictNote verdict={verdict} />}

      <details className="system-details" open={details === "open"} onToggle={(e) => setDetails(e.currentTarget.open ? "open" : "closed")}>
        <summary>Each station's size, and at its limits</summary>
        <table className="size-table">
          <thead>
            <tr>
              <th scope="col">Station</th>
              <th scope="col">Now</th>
              <th scope="col">At its limits</th>
              {perYear > 0 && <th scope="col">Then each year</th>}
            </tr>
          </thead>
          <tbody>
            {info.stations.map((s) => (
              <tr key={s.id}>
                {/* One row per feed: a station with several says which. */}
                <th scope="row">{info.stations.filter((o) => o.stationId === s.stationId).length > 1 ? `${s.name} ${FEED_TYPE_LABEL[s.type]}` : s.name}</th>
                <td>{fmtBytes(s.nowBytes)}</td>
                <td>
                  {s.fullBytes === null ? "not known yet" : `${s.rough ? "≈ " : ""}${fmtBytes(s.fullBytes)}`}
                  {s.fullBytes !== null && s.rough && <span className="muted"> (rough: {s.daysOfData < 1 ? "under a day" : `${Math.floor(s.daysOfData)} day${Math.floor(s.daysOfData) === 1 ? "" : "s"}`} of data)</span>}
                </td>
                {perYear > 0 && <td>{s.fullBytes === null ? "" : `+${fmtBytes(s.perYearBytes)}`}</td>}
              </tr>
            ))}
          </tbody>
          {info.stations.length > 1 && (
            <tfoot>
              <tr>
                <th scope="row">All</th>
                <td>{fmtBytes(info.stationsBytes)}</td>
                <td>{known.length ? `${anyRough ? "≈ " : ""}${fmtBytes(fullTotal + (info.stationsBytes - nowKnown))}` : "not known yet"}</td>
                {perYear > 0 && <td>+{fmtBytes(perYear)}</td>}
              </tr>
            </tfoot>
          )}
        </table>

        {verdict && <VerdictNote verdict={verdict} />}
        <p className="muted small">
          Limits: 10-minute detail {keptFor(r.block)}, hourly totals {keptFor(r.hour)}, daily totals {keptFor(r.day)}. They're set with RETENTION_BLOCK_DAYS, RETENTION_HOUR_DAYS and
          RETENTION_DAY_DAYS. Estimates are from each station's own recent data and assume it records around the clock with traffic like now; they settle after a few days.
        </p>
      </details>
    </section>
  );
}

function VerdictNote({ verdict }: { verdict: { ok: boolean; text: string } }) {
  return (
    <div className={verdict.ok ? "test-report ok" : "test-report fail"} role="status">
      <p>
        <strong>{verdict.ok ? "✓" : "⚠"}</strong> {verdict.text}
      </p>
    </div>
  );
}
