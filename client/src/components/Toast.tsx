import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "./Icons";

interface ToastItem {
  id: number;
  title: string;
  detail?: string;
  bad?: boolean;
  /** A neutral note or a warning (not a success, not an error). */
  tone?: "info" | "warn";
  /** A button in the toast, e.g. Undo. Pressing it closes the toast. */
  action?: { label: string; onClick: () => void };
  /** How long it stays, in ms. */
  ms?: number;
  /**
   * Called when it goes without its action being pressed (timed out, dismissed, pushed out by newer toasts, or the
   * person signing out). It may return a promise: signing out waits for it, so the change goes with this session.
   */
  onGone?: () => void | Promise<unknown>;
}

const Ctx = createContext<(t: Omit<ToastItem, "id">) => void>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  // Each toast's timer, and the time it has left. While the pointer is over the toasts or focus is in one (e.g. on
  // Undo), the timers stop, so nobody loses a message or its Undo while reading or reaching for it.
  const timers = useRef(new Map<number, { timer?: number; due: number; left: number }>());
  const paused = useRef(false);
  const hover = useRef(false);
  const focus = useRef(false);
  const gone = useRef(new Map<number, () => void | Promise<unknown>>());
  const withAction = useRef(new Set<number>());
  const remove = useCallback((id: number, viaAction = false) => {
    window.clearTimeout(timers.current.get(id)?.timer);
    timers.current.delete(id);
    const after = gone.current.get(id);
    gone.current.delete(id);
    withAction.current.delete(id);
    if (!viaAction) after?.();
    setItems((xs) => xs.filter((x) => x.id !== id));
  }, []);
  const push = useCallback(
    (t: Omit<ToastItem, "id">) => {
      const id = Date.now() + Math.random();
      setItems((xs) => [...xs, { ...t, id }]);
      const ms = t.ms ?? (t.bad ? 8000 : 4500);
      timers.current.set(id, { due: Date.now() + ms, left: ms, timer: paused.current ? undefined : window.setTimeout(() => remove(id), ms) });
      if (t.onGone) gone.current.set(id, t.onGone);
      if (t.action) withAction.current.add(id);
      // At most four at a time. Plain messages make room first, so a burst of messages doesn't end an Undo early. Only
      // when the toasts with Undo alone are more than four does the oldest of them go: its Undo lapses, as it would
      // when its time is up (the change it was holding back goes ahead).
      const live = [...timers.current.keys()];
      let extra = live.length - 4;
      for (const old of live) {
        if (extra <= 0) break;
        // Never the one just added (it would vanish before anyone saw it).
        if (old !== id && !withAction.current.has(old)) {
          remove(old);
          extra--;
        }
      }
      for (const old of live) {
        if (extra <= 0) break;
        if (old !== id && timers.current.has(old)) {
          remove(old);
          extra--;
        }
      }
    },
    [remove],
  );
  const pauseOrResume = () => {
    const stop = hover.current || focus.current;
    if (stop === paused.current) return;
    paused.current = stop;
    const now = Date.now();
    timers.current.forEach((x, id) => {
      if (stop) {
        window.clearTimeout(x.timer);
        x.timer = undefined;
        x.left = Math.max(0, x.due - now);
      } else {
        // Back from a pause: at least a moment more, so a toast doesn't vanish the instant the pointer leaves.
        const left = Math.max(x.left, 1500);
        x.due = now + left;
        x.timer = window.setTimeout(() => remove(id), left);
      }
    });
  };
  // Signing out: every message goes. One with Undo can't be undone any more, so the change it was holding back is made
  // now, while the session is still open ("app-signing-out" comes before the sign-out request, which waits for these).
  useEffect(() => {
    const clear = (e: Event) => {
      const detail = (e as CustomEvent<{ waits?: Promise<unknown>[]; flushed?: number } | null>).detail;
      const waits = detail?.waits;
      const steps = [...gone.current.values()];
      // Told to lib/auth: if signing out then fails, the person learns these can't be undone any more.
      if (detail && steps.length) detail.flushed = (detail.flushed ?? 0) + steps.length;
      timers.current.forEach((x) => window.clearTimeout(x.timer));
      timers.current.clear();
      gone.current.clear();
      withAction.current.clear();
      setItems([]);
      for (const step of steps) {
        try {
          const p = step();
          if (p && typeof (p as Promise<unknown>).then === "function") waits?.push(Promise.resolve(p).catch(() => undefined));
        } catch {
          // One failing step doesn't stop the others.
        }
      }
    };
    window.addEventListener("app-signing-out", clear);
    window.addEventListener("app-signed-out", clear);
    return () => {
      window.removeEventListener("app-signing-out", clear);
      window.removeEventListener("app-signed-out", clear);
    };
  }, []);
  // A toast with focus in it was closed (Undo or ×): no blur event comes for a removed button, so check here.
  const stack = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focus.current && !stack.current?.contains(document.activeElement)) {
      focus.current = false;
      pauseOrResume();
    }
  });
  return (
    <Ctx.Provider value={push}>
      {children}
      <div
        ref={stack}
        className="toast-stack"
        role="status"
        aria-live="polite"
        onMouseEnter={() => {
          hover.current = true;
          pauseOrResume();
        }}
        onMouseLeave={() => {
          hover.current = false;
          pauseOrResume();
        }}
        onFocus={() => {
          focus.current = true;
          pauseOrResume();
        }}
        onBlur={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          focus.current = false;
          pauseOrResume();
        }}
      >
        {items.map((t) => (
          <div key={t.id} className="toast">
            <span className={`tick ${t.bad ? "bad" : (t.tone ?? "")}`}>
              <Icon name={t.bad || t.tone === "warn" ? "alert" : t.tone === "info" ? "bell" : "check"} size={14} />
            </span>
            <div className="t">
              {t.title}
              {t.detail && <span>{t.detail}</span>}
            </div>
            {t.action && (
              <button
                type="button"
                className="toast-action"
                onClick={() => {
                  t.action!.onClick();
                  remove(t.id, true);
                }}
              >
                {t.action.label}
              </button>
            )}
            <button type="button" className="toast-close" aria-label="Dismiss" onClick={() => remove(t.id)}>
              ×
            </button>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

/** Stable across renders, so pages can list `toast` in effect dependencies. */
export function useToast() {
  const push = useContext(Ctx);
  return useMemo(
    () => ({
      ok: (title: string, detail?: string) => push({ title, detail }),
      err: (title: string, detail?: string) => push({ title, detail, bad: true }),
      /** Neither success nor error: something to know (e.g. "approved, but not queued"). */
      info: (title: string, detail?: string) => push({ title, detail, tone: "info", ms: 6500 }),
      warn: (title: string, detail?: string) => push({ title, detail, tone: "warn", ms: 8000 }),
      /**
       * A message with an Undo button, shown for `ms` (default 6 seconds; longer while the pointer or focus is on it).
       * `onGone` runs when it closes without Undo, so the change is made only once Undo can no longer be pressed.
       */
      undo: (title: string, onUndo: () => void, ms = 6000, onGone?: () => void | Promise<unknown>) => push({ title, action: { label: "Undo", onClick: onUndo }, ms, onGone }),
    }),
    [push],
  );
}
