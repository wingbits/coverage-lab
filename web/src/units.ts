export type Unit = "km" | "nm" | "mi";

export const UNIT_LABEL: Record<Unit, string> = { km: "km", nm: "NM", mi: "mi" };

const PER_KM: Record<Unit, number> = { km: 1, nm: 1 / 1.852, mi: 1 / 1.609344 };

export function fromKm(km: number, unit: Unit): number {
  return km * PER_KM[unit];
}

export function fmtDist(km: number, unit: Unit, digits = 0): string {
  return `${fromKm(km, unit).toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits })} ${UNIT_LABEL[unit]}`;
}

/** Round-number range rings: 2 to 6 of them, the outer one at or beyond max. */
export function rangeRings(maxDisplay: number): { step: number; count: number } {
  const target = Math.max(maxDisplay, 1);
  for (let exp = Math.floor(Math.log10(target)) - 1; exp <= Math.floor(Math.log10(target)) + 1; exp++) {
    for (const m of [1, 2, 2.5, 5]) {
      const step = m * 10 ** exp;
      const count = Math.ceil(target / step);
      if (count <= 6 && count >= 2) return { step, count };
    }
  }
  return { step: target, count: 1 };
}

/** A real minus sign (−) in place of a hyphen, as typeset. */
export const withMinus = (s: string) => s.replace("-", "−");

/** A number with a real minus sign; "–" when there's none. */
export function fmtNum(n: number | null | undefined, digits: number): string {
  return n === null || n === undefined ? "–" : withMinus(n.toFixed(digits));
}

export function fmtInt(n: number): string {
  return Math.round(n).toLocaleString();
}

export function fmtAlt(ft: number | null): string {
  if (ft === null) return "unknown";
  if (ft === 0) return "ground";
  return `${fmtInt(ft)} ft`;
}
