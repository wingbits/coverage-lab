// The tool's version, from package.json: the one place it's set. A release is
// tagged v<version> (`npm version <x.y.z>` sets both), so a running copy can be
// matched to its release notes. A build from any other commit says which, as
// 0.1.0+00cc3a6 (and .modified with uncommitted changes), so it's never taken
// for the release itself. Without git (a Docker image) it's the version alone.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).trim();
}

let cached: string | undefined;

/** Worked out once: the code doesn't change while it runs. */
export function appVersion(): string {
  cached ??= readVersion();
  return cached;
}

function readVersion(): string {
  const version = (JSON.parse(readFileSync(`${root}package.json`, "utf8")) as { version: string }).version;
  try {
    const commit = git("rev-parse", "--short", "HEAD");
    const modified = git("status", "--porcelain", "--untracked-files=no") !== "";
    const tagged = git("tag", "--points-at", "HEAD").split("\n").includes(`v${version}`);
    if (tagged && !modified) return version;
    return `${version}+${commit}${modified ? ".modified" : ""}`;
  } catch {
    return version;
  }
}
