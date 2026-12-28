// JSON responses, gzipped when the browser accepts it and the body is big
// enough to be worth it. The Live and history responses are 50–350 KB of
// repetitive JSON, about five times smaller gzipped. Level 1 is fast (a few ms
// for the largest) and gets most of the saving.

import type { IncomingMessage, ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { toColumns } from "./columns.ts";

const MIN_GZIP_BYTES = 1024;

/** With ?columns=1 (the page asks for it), lists of rows go as columns: see columns.ts. */
export function sendJson(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(/[?&]columns=1(&|$)/.test(req.url ?? "") ? toColumns(body) : body);
  const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store", vary: "accept-encoding" };
  const accepts = String(req.headers["accept-encoding"] ?? "");
  if (text.length >= MIN_GZIP_BYTES && /\bgzip\b/.test(accepts)) {
    res.writeHead(status, { ...headers, "content-encoding": "gzip" });
    res.end(gzipSync(text, { level: 1 }));
    return;
  }
  res.writeHead(status, headers);
  res.end(text);
}
