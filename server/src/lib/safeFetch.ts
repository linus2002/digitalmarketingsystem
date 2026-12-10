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
    const c = Number(v4[3]);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
      // Special-use ranges: IETF protocol assignments, documentation and benchmarking networks.
      (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)
    );
  }
  if (h.includes(":")) {
    const w = ipv6Words(h);
    if (!w) return true; // not a valid address: refused rather than guessed at
    const v4of = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    const zeros = (n: number) => w.slice(0, n).every((x) => x === 0);
    // IPv4 inside IPv6 is judged as the IPv4 address: mapped (::ffff:a.b.c.d), compatible (::a.b.c.d),
    // NAT64 (64:ff9b::/96 and 64:ff9b:1::/48), 6to4 (2002::/16) and Teredo (2001::/32, the client address inverted).
    if (zeros(5) && w[5] === 0xffff) return isPrivateHost(v4of(w[6], w[7]));
    if (zeros(6)) return w[6] === 0 && w[7] <= 1 ? true : isPrivateHost(v4of(w[6], w[7]));
    if (w[0] === 0x64 && w[1] === 0xff9b) return w[2] === 1 || isPrivateHost(v4of(w[6], w[7]));
    if (w[0] === 0x2002) return isPrivateHost(v4of(w[1], w[2]));
    if (w[0] === 0x2001 && w[1] === 0) return isPrivateHost(v4of(w[6] ^ 0xffff, w[7] ^ 0xffff));
    return (
      (w[0] & 0xfe00) === 0xfc00 || // unique local
      (w[0] & 0xffc0) === 0xfe80 || // link-local
      (w[0] & 0xffc0) === 0xfec0 || // site-local (old)
      (w[0] & 0xff00) === 0xff00 || // multicast
      (w[0] === 0x100 && w[1] === 0 && w[2] === 0 && w[3] === 0) || // discard
      (w[0] === 0x2001 && w[1] === 0xdb8) // documentation
    );
  }
  return false;
}

/** An IPv6 address as its 8 numbers, or null if it isn't one. Handles "::" and a trailing dotted IPv4 part. */
export function ipv6Words(h: string): number[] | null {
  let s = h.split("%")[0];
  const dotted = s.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number);
    if ([a, b, c, d].some((x) => x > 255)) return null;
    s = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const part = (x: string) => (x ? x.split(":") : []);
  const head = part(halves[0]);
  const tail = halves.length === 2 ? part(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const all = [...head, ...Array(fill).fill("0"), ...tail];
  if (all.length !== 8 || all.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return all.map((x) => parseInt(x, 16));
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
