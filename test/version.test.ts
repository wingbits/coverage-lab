import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { appVersion } from "../src/version.ts";

describe("appVersion", () => {
  it("is package.json's version, with the commit when this isn't a tagged release", () => {
    const pkg = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
    const v = appVersion();
    expect(v.startsWith(pkg)).toBe(true);
    expect(v).toMatch(/^\d+\.\d+\.\d+(\+[0-9a-f]{7,}(\.modified)?)?$/);
  });
});
