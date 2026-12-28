import { describe, expect, it } from "vitest";
import { fromColumns, toColumns } from "../src/server/columns.ts";

const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ slice: i % 72, ring: i, positions: i * 3, rssiSum: -i * 1.23456789, band: [i, i + 1, 0.12345], minAltFt: i % 2 ? null : 1200 }));

describe("columns", () => {
  it("sends a list of same-key rows as columns, and turns it back into the same rows (fractions to 3 decimals)", () => {
    const body = { from: 1, positions: 1234, cells: rows(50), window: { reach: rows(9) }, few: rows(3) };
    const wire = toColumns(body) as Record<string, unknown>;
    expect(wire.cells).toMatchObject({ length: 50 });
    expect(Object.keys((wire.cells as { $columns: object }).$columns)).toEqual(["slice", "ring", "positions", "rssiSum", "band", "minAltFt"]);
    expect(wire.few).toEqual(fromColumns(wire.few)); // short lists stay rows
    const back = fromColumns(JSON.parse(JSON.stringify(wire))) as typeof body;
    const rounded = JSON.parse(JSON.stringify(body, (_k, v) => (typeof v === "number" && !Number.isInteger(v) ? Math.round(v * 1000) / 1000 : v)));
    expect(back).toEqual(rounded);
  });

  it("leaves rows with different keys as rows", () => {
    const mixed = [...rows(10), { slice: 1 }];
    expect(Array.isArray(toColumns(mixed))).toBe(true);
    const optional = rows(10).map((r, i) => ({ ...r, extra: i === 3 ? 1 : undefined }));
    expect(fromColumns(JSON.parse(JSON.stringify(toColumns(optional))))).toEqual(JSON.parse(JSON.stringify(optional.map((r) => ({ ...r, rssiSum: Math.round(r.rssiSum * 1000) / 1000, band: [r.band[0], r.band[1], 0.123] })))));
  });
});
