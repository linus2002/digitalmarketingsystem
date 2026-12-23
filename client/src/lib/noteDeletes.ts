// Notes waiting out their Undo time before they're deleted on the server (see My notes in TopBar).
// If the person signs out or the tab closes meanwhile, the deletes are sent at once: they did delete those notes.
// A delete that was already sent this way is skipped when its Undo time later ends (no 401 or 404 afterwards).

import { expectUserHeaders } from "./api";

const pending = new Set<number>();

export const notePending = {
  add: (id: number) => pending.add(id),
  /** Undo pressed: it won't be deleted. */
  cancel: (id: number) => pending.delete(id),
  /** Waiting to be deleted (so a reload from the server doesn't show it again meanwhile). */
  has: (id: number) => pending.has(id),
  /** True when this delete is still ours to send (not undone, not already sent on sign-out or close). */
  take: (id: number) => pending.delete(id),
};

/** Sends every waiting delete now. Awaited before signing out, so they go with this session. */
export async function flushNoteDeletes(): Promise<void> {
  const ids = [...pending];
  pending.clear();
  await Promise.all(ids.map((id) => fetch(`/api/notes/${id}`, { method: "DELETE", credentials: "same-origin", keepalive: true, headers: expectUserHeaders() }).catch(() => undefined)));
}

if (typeof window !== "undefined") window.addEventListener("pagehide", () => void flushNoteDeletes());

// The same for "Clear read" notifications: cleared at once, deleted when Undo can no longer be pressed, and sent at
// once on sign-out or close.
const clears = new Set<number>();

export const notificationClears = {
  add: (id: number) => clears.add(id),
  cancel: (id: number) => clears.delete(id),
  has: (id: number) => clears.has(id),
  take: (id: number) => clears.delete(id),
};

export async function flushNotificationClears(): Promise<void> {
  const ids = [...clears];
  clears.clear();
  if (!ids.length) return;
  await fetch("/api/notifications/read", {
    method: "DELETE",
    credentials: "same-origin",
    keepalive: true,
    // Sent as the person who cleared them: refused if someone else has signed in since.
    headers: { "Content-Type": "application/json", ...expectUserHeaders() },
    body: JSON.stringify({ ids }),
  }).catch(() => undefined);
}

if (typeof window !== "undefined") window.addEventListener("pagehide", () => void flushNotificationClears());
