// Under a chart whose scale leaves out stray positions: how many, and beyond what distance.

import { fmtDist, fmtInt, type Unit } from "./units.ts";

export function StrayNote({ stray, km, unit }: { stray: number; km: number; unit: Unit }) {
  if (stray <= 0) return null;
  return (
    <p className="muted small stray-note" title="Positions far beyond the rest, with nothing heard in between: usually garbled, or let in by a receiver set to accept any range.">
      {fmtInt(stray)} stray {stray === 1 ? "position" : "positions"} beyond {fmtDist(km, unit)} not shown
    </p>
  );
}
