import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import http, { type IncomingHttpHeaders } from "node:http";
import https from "node:https";

// Downloading a file from a link someone typed into a post. The link must lead to a public website: never to this
// server, the office network or a cloud metadata address, even through a redirect or a name that points inside.

/** Names and addresses that aren't on the public internet. */
export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan")) return true;
  if (!h.includes(".") && !h.includes(":")) return true; // single-label intranet name
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (h.includes(":")) {
    // IPv4 written as IPv6 (::ffff:10.0.0.1): judged as the IPv4 address.
    const mapped = h.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mapped) return isPrivateHost(mapped[1]);
    return h === "::" || h === "::1" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith("ff") || h.startsWith("::ffff:");
  }
  return false;
}

export class DownloadError extends Error {
  constructor(
    message: string,
    public transient = false,
  ) {
    super(message);
  }
}

/**
 * Looks a name up and refuses private addresses at the moment of connecting. Checking a name first and letting the
 * download look it up again would let a website answer "public" the first time and "internal" the second (DNS
 * rebinding); here the address that's checked is the address that's connected to.
 */
function guardedLookup(hostname: string, options: LookupOptions, cb: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void) {
  dnsLookup(hostname, { ...options, all: true }, (err, addrs) => {
    if (err) return cb(err, "", 4);
    const list = addrs as LookupAddress[];
    const bad = !list.length || list.some((a) => isPrivateHost(a.address));
    if (bad) return cb(Object.assign(new Error("The link points to a private address, not a public website."), { code: "EPRIVATE" }), "", 4);
    if (options.all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  });
}

export interface GuardedResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

/**
 * One GET to a public address (no redirects followed: the caller checks each one). The connection only goes to an
 * address checked at connect time, and the body stops at maxBytes.
 */
export function guardedGet(url: URL, opts: { headers?: Record<string, string>; timeoutMs: number; maxBytes: number; signal?: AbortSignal }): Promise<GuardedResponse> {
  return new Promise((resolve, reject) => {
    if (url.protocol !== "https:" && url.protocol !== "http:") return reject(new DownloadError("The link must start with https://"));
    if (url.username || url.password) return reject(new DownloadError("Links with a user name or password can't be used."));
    if (isPrivateHost(url.hostname)) return reject(new DownloadError("The link points to a private address, not a public website."));
    const mod = url.protocol === "https:" ? https : http;
    const req = mod.get(url, { headers: opts.headers, lookup: guardedLookup as never, timeout: opts.timeoutMs, signal: opts.signal }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const status = res.statusCode ?? 0;
      // Redirects and errors: the body isn't needed.
      if (status >= 300) {
        res.resume();
        return resolve({ status, headers: flat(res.headers), body: Buffer.alloc(0) });
      }
      const len = Number(res.headers["content-length"] ?? 0);
      if (len > opts.maxBytes) {
        res.destroy();
        return reject(tooBig(opts.maxBytes));
      }
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > opts.maxBytes) {
          res.destroy();
          reject(tooBig(opts.maxBytes));
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => resolve({ status, headers: flat(res.headers), body: Buffer.concat(chunks) }));
      res.on("error", (e) => reject(new DownloadError(`Couldn't download it: ${e.message}`, true)));
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (e: NodeJS.ErrnoException) =>
      reject(e.code === "EPRIVATE" ? new DownloadError(e.message) : new DownloadError(`Couldn't download it: ${e.message}`, e.code !== "ENOTFOUND")),
    );
  });
}

const tooBig = (maxBytes: number) => new DownloadError(`It's too large (over ${Math.round(maxBytes / 1024 / 1024)} MB).`);
const flat = (h: IncomingHttpHeaders) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v ?? "")]));

/**
 * Downloads a public file, following up to 5 redirects (each one checked), and stops as soon as it passes maxBytes
 * (so a file without a size header can't fill the memory).
 */
export async function safeDownload(url: string, maxBytes: number, timeoutMs = 5 * 60_000): Promise<{ data: Buffer; type: string | null }> {
  const signal = AbortSignal.timeout(timeoutMs);
  let current = new URL(url);
  for (let hop = 0; ; hop++) {
    const res = await guardedGet(current, { timeoutMs, maxBytes, signal });
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      if (hop >= 5) throw new DownloadError("The link redirects too many times.");
      current = new URL(res.headers.location, current);
      continue;
    }
    if (res.status < 200 || res.status >= 300) throw new DownloadError(`Couldn't download it (HTTP ${res.status}).`, res.status >= 500 || res.status === 429);
    return { data: res.body, type: res.headers["content-type"]?.split(";")[0].trim() || null };
  }
}
