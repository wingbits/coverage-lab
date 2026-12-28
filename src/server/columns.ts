// A smaller wire format for the page's big answers (E10): a list of objects that all have the same
// keys is sent as one list per key, so the keys aren't repeated in every row, and fractions are
// rounded to 3 decimals (a metre in km, a thousandth of a dB), which also helps gzip. The page asks
// for it with ?columns=1 and turns it straight back into rows, so nothing else changes; without it,
// the API answers as before, for scripts. Pure: the page imports it too.

/** Lists shorter than this stay as rows: too small to be worth it. */
const MIN_ROWS = 8;
const MARK = "$columns";

function round(v: number): number {
  return Number.isInteger(v) ? v : Math.round(v * 1000) / 1000;
}

function sameKeys(rows: readonly unknown[]): string[] | null {
  const first = rows[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) return null;
  const keys = Object.keys(first).filter((k) => (first as Record<string, unknown>)[k] !== undefined);
  for (const r of rows) {
    if (!r || typeof r !== "object" || Array.isArray(r)) return null;
    const rk = Object.keys(r).filter((k) => (r as Record<string, unknown>)[k] !== undefined);
    if (rk.length !== keys.length || rk.some((k, i) => k !== keys[i])) return null;
  }
  return keys;
}

export function toColumns(v: unknown): unknown {
  if (typeof v === "number") return round(v);
  if (Array.isArray(v)) {
    const keys = v.length >= MIN_ROWS ? sameKeys(v) : null;
    if (!keys) return v.map(toColumns);
    const cols: Record<string, unknown[]> = {};
    for (const k of keys) cols[k] = v.map((r) => toColumns((r as Record<string, unknown>)[k]));
    return { [MARK]: cols, length: v.length };
  }
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = toColumns(x);
    return out;
  }
  return v;
}

export function fromColumns(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(fromColumns);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (MARK in o) {
      const cols = o[MARK] as Record<string, unknown[]>;
      const n = o.length as number;
      const keys = Object.keys(cols);
      const rows: Record<string, unknown>[] = [];
      for (let i = 0; i < n; i++) {
        const r: Record<string, unknown> = {};
        for (const k of keys) r[k] = fromColumns(cols[k]![i]);
        rows.push(r);
      }
      return rows;
    }
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) out[k] = fromColumns(x);
    return out;
  }
  return v;
}
