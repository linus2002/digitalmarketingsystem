import { useCallback, useEffect, useRef, useState } from "react";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
    /** The server's own name for what went wrong, when it gives one (e.g. "user-changed"). */
    public code?: string,
  ) {
    super(message);
  }
}

/** The request was refused because someone else signed in in another tab (nothing was done). */
export const isUserChanged = (e: unknown) => e instanceof ApiError && e.status === 409 && e.code === "user-changed";

type Query = Record<string, string | number | boolean | undefined | null>;

/** status 0: the server couldn't be reached at all (stopped, restarting, or the network is down). */
export const OFFLINE_MESSAGE = "Can't reach the server right now. It may be restarting; this page keeps trying and fills in when it's back.";
export const isOffline = (e: unknown) => e instanceof ApiError && e.status === 0;
/** Worth trying again later: the server was unreachable or had a temporary problem. */
export const isTransient = (e: unknown) => e instanceof ApiError && (e.status === 0 || e.status === 429 || e.status >= 500);

// The app-wide "can't reach the server" banner (Layout) listens for these.
let offline = false;
function setOffline(v: boolean) {
  if (v === offline) return;
  offline = v;
  window.dispatchEvent(new Event(v ? "server-offline" : "server-online"));
}
export const serverOffline = () => offline;

/**
 * The signed-in person's role as the app last loaded it (set by lib/auth). The server sends the role it sees with
 * every signed-in answer (X-User-Role); when the two differ, an administrator changed it meanwhile, and "role-changed"
 * tells lib/auth to reload what this person may do.
 */
let knownRole: string | null = null;
export function setKnownRole(role: string | null) {
  knownRole = role;
}

/**
 * The signed-in person's id as the app loaded it (set by lib/auth). The server sends whose session answered
 * (X-User-Id); a different id means someone else signed in in another tab (the session cookie is shared), and
 * "user-changed" tells lib/auth to start this tab afresh rather than show one person while acting as another.
 */
let knownUserId: number | null = null;
export function setKnownUser(id: number | null) {
  knownUserId = id;
}

/**
 * Requests that say whose page sent them (X-Expect-User), so the server refuses them, before doing anything, when the
 * shared session now belongs to someone else. Not sign-in and "who am I": they're how the app learns who's signed in.
 */
const expectsUser = (path: string) => !path.startsWith("/auth/login") && !path.startsWith("/auth/me") && !path.startsWith("/public/");

/**
 * The X-Expect-User header for requests sent without api() (uploads, keepalive deletes, streams), so they're refused
 * too, rather than done as someone who signed in in another tab. Empty until the signed-in person is known.
 */
export function expectUserHeaders(): Record<string, string> {
  return knownUserId !== null ? { "X-Expect-User": String(knownUserId) } : {};
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function once<T>(url: string, path: string, opts: { method?: string; body?: unknown }): Promise<T> {
  let res: Response;
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (knownUserId !== null && expectsUser(path)) headers["X-Expect-User"] = String(knownUserId);
  try {
    res = await fetch(url, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      credentials: "same-origin",
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    setOffline(true);
    throw new ApiError(0, OFFLINE_MESSAGE);
  }
  const json = res.headers.get("content-type")?.includes("application/json");
  // The API always answers in JSON. A 5xx without JSON comes from in between (the dev server's proxy, a gateway)
  // when the API itself is down: that's "unreachable", not an error in the request.
  if (!json && (res.status >= 500 || res.status === 0)) {
    setOffline(true);
    throw new ApiError(0, OFFLINE_MESSAGE);
  }
  setOffline(false);
  const role = res.headers.get("X-User-Role");
  if (role && knownRole && role !== knownRole) {
    knownRole = role;
    window.dispatchEvent(new Event("role-changed"));
  }
  // Sign-in, sign-out and "who am I" sort out a change of person themselves (lib/auth).
  const userId = Number(res.headers.get("X-User-Id"));
  if (userId && knownUserId !== null && userId !== knownUserId && !path.startsWith("/auth/")) {
    window.dispatchEvent(new Event("user-changed"));
  }
  const data = json ? await res.json().catch(() => null) : null;
  if (!res.ok) {
    // Refused because someone else signed in in another tab: nothing was done as them. lib/auth starts this tab afresh
    // (or, while this tab is signing out, simply doesn't send anything more as that person).
    if (res.status === 409 && data?.code === "user-changed") {
      window.dispatchEvent(new Event("user-changed"));
      throw new ApiError(409, data?.error ?? "Someone else signed in on this computer in another tab. Nothing was changed.", data?.details, "user-changed");
    }
    if (res.status === 401 && !path.startsWith("/auth/")) window.dispatchEvent(new Event("session-expired"));
    // Not allowed: the role may have changed since the app loaded it (lib/auth checks, at most now and then).
    if (res.status === 403 && !path.startsWith("/auth/")) window.dispatchEvent(new Event("permission-denied"));
    throw new ApiError(res.status, data?.error ?? `Something went wrong on the server (error ${res.status}). Try again in a moment.`, data?.details, data?.code);
  }
  return data as T;
}

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown; query?: Query; /** One try only, even for a read. */ once?: boolean } = {}): Promise<T> {
  let url = `/api${path}`;
  if (opts.query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query)) if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
    const s = qs.toString();
    if (s) url += `?${s}`;
  }
  const read = !opts.once && (opts.method ?? (opts.body !== undefined ? "POST" : "GET")) === "GET";
  // Reads are safe to repeat: if the server was unreachable, try twice more (1 s, then 3 s) before giving up.
  // Changes (POST/PATCH/DELETE) are never repeated automatically.
  for (let attempt = 0; ; attempt++) {
    try {
      return await once<T>(url, path, opts);
    } catch (e) {
      if (!read || !isOffline(e) || attempt >= 2) throw e;
      await wait(attempt === 0 ? 1000 : 3000);
    }
  }
}

/**
 * Loads data on mount and whenever deps change. If loading fails because the server was unreachable or had a
 * temporary problem, it tries again on its own (5 s, 10 s, 20 s … every 30 s at most) and as soon as the
 * server is reachable again, keeping whatever was already shown.
 */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The HTTP status of the last failure (404 gone, 403 not allowed…), so a page can say what happened. */
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);
  const retryTimer = useRef<number | null>(null);
  const retryDelay = useRef(5000);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(fn, deps);
  const reload = useCallback(async () => {
    const id = ++seq.current;
    if (retryTimer.current) window.clearTimeout(retryTimer.current);
    retryTimer.current = null;
    setLoading(true);
    try {
      const d = await run();
      if (id === seq.current) {
        setData(d);
        setError(null);
        setErrorStatus(null);
        retryDelay.current = 5000;
      }
    } catch (e) {
      if (id === seq.current) {
        setError((e as Error).message);
        setErrorStatus(e instanceof ApiError ? e.status : null);
        if (isTransient(e)) {
          const ms = retryDelay.current;
          retryDelay.current = Math.min(ms * 2, 30_000);
          retryTimer.current = window.setTimeout(() => {
            if (id === seq.current) void reload();
          }, ms);
        }
      }
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [run]);
  useEffect(() => {
    void reload();
  }, [reload]);
  // Back online, or signed in again after the session ended: reload straight away what couldn't be loaded.
  const errorRef = useRef(error);
  errorRef.current = error;
  useEffect(() => {
    const on = () => {
      if (errorRef.current) {
        retryDelay.current = 5000;
        void reload();
      }
    };
    window.addEventListener("server-online", on);
    window.addEventListener("signed-in-again", on);
    return () => {
      window.removeEventListener("server-online", on);
      window.removeEventListener("signed-in-again", on);
      if (retryTimer.current) window.clearTimeout(retryTimer.current);
    };
  }, [reload]);
  return { data, error, errorStatus, loading, reload, setData };
}
