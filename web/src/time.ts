// Time helpers for the Timeline: spans, snapping, ticks and labels. Times are
// epoch seconds; labels use this browser's time zone.

export const BLOCK_S = 600;
export const HOUR_S = 3600;
export const DAY_S = 86400;

export interface Span {
  from: number;
  to: number;
}

export const snap = (t: number, step = BLOCK_S) => Math.round(t / step) * step;

export function fmtDuration(s: number): string {
  const min = Math.round(s / 60);
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  // Days and hours, or hours and minutes: never all three.
  const parts = [d && `${d} d`, h && `${h} h`, !d && m && `${m} min`].filter(Boolean);
  return parts.length ? parts.join(" ") : "0 min";
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });

export const fmtTime = (t: number) => timeFmt.format(new Date(t * 1000));
export const fmtDay = (t: number) => dayFmt.format(new Date(t * 1000));
export const fmtDayTime = (t: number) => `${fmtDay(t)} ${fmtTime(t)}`;

const clockFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
/** A time to the second, for "Updated …" on a page that refreshes every few seconds. */
export const fmtClock = (t: number) => clockFmt.format(new Date(t * 1000));

/** "14:02" today, "Sat 5 Dec 14:02" on another day: for "since …", which can be days ago. */
export function fmtSince(t: number, now = Date.now() / 1000): string {
  return fmtDay(t) === fmtDay(now) ? fmtTime(t) : fmtDayTime(t);
}

export function fmtSpan(s: Span): string {
  const sameDay = fmtDay(s.from) === fmtDay(s.to - 1);
  return sameDay ? `${fmtDay(s.from)}, ${fmtTime(s.from)} to ${fmtTime(s.to)}` : `${fmtDayTime(s.from)} to ${fmtDayTime(s.to)}`;
}

/** Tick spacing so labels sit roughly 80–160 px apart. */
const TICK_STEPS = [600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, DAY_S, 2 * DAY_S, 7 * DAY_S];

export function ticks(view: Span, width: number): { step: number; list: { t: number; major: boolean }[] } {
  const span = view.to - view.from;
  const step = TICK_STEPS.find((s) => (s / span) * width >= 80) ?? TICK_STEPS[TICK_STEPS.length - 1]!;
  const out: { t: number; major: boolean }[] = [];
  const push = (t: number) => {
    if (t < view.from || t > view.to) return;
    const local = new Date(t * 1000);
    out.push({ t, major: local.getHours() === 0 && local.getMinutes() === 0 });
  };
  if (step < HOUR_S) {
    // Under an hour, steps line up across a daylight-saving change on their own.
    const off = -new Date(view.from * 1000).getTimezoneOffset() * 60;
    for (let t = Math.ceil((view.from + off) / step) * step - off; t <= view.to; t += step) push(t);
    return { step, list: out };
  }
  // Hours and days are stepped on the local calendar, so ticks stay on round
  // local hours and midnights across a daylight-saving change.
  const start = new Date(view.from * 1000);
  const day = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  for (; day.getTime() / 1000 <= view.to; day.setDate(day.getDate() + 1)) {
    if (step < DAY_S) {
      for (let h = 0; h < 24; h += step / HOUR_S) push(new Date(day.getFullYear(), day.getMonth(), day.getDate(), h).getTime() / 1000);
    } else {
      // Every n days, counted from a fixed date so ticks don't jump while panning.
      const n = Math.round(step / DAY_S);
      const dayNumber = Math.round(Date.UTC(day.getFullYear(), day.getMonth(), day.getDate()) / 86_400_000);
      if (dayNumber % n === 0) push(day.getTime() / 1000);
    }
  }
  return { step, list: out };
}

export function tickLabel(t: number, major: boolean, step: number): string {
  if (major || step >= DAY_S) return fmtDay(t);
  return fmtTime(t);
}

/** A rough length for a zoomed view: "9 h", "2.5 d", "31 d". */
export function fmtViewLength(s: number): string {
  if (s < 2 * DAY_S) return `${Math.round(s / HOUR_S)} h`;
  const d = s / DAY_S;
  return `${d < 10 ? Math.round(d * 10) / 10 : Math.round(d)} d`;
}

/** <input type="datetime-local"> works in local time without a zone. */
export function toLocalInput(t: number): string {
  const d = new Date(t * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
export function fromLocalInput(v: string): number | null {
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? Math.round(ms / 1000) : null;
}
