// Which Host headers the server answers. A page on someone else's website can
// point its own domain name at this machine's address ("DNS rebinding") and so
// talk to the server as if it were the same site. That only works with a public
// name the attacker controls, so the server answers only names that can't be
// one: IP addresses, localhost, single-word names and local-only suffixes, plus
// whatever ALLOWED_HOSTS lists (a Tailscale MagicDNS name, for instance).

import { isIP } from "node:net";

const LOCAL_SUFFIXES = [".localhost", ".local", ".lan", ".home", ".home.arpa", ".internal", ".localdomain"];

/** The host name of a Host header, lower case, without port or IPv6 brackets. Null when it can't be read. */
export function hostName(header: string): string | null {
  const h = header.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    return end > 0 ? h.slice(1, end) : null;
  }
  const colon = h.indexOf(":");
  const name = colon === -1 ? h : h.slice(0, colon);
  return name || null;
}

/**
 * Whether to answer a request with this Host header. `extra` entries match
 * exactly, or as a suffix when they start with a dot (".example.ts.net").
 */
export function allowedHost(header: string | undefined, extra: readonly string[] = []): boolean {
  // Browsers always send Host; a request without one isn't from a web page.
  if (header === undefined) return true;
  const name = hostName(header);
  if (!name) return false;
  if (isIP(name)) return true;
  const bare = name.endsWith(".") ? name.slice(0, -1) : name;
  if (bare === "localhost" || !bare.includes(".")) return true;
  if (LOCAL_SUFFIXES.some((s) => bare.endsWith(s))) return true;
  return extra.some((e) => {
    const x = e.trim().toLowerCase();
    return x.startsWith(".") ? bare.endsWith(x) : bare === x;
  });
}
