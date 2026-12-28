// The kinds of feed a station can have. A station is one device (a Pi, a Hyfix
// unit) with one signing identity, so it has at most one feed of each type.
// Only ADS-B is read so far; other feed types may come later.
// No Node imports here: the page uses this too.

export const FEED_TYPES = ["adsb"] as const;
export type FeedType = (typeof FEED_TYPES)[number];

export const FEED_TYPE_LABEL: Record<FeedType, string> = { adsb: "ADS-B" };

export function isFeedType(v: unknown): v is FeedType {
  return typeof v === "string" && (FEED_TYPES as readonly string[]).includes(v);
}
