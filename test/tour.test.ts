// Every part of a page the tour points at is still there: a section by its heading's id, or an
// element by its class. Renaming one without the tour would leave that step pointing at nothing.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const WEB = join(import.meta.dirname, "..", "web", "src");
const tour = readFileSync(join(WEB, "Tour.tsx"), "utf8");
const pages = readdirSync(WEB)
  .filter((f) => f.endsWith(".tsx") && f !== "Tour.tsx")
  .map((f) => readFileSync(join(WEB, f), "utf8"))
  .join("\n");

describe("tour targets", () => {
  it("names sections that the pages have", () => {
    const ids = [...tour.matchAll(/sel\("([a-z-]+)"\)/g)].map((m) => m[1]!);
    expect(ids.length).toBeGreaterThan(8);
    for (const id of new Set(ids)) expect(pages, `aria-labelledby="${id}"`).toContain(`aria-labelledby="${id}"`);
  });

  it("names classes that the pages use", () => {
    const selectors = [...tour.matchAll(/target: (?:`\$\{POLAR_LIVE\} )?["`]?((?:\.[a-z-]+ ?)+)["`]/g)].map((m) => m[1]!);
    const classes = new Set(selectors.flatMap((s) => s.trim().split(/\s+/).map((c) => c.slice(1))));
    expect(classes.size).toBeGreaterThan(5);
    for (const c of classes) expect(pages, `class ${c}`).toMatch(new RegExp(`className=[{"\`]+[^"}\n]*\\b${c}\\b`));
  });
});
