// The Compare page's tables: a measure per row (first, second, change and
// verdict), and areas with the second value over the first. Shared by both
// modes: Before against After, and one station against another.

import type { Measure, Totals, Verdict } from "./compare.ts";
import { AREA_MEASURES } from "./compare.ts";
import { fmtDist, fmtInt, fmtNum, type Unit } from "./units.ts";

// ---- Formatting the measures ----

const pct = (v: number, digits = 0) => `${(v * 100).toFixed(digits)}%`;

export function fmtValue(key: string, v: number | null, unit: Unit): string {
  if (v === null) return "–";
  switch (key) {
    case "inRange":
      return v.toFixed(1);
    case "perMinute":
      return fmtInt(v);
    case "rate":
      return pct(v);
    case "share":
      return pct(v, 1);
    case "messages":
      return v.toFixed(1);
    case "signal":
    case "rsignal":
    case "noise":
      return `${fmtNum(v, 1)} dBFS`;
    case "gain":
      return `${fmtNum(v, 1)} dB`;
    case "strong":
      return pct(v, 1);
    case "reach":
    case "farthest":
      return fmtDist(v, unit);
    default:
      return fmtNum(v, 1);
  }
}

/** The change, signed: a percentage for relative measures, else in the measure's units. */
export function fmtChange(m: Measure<unknown>, amount: number): string {
  const a = Math.abs(amount);
  let text: string;
  let unit: string;
  if (m.relative) [text, unit] = [a < 0.095 ? (a * 100).toFixed(1) : String(Math.round(a * 100)), "%"];
  else if (m.key === "rate" || m.key === "share" || m.key === "strong") [text, unit] = [(a * 100).toFixed(m.key === "rate" ? 0 : 1), " pts"];
  else [text, unit] = [a.toFixed(1), " dB"];
  // What rounds to nothing gets no sign: "±0 pts", not "−0 pts".
  const s = Number(text) === 0 ? "±" : amount > 0 ? "+" : "−";
  return `${s}${text}${unit}`;
}

const VERDICT_TEXT: Record<Verdict["kind"], { glyph: string; text: string }> = {
  better: { glyph: "▲", text: "Better" },
  worse: { glyph: "▼", text: "Worse" },
  higher: { glyph: "↑", text: "Higher" },
  lower: { glyph: "↓", text: "Lower" },
  same: { glyph: "≈", text: "Normal variation" },
  thin: { glyph: "", text: "Not enough traffic" },
  none: { glyph: "", text: "–" },
};

export function VerdictMark({ v }: { v: Verdict }) {
  const t = VERDICT_TEXT[v.kind];
  return (
    <span className={`verdict ${v.kind}`}>
      {t.glyph && <span aria-hidden="true">{t.glyph} </span>}
      {t.text}
    </span>
  );
}

/**
 * One measure: the first window's value, the second's, the change and the verdict. The verdict is
 * about the second; with subjectFirst its column comes first (two stations: the one on show).
 */
export function MeasureRow<T>({ m, first, second, v, unit, subjectFirst }: { m: Measure<T>; first: T; second: T; v: Verdict; unit: Unit; subjectFirst?: boolean }) {
  const amount = v.kind === "thin" || v.kind === "none" ? null : v.amount;
  const base = <td>{fmtValue(m.key, m.value(first), unit)}</td>;
  const subject = <td className="now">{fmtValue(m.key, m.value(second), unit)}</td>;
  return (
    <tr>
      <th scope="row">{m.label}</th>
      {subjectFirst ? subject : base}
      {subjectFirst ? base : subject}
      <td>{amount === null ? "–" : fmtChange(m as Measure<unknown>, amount)}</td>
      <td>
        <VerdictMark v={v} />
      </td>
    </tr>
  );
}

/**
 * One area: the second window's values with the change beside them (the verdict is about the
 * second), and the first's under them ("was 123", or "Roof: 123").
 */
export function AreaRow(props: { name: React.ReactNode; first: Totals; second: Totals; judge: (m: Measure<Totals>) => Verdict; was: string; unit: Unit }) {
  const { name, first: b, second: a, unit, was } = props;
  return (
    <tr>
      <th scope="row">{name}</th>
      <td>
        <div className="now">{fmtInt(a.positions)}</div>
        <div className="was">
          {was} {fmtInt(b.positions)}
        </div>
      </td>
      {AREA_MEASURES.map((m) => {
        const v = props.judge(m);
        const amount = v.kind === "thin" || v.kind === "none" ? null : v.amount;
        return (
          <td key={m.key}>
            <div className="now">
              {fmtValue(m.key, m.value(a), unit)}
              {amount !== null && <span className="change"> · {fmtChange(m as Measure<unknown>, amount)}</span>}
            </div>
            <div className="was">
              {was} {fmtValue(m.key, m.value(b), unit)}
            </div>
            <div className="was">
              <VerdictMark v={v} />
            </div>
          </td>
        );
      })}
    </tr>
  );
}
