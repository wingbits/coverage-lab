// Period boundaries in the user's time zone, so "a day" is a local day and
// hour and 10-minute blocks line up with local clock time even in zones
// with half- or quarter-hour offsets.

export type Tier = "block" | "hour" | "day";

export const BLOCK_SECONDS = 600;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

function localParts(t: number, timeZone: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const p: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(t * 1000))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  return { y: p.year!, mo: p.month!, d: p.day!, h: p.hour!, mi: p.minute!, s: p.second! };
}

/** Seconds to add to UTC to get local time at instant t (epoch seconds). */
export function utcOffset(t: number, timeZone: string): number {
  const whole = Math.floor(t);
  const p = localParts(whole, timeZone);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) / 1000 - whole;
}

function startOfDay(t: number, timeZone: string): number {
  const p = localParts(Math.floor(t), timeZone);
  const midnightAsUtc = Date.UTC(p.y, p.mo - 1, p.d) / 1000;
  // Use the offset in force at midnight itself, which differs from t's on DST change days.
  let start = midnightAsUtc - utcOffset(t, timeZone);
  start = midnightAsUtc - utcOffset(start, timeZone);
  return start;
}

/** Start and end (epoch seconds) of the period of the given tier containing t. */
export function periodOf(tier: Tier, t: number, timeZone: string): { start: number; end: number } {
  if (tier === "day") {
    const start = startOfDay(t, timeZone);
    // Next local midnight: start of the day containing a time safely inside tomorrow.
    const end = startOfDay(start + 26 * 3600, timeZone);
    return { start, end };
  }
  const len = tier === "hour" ? 3600 : BLOCK_SECONDS;
  const off = utcOffset(t, timeZone);
  const start = Math.floor((t + off) / len) * len - off;
  return { start, end: start + len };
}
