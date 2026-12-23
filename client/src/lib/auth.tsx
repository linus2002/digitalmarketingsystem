import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate, type Location } from "react-router-dom";
import { api, ApiError, isUserChanged, setKnownRole, setKnownUser } from "./api";
import { flushNoteDeletes, flushNotificationClears } from "./noteDeletes";
import { Button, Modal } from "../components/ui";

/**
 * True while this tab is leaving the signed-in app for good (a sign-out the person already agreed to, or a reload after
 * someone else signed in). "Leave without saving?" (LeaveGuard) doesn't ask then: the person already answered, or
 * there's nothing of theirs to keep.
 */
let leavingNow = false;
export function isSigningOut(): boolean {
  return leavingNow;
}

/** A fresh start at home for a different person: nothing of the previous person's page is carried over. */
function reloadHome() {
  leavingNow = true;
  window.location.assign("/");
}

const wait = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

/**
 * Telling this browser's other tabs that the person signed out here (a shared pharmacy computer): they stop showing
 * the page at once instead of whenever they next ask the server. BroadcastChannel, or a localStorage "storage" event
 * where that's missing.
 */
const AUTH_CHANNEL = "dm-auth";
const SIGNED_OUT_KEY = "dm-signed-out";
type AuthMessage = { type: "signed-out"; userId: number | null; at: number };
const authChannel: BroadcastChannel | null = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(AUTH_CHANNEL) : null;
function announceSignedOut(userId: number | null) {
  const msg: AuthMessage = { type: "signed-out", userId, at: Date.now() };
  if (authChannel) {
    try {
      authChannel.postMessage(msg);
      return;
    } catch {
      /* fall back below */
    }
  }
  try {
    window.localStorage.setItem(SIGNED_OUT_KEY, JSON.stringify(msg));
    window.localStorage.removeItem(SIGNED_OUT_KEY);
  } catch {
    /* storage turned off: the other tabs find out at their next request */
  }
}

/** Detail of the "app-signing-out" event: listeners (the toasts' Undo steps) add what they're still sending. */
export interface SigningOutDetail {
  waits: Promise<unknown>[];
  /** How many changes held back by Undo were made now (their Undo buttons are gone). */
  flushed?: number;
}

export interface User {
  id: number;
  email: string;
  name: string;
  role: string;
  roleLabel: string;
  permissions: string[];
  /** An administrator set this password: the person chooses their own before anything else. */
  mustChangePassword?: boolean;
}

interface AuthState {
  user: User | null;
  ready: boolean;
  login: (email: string, password: string) => Promise<void>;
  /**
   * Signs out and goes to the sign-in page. It first leaves the current page the usual way, so a page with unsaved
   * changes asks "Leave without saving?" (and staying keeps the person signed in). `confirmed`: the person already
   * agreed to lose unsaved work (e.g. in the "sign in again" dialog), so it signs out at once.
   */
  logout: (opts?: { confirmed?: boolean }) => Promise<void>;
  can: (perm: string) => boolean;
  /** True when the server said the session ended while someone was using the app. The page stays mounted
   *  (so unsaved work survives) and a sign-in dialog is shown over it. */
  sessionExpired: boolean;
  /** Reloads the signed-in user (e.g. after they changed their own name). */
  refresh: () => Promise<void>;
  /** A sign-out is under way in this tab (for the "Signing out…" screen). Not kept over a reload. */
  signingOut?: boolean;
}

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [ready, setReady] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  /** Ending the session right now (sending what's left, then signing out on the server). */
  const [ending, setEnding] = useState(false);
  /** Signing out on the server failed: the person is still signed in. `left`: the page they were on, already left. */
  /** `flushed`: changes held back by Undo were made on the way, so they can't be undone any more. */
  const [outFailed, setOutFailed] = useState<{ left: Location | null; flushed: boolean } | null>(null);
  const userRef = useRef<User | null>(null);
  userRef.current = user;
  const expiredRef = useRef(sessionExpired);
  expiredRef.current = sessionExpired;
  const navigate = useNavigate();
  const loc = useLocation();
  // What the server says this person may do is compared on every answer (lib/api).
  useEffect(() => setKnownRole(user?.role ?? null), [user?.role]);
  // And whose session answers: someone else signing in in another tab shows on the next answer (lib/api).
  useEffect(() => setKnownUser(user?.id ?? null), [user?.id]);
  // Signed out: the next pages may ask before leaving again.
  useEffect(() => {
    if (!user) leavingNow = false;
  }, [user]);

  const outRef = useRef(false);

  useEffect(() => {
    api<{ user: User }>("/auth/me")
      .then((r) => setUser(r.user))
      .catch(() => setUser(null))
      .finally(() => setReady(true));
    // Keep the current page (and whatever was typed into it); ask to sign in again over it.
    const onExpired = () => {
      if (userRef.current && !outRef.current) setSessionExpired(true);
    };
    window.addEventListener("session-expired", onExpired);
    // Signed out in another tab of this browser: the session is gone for this tab too. The page is hidden behind the
    // "sign in again" dialog straight away (App), and stays mounted, so the same person signing back in loses nothing.
    const onSignedOutElsewhere = () => {
      if (userRef.current && !outRef.current && !leavingNow) setSessionExpired(true);
    };
    const onChannel = (e: MessageEvent<AuthMessage>) => {
      if (e.data?.type === "signed-out") onSignedOutElsewhere();
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === SIGNED_OUT_KEY && e.newValue) onSignedOutElsewhere();
    };
    authChannel?.addEventListener("message", onChannel);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("session-expired", onExpired);
      authChannel?.removeEventListener("message", onChannel);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const r = await api<{ user: User }>("/auth/login", { body: { email, password } });
    const before = userRef.current;
    if (before && before.id !== r.user.id) {
      // Someone else signed in on the expired page: a fresh start at home, without the previous person's screen. The
      // sign-in dialog stays over the page until the browser has moved on, and the page can't hold it back with
      // "Leave without saving?" (choosing Stay would leave the previous person's page open in the new person's session).
      reloadHome();
      return;
    }
    // The same person again.
    setSessionExpired(false);
    setUser(r.user);
    // Panels that failed with "your session has ended" load again.
    if (before) window.dispatchEvent(new Event("signed-in-again"));
  }, []);

  /**
   * Sends what this session still owes (changes held back by Undo messages, deleted notes, cleared notifications),
   * then ends the session on the server. False when the server couldn't be reached (tried twice).
   */
  const endSession = useCallback(async (): Promise<{ ok: boolean; flushed: boolean; ended?: boolean }> => {
    // Whose session the browser holds now. Someone else signed in in another tab meanwhile (the cookie is shared):
    // nothing this person left waiting is sent as them, and their session isn't ended either (it isn't this person's).
    // This person is already signed out of it, so that counts as done. (One quick try: offline, carry on as usual.)
    try {
      const me = await api<{ user: User }>("/auth/me", { once: true });
      if (userRef.current && me.user.id !== userRef.current.id) return { ok: true, flushed: false, ended: false };
    } catch {
      /* signed out already, or unreachable: carry on */
    }
    const detail: SigningOutDetail = { waits: [], flushed: 0 };
    // Messages with Undo go now, and the change each one held back is made, while this session can still make it.
    window.dispatchEvent(new CustomEvent<SigningOutDetail>("app-signing-out", { detail }));
    detail.waits.push(flushNoteDeletes(), flushNotificationClears());
    // Not forever: a hung request mustn't keep someone from signing out.
    await Promise.race([Promise.allSettled(detail.waits), wait(8000)]);
    const flushed = (detail.flushed ?? 0) > 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await api("/auth/logout", { method: "POST" });
        return { ok: true, flushed, ended: true };
      } catch (e) {
        // Already signed out on the server: that's what was wanted.
        if (e instanceof ApiError && e.status === 401) return { ok: true, flushed, ended: true };
        // Someone else's session now: not this person's to end.
        if (isUserChanged(e)) return { ok: true, flushed, ended: false };
        if (attempt === 0) await wait(700);
      }
    }
    // The server already said the session ended (the "sign in again" dialog): there's nothing left to end there, so
    // signing out here is enough, even when the server can't be reached now.
    return { ok: expiredRef.current, flushed, ended: expiredRef.current };
  }, []);

  /**
   * Signs out now. `left`: the page the person was on, when it was already left on the way here (the avatar menu's
   * sign-out); if signing out fails they're taken back to it. Without it the page is still on screen, and it's only
   * left once the server has signed them out.
   */
  const signOutNow = useCallback(
    async (left: Location | null) => {
      if (outRef.current) return;
      outRef.current = true;
      setEnding(true);
      try {
        const ended = await endSession();
        if (!ended.ok) {
          // Still signed in on the server (the cookie still works): don't pretend otherwise.
          setOutFailed({ left, flushed: ended.flushed });
          return;
        }
        // Signed out. Off the page first (it can't ask "Leave without saving?" now: the person already agreed, or it's
        // already been left), then the sign-in page, with no "carry on where you were": the next person starts at
        // home, not on this person's last record.
        leavingNow = true;
        // The other tabs stop showing this person's page now (only when it was this person's session that ended).
        if (ended.ended) announceSignedOut(userRef.current?.id ?? null);
        setOutFailed(null);
        setSessionExpired(false);
        await navigate("/login", { replace: true, state: null });
        setUser(null);
        window.dispatchEvent(new Event("app-signed-out"));
      } finally {
        outRef.current = false;
        setEnding(false);
      }
    },
    [endSession, navigate],
  );

  /** Waiting for the page to be left on the way to signing out (the avatar menu's sign-out). Only in this tab's memory. */
  const pendingOut = useRef<Location | null>(null);
  const locRef = useRef(loc);
  locRef.current = loc;

  const logout = useCallback(
    async (opts?: { confirmed?: boolean }) => {
      if (!userRef.current) {
        await navigate("/login", { replace: true, state: null });
        return;
      }
      if (opts?.confirmed) return signOutNow(null);
      // Leave the page first: a page with unsaved changes asks, and only once it's left (below) is the person signed
      // out. Choosing Stay keeps them signed in, on the page.
      pendingOut.current = locRef.current;
      await navigate("/login", { replace: true, state: { signingOut: true } });
    },
    [navigate, signOutNow],
  );

  // The page was left on the way to signing out (nobody chose "Stay"): sign out now. The marker in the address's
  // history state alone isn't enough (it survives a reload): this tab must have asked to sign out just now.
  const onWayOut = loc.pathname === "/login" && !!(loc.state as { signingOut?: boolean } | null)?.signingOut;
  const awaitingOut = onWayOut && pendingOut.current !== null;
  useEffect(() => {
    if (!pendingOut.current) return;
    if (!onWayOut) {
      // Went somewhere else instead (Stay, then another link): no sign-out waiting any more.
      pendingOut.current = null;
      return;
    }
    const left = pendingOut.current;
    pendingOut.current = null;
    if (userRef.current) void signOutNow(left);
  }, [onWayOut, loc.key, signOutNow]);

  /** "Stay signed in" after signing out failed: back to the page they were on, if it was left. */
  const stayIn = () => {
    const left = outFailed?.left;
    setOutFailed(null);
    if (left) void navigate({ pathname: left.pathname, search: left.search, hash: left.hash }, { replace: true, state: left.state });
  };

  const refresh = useCallback(async () => {
    if (outRef.current) return;
    try {
      const r = await api<{ user: User }>("/auth/me");
      // Signed out (or signing out) while waiting: the answer is from before, so it mustn't bring the person back.
      if (outRef.current || leavingNow || !userRef.current) return;
      const cur = userRef.current;
      // Someone else signed in (in another tab: the session is shared). Their account isn't shown on this person's
      // page: a fresh start at home, with nothing of the previous page carried over.
      if (cur && r.user.id !== cur.id) {
        reloadHome();
        return;
      }
      setUser(r.user);
    } catch (e) {
      // Signed out meanwhile: ask to sign in again over the page, as when any other request finds the session over.
      if (e instanceof ApiError && e.status === 401 && userRef.current && !outRef.current && !leavingNow) setSessionExpired(true);
    }
  }, []);

  // A change of role by an administrator shows without reloading the page: when the server's answers carry a different
  // role (lib/api), after a "not allowed" (at most once a minute), and when the person comes back to the tab (at most
  // every 5 minutes), the signed-in user is loaded again, so the menu and buttons match what they may do now.
  useEffect(() => {
    let last = Date.now();
    const check = (minGap: number) => () => {
      if (!userRef.current || Date.now() - last < minGap) return;
      last = Date.now();
      void refresh();
    };
    const onRole = check(0);
    const onDenied = check(60_000);
    const onFocus = check(5 * 60_000);
    const onVisible = () => document.visibilityState === "visible" && onFocus();
    // Someone else's session answered (they signed in in another tab): a fresh start at home, as in refresh. Not while
    // this tab is signing out: its own sign-out sorts that out.
    const onUser = () => {
      if (userRef.current && !outRef.current && !leavingNow) reloadHome();
    };
    window.addEventListener("user-changed", onUser);
    window.addEventListener("role-changed", onRole);
    window.addEventListener("permission-denied", onDenied);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("user-changed", onUser);
      window.removeEventListener("role-changed", onRole);
      window.removeEventListener("permission-denied", onDenied);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  const can = useCallback((perm: string) => !!user?.permissions.includes(perm), [user]);

  const signingOut = ending || !!outFailed || awaitingOut;

  return (
    <Ctx.Provider value={{ user, ready, login, logout, can, sessionExpired, refresh, signingOut }}>
      {children}
      {outFailed && (
        <Modal
          title="Couldn't sign you out"
          onClose={stayIn}
          dismissible={false}
          onTop
          actions={
            <>
              <Button variant="quiet" disabled={ending} onClick={stayIn}>
                Stay signed in
              </Button>
              <Button variant="primary" loading={ending} onClick={() => void signOutNow(outFailed.left)}>
                Try again
              </Button>
            </>
          }
        >
          <p style={{ margin: 0 }}>
            We couldn't reach the server, so you're still signed in on this computer. Check your connection and try again. If you're on a shared computer,
            don't leave until you've signed out.
          </p>
          {outFailed.flushed && (
            <p style={{ margin: "8px 0 0" }}>
              Changes that were waiting with an Undo button were sent before signing out, so they can't be undone from here any more.
            </p>
          )}
        </Modal>
      )}
    </Ctx.Provider>
  );
}

export function useAuth() {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAuth outside AuthProvider");
  return v;
}
