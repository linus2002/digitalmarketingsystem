import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { api, ApiError, setKnownRole } from "./api";
import { flushNoteDeletes, flushNotificationClears } from "./noteDeletes";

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
}

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [ready, setReady] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const userRef = useRef<User | null>(null);
  userRef.current = user;
  const navigate = useNavigate();
  const loc = useLocation();
  // What the server says this person may do is compared on every answer (lib/api).
  useEffect(() => setKnownRole(user?.role ?? null), [user?.role]);

  useEffect(() => {
    api<{ user: User }>("/auth/me")
      .then((r) => setUser(r.user))
      .catch(() => setUser(null))
      .finally(() => setReady(true));
    // Keep the current page (and whatever was typed into it); ask to sign in again over it.
    const onExpired = () => {
      if (userRef.current) setSessionExpired(true);
    };
    window.addEventListener("session-expired", onExpired);
    return () => window.removeEventListener("session-expired", onExpired);
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const r = await api<{ user: User }>("/auth/login", { body: { email, password } });
    const before = userRef.current;
    setSessionExpired(false);
    if (before && before.id !== r.user.id) {
      // Someone else signed in on the expired page: don't show them the previous person's screen.
      window.location.assign("/");
      return;
    }
    setUser(r.user);
    // The same person again: panels that failed with "your session has ended" load again.
    if (before) window.dispatchEvent(new Event("signed-in-again"));
  }, []);

  const outRef = useRef(false);
  const signOutNow = useCallback(async () => {
    if (outRef.current) return;
    outRef.current = true;
    // Notes deleted in the last few seconds go now, while this session can still delete them.
    await Promise.all([flushNoteDeletes(), flushNotificationClears()]).catch(() => undefined);
    // Messages with Undo belong to this session: gone with it (their changes were sent above, or are dropped).
    window.dispatchEvent(new Event("app-signed-out"));
    await api("/auth/logout", { method: "POST" }).catch(() => undefined);
    setSessionExpired(false);
    setUser(null);
    // The sign-in page, with no "carry on where you were": the next person starts at home, not on this person's
    // last record.
    navigate("/login", { replace: true, state: null });
    outRef.current = false;
  }, [navigate]);

  const logout = useCallback(
    async (opts?: { confirmed?: boolean }) => {
      if (opts?.confirmed || !userRef.current) return signOutNow();
      // Leave the page first: a page with unsaved changes asks, and only once it's left (below) is the person signed out.
      await navigate("/login", { replace: true, state: { signingOut: true } });
    },
    [navigate, signOutNow],
  );
  // The page was left on the way to signing out (nobody chose "Stay"): sign out now.
  const signingOut = !!(loc.state as { signingOut?: boolean } | null)?.signingOut;
  useEffect(() => {
    if (signingOut && userRef.current) void signOutNow();
  }, [signingOut, loc.key, signOutNow]);

  const refresh = useCallback(async () => {
    try {
      const r = await api<{ user: User }>("/auth/me");
      setUser(r.user);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401 && userRef.current) setSessionExpired(true);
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
    window.addEventListener("role-changed", onRole);
    window.addEventListener("permission-denied", onDenied);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("role-changed", onRole);
      window.removeEventListener("permission-denied", onDenied);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  const can = useCallback((perm: string) => !!user?.permissions.includes(perm), [user]);

  return <Ctx.Provider value={{ user, ready, login, logout, can, sessionExpired, refresh }}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAuth outside AuthProvider");
  return v;
}
