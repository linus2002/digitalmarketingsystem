import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Link, useNavigate } from "react-router-dom";
import { notePending, notificationClears } from "../lib/noteDeletes";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { THEMES, useTheme } from "../lib/theme";
import { ago, BUSINESS_TZ_LABEL, fmtBiz, fromBizInput, initials } from "../lib/format";
import { useToast } from "./Toast";
import { Icon, type IconName } from "./Icons";
import { Button, Check, IconButton, Modal, Seg, TextField } from "./ui";
import { BOTS, BotFace, type BotName, type Mood } from "./BotArt";
import "../styles/topbar.css";

// Top navigation bar: notes (personal to-dos), notifications (incl. messages from the AI bots by name) and the user menu.

interface Notification {
  id: number;
  bot: BotName | null;
  kind: string;
  level: "info" | "good" | "warn" | "bad";
  title: string;
  body: string | null;
  link: string | null;
  read_at: string | null;
  created_at: string;
}

interface Note {
  id: number;
  text: string;
  done: boolean;
  due_at: string | null;
  done_at: string | null;
  created_at: string;
}

const POLL_MS = 30_000;

/** Closes a popover on outside click or Escape (focus goes back to the button). */
function usePopover(open: boolean, close: () => void, wrap: RefObject<HTMLElement | null>, button: RefObject<HTMLButtonElement | null>) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        close();
        button.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close, wrap, button]);
}

/** Initials in a solid circle, like the account button in most web apps. */




export function InitialsAvatar({ name, size = 32 }: { name?: string | null; size?: number }) {
  return (
    <span className="ini-av" style={{ width: size, height: size, fontSize: Math.round(size * 0.36) }} aria-hidden="true">
      {initials(name)}
    </span>
  );
}

// ---------------------------------------------------------------- notifications

const KIND_ICON: Record<string, IconName> = {
  "post.review": "eye",
  "post.approved": "check",
  "post.changes": "edit",
  "post.published": "globe",
  "post.failed": "alert",
  "lead.assigned": "inbox",
  "post.compliance": "shield",
  "post.evergreen": "refresh",
  "comment.inquiry": "msg",
  "platform.expiring": "alert",
};
const LEVEL_MOOD: Record<Notification["level"], Mood> = { info: "neutral", good: "happy", warn: "alert", bad: "sad" };

function useNotifications() {
  const toast = useToast();
  const [items, setItems] = useState<Notification[]>([]);
  const [unread, setUnread] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const lastMax = useRef<number | null>(null);
  // markRead needs the current list to tell whether the notification was still unread.
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const load = useCallback(async () => {
    try {
      const r = await api<{ items: Notification[]; unread: number }>("/notifications", { query: { limit: 30 } });
      // Not the ones cleared a moment ago and still in their Undo time.
      setItems(r.items.filter((n) => !notificationClears.has(n.id)));
      setUnread(r.unread);
      setLoaded(true);
      const max = r.items.reduce((m, n) => Math.max(m, n.id), 0);
      // Pop up anything new since the last check (not on the first load).
      if (lastMax.current !== null) {
        r.items
          .filter((n) => n.id > (lastMax.current ?? 0) && !n.read_at)
          .slice(0, 3)
          .reverse()
          .forEach((n) => {
            // The toast's tone follows the notification's level: a failed post isn't a green tick.
            const show = n.level === "bad" ? toast.err : n.level === "warn" ? toast.warn : n.level === "good" ? toast.ok : toast.info;
            show(n.bot && n.title !== BOTS[n.bot].name ? `${BOTS[n.bot].name}: ${n.title}` : n.title, n.body ?? undefined);
          });
      }
      lastMax.current = Math.max(lastMax.current ?? 0, max);
    } catch {
      /* signed out or offline: try again next time */
    }
  }, [toast]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_MS);
    const onVis = () => document.visibilityState === "visible" && void load();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [load]);

  const markRead = useCallback(async (id: number) => {
    // Opening one that was already read must not lower the unread count.
    const wasUnread = itemsRef.current.some((n) => n.id === id && !n.read_at);
    setItems((xs) => xs.map((n) => (n.id === id && !n.read_at ? { ...n, read_at: new Date().toISOString() } : n)));
    if (wasUnread) setUnread((u) => Math.max(0, u - 1));
    await api(`/notifications/${id}/read`, { body: {} }).catch(() => undefined);
  }, []);
  const markAll = useCallback(async () => {
    setItems((xs) => xs.map((n) => (n.read_at ? n : { ...n, read_at: new Date().toISOString() })));
    setUnread(0);
    await api("/notifications/read-all", { body: {} }).catch(() => undefined);
  }, []);
  // Like notes: hidden at once, deleted only when Undo can no longer be pressed. Only the ones shown as read now are
  // deleted (not ones read meanwhile, or in another tab).
  const clearRead = useCallback(async () => {
    // Worked out from the list as it is now (not inside a state updater, which React may run later).
    const before = itemsRef.current;
    const removed = before.filter((n) => n.read_at);
    const ids = removed.map((n) => n.id);
    if (!ids.length) return;
    setItems((xs) => xs.filter((n) => !ids.includes(n.id)));
    for (const id of ids) notificationClears.add(id);
    toast.undo(
      "Read notifications cleared",
      () => {
        for (const id of ids) notificationClears.cancel(id);
        // Put back only the cleared ones, in their old places; anything that arrived meanwhile stays.
        const order = new Map(before.map((n, i) => [n.id, i]));
        setItems((xs) => [...xs, ...removed.filter((r) => !xs.some((x) => x.id === r.id))].sort((a, b) => (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1)));
      },
      6000,
      () => {
        // Not undone, and not already sent on sign-out or close.
        const mine = ids.filter((id) => notificationClears.take(id));
        // Returned, so signing out waits for it.
        if (mine.length) return api("/notifications/read", { method: "DELETE", body: { ids: mine } }).catch(() => undefined);
      },
    );
  }, [toast]);

  return { items, unread, loaded, load, markRead, markAll, clearRead };
}

function NotificationsMenu() {
  const n = useNotifications();
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  usePopover(open, close, wrap, btn);

  const toggle = () => {
    setOpen((o) => !o);
    if (!open) void n.load();
  };
  const go = (item: Notification) => {
    void n.markRead(item.id);
    setOpen(false);
    // Back from there returns here (named after this page), not to the list the item belongs to.
    if (item.link) nav(item.link, { state: { from: { to: `${window.location.pathname}${window.location.search}`, label: document.title.split(" · ")[0] || "Back" } } });
  };

  return (
    <div className="tb-wrap" ref={wrap}>
      <button
        ref={btn}
        type="button"
        className="tb-btn"
        aria-label={n.unread ? `Notifications, ${n.unread} unread` : "Notifications"}
        title="Notifications"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={toggle}
      >
        <Icon name="bell" />
        {n.unread > 0 && <span className="tb-badge">{n.unread > 99 ? "99+" : n.unread}</span>}
      </button>
      {open && (
        <div className="tb-pop tb-notif" role="dialog" aria-label="Notifications">
          <div className="tb-pop-head">
            <b>Notifications</b>
            {n.unread > 0 && (
              <button type="button" className="linkish small" onClick={() => void n.markAll()}>
                Mark all as read
              </button>
            )}
          </div>
          {!n.loaded ? (
            <p className="muted tb-empty">Loading…</p>
          ) : !n.items.length ? (
            <div className="tb-empty">
              <BotFace bot="checker" mood="happy" size={56} />
              <p className="mb0">You're all caught up.</p>
              <p className="muted small mt0">The bots and your team will let you know here when something needs you.</p>
            </div>
          ) : (
            <ul className="tb-list">
              {n.items.map((item) => (
                <li key={item.id}>
                  <button type="button" className={`tb-item ${item.read_at ? "" : "unread"} lvl-${item.level}`} onClick={() => go(item)}>
                    {item.bot ? (
                      <BotFace bot={item.bot} mood={LEVEL_MOOD[item.level]} size={30} />
                    ) : (
                      <span className={`tb-ico lvl-${item.level}`}>
                        <Icon name={KIND_ICON[item.kind] ?? "bell"} />
                      </span>
                    )}
                    <span className="grow">
                      {/* What happened first; the bot that did it as a small label. */}
                      <b>{item.title}</b>
                      {/* The bot's name as a label, unless it's the title already. */}
                      {item.bot && item.title !== BOTS[item.bot].name && <span className="tb-bot">{BOTS[item.bot].name}</span>}
                      {item.body && <span className="tb-body">{item.body}</span>}
                      <span className="tb-time">{ago(item.created_at)}</span>
                    </span>
                    {!item.read_at && (
                      <span className="tb-dot">
                        <span className="sr-only">Unread</span>
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {n.items.some((i) => i.read_at) && (
            <div className="tb-pop-foot">
              <button type="button" className="linkish small" onClick={() => void n.clearRead()}>
                Clear read notifications
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- notes

function useNotes() {
  const [notes, setNotes] = useState<Note[]>([]);
  const [loaded, setLoaded] = useState(false);
  const load = useCallback(async () => {
    try {
      const r = await api<{ notes: Note[] }>("/notes");
      // Not the ones deleted a moment ago and still in their Undo time.
      setNotes(r.notes.filter((n) => !notePending.has(n.id)));
      setLoaded(true);
    } catch {
      /* try again when the notes are opened */
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  return { notes, setNotes, loaded, load };
}

function NotesModal({ store, onClose }: { store: ReturnType<typeof useNotes>; onClose: () => void }) {
  const toast = useToast();
  const [view, setView] = useState<"open" | "done">("open");
  const [text, setText] = useState("");
  const [due, setDue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [editText, setEditText] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const now = Date.now();
  // A note being changed in place, with text that differs from what's saved.
  const editingNote = editing !== null ? store.notes.find((n) => n.id === editing) : undefined;
  const editDirty = !!editingNote && editText.trim() !== editingNote.text;
  const open = store.notes.filter((n) => !n.done);
  const done = store.notes.filter((n) => n.done);
  const list = view === "open" ? open : done;

  async function add() {
    if (!text.trim()) {
      setError("Write something first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ note: Note }>("/notes", { body: { text: text.trim(), due_at: fromBizInput(due) } });
      store.setNotes((xs) => [r.note, ...xs]);
      setText("");
      setDue("");
      setView("open");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function update(id: number, patch: Partial<Pick<Note, "done" | "text" | "due_at">>) {
    const was = store.notes.find((n) => n.id === id);
    store.setNotes((xs) => xs.map((n) => (n.id === id ? { ...n, ...patch } : n)));
    try {
      const r = await api<{ note: Note }>(`/notes/${id}`, { method: "PATCH", body: patch });
      store.setNotes((xs) => xs.map((n) => (n.id === id ? r.note : n)));
    } catch (e) {
      // Only this note goes back (not the whole list: a note deleted meanwhile mustn't come back).
      if (was) store.setNotes((xs) => xs.map((n) => (n.id === id ? was : n)));
      toast.err("Couldn't update the note", (e as Error).message);
    }
  }
  /** Hides the note at once; it's only deleted after a few seconds, so Undo can bring it back. */
  function remove(id: number) {
    const gone = store.notes.find((n) => n.id === id);
    if (!gone) return;
    const putBack = () => store.setNotes((xs) => (xs.some((n) => n.id === id) ? xs : [...xs, gone].sort((p, q) => p.id - q.id)));
    store.setNotes((xs) => xs.filter((n) => n.id !== id));
    notePending.add(id);
    // Deleted on the server only once the toast closes without Undo (its timer pauses while it's being pointed at).
    toast.undo(
      "Note deleted",
      () => {
        notePending.cancel(id);
        putBack();
      },
      6000,
      async () => {
        // Already sent (signing out, closing the tab): nothing more to do.
        if (!notePending.take(id)) return;
        try {
          await api(`/notes/${id}`, { method: "DELETE" });
        } catch (e) {
          putBack();
          toast.err("Couldn't delete the note", (e as Error).message);
        }
      },
    );
  }
  /** Like a single note, finished ones are hidden at once and deleted only when Undo can't be pressed any more. */
  function clearDone() {
    const before = store.notes;
    const done = before.filter((n) => n.done);
    if (!done.length) return;
    store.setNotes((xs) => xs.filter((n) => !n.done));
    const putBack = (which: Note[]) => store.setNotes((xs) => [...xs, ...which.filter((d) => !xs.some((x) => x.id === d.id))].sort((p, q) => p.id - q.id));
    for (const n of done) notePending.add(n.id);
    toast.undo(
      `${done.length} finished note${done.length === 1 ? "" : "s"} cleared`,
      () => {
        for (const n of done) notePending.cancel(n.id);
        putBack(done);
      },
      6000,
      async () => {
        // Only these notes (one ticked meanwhile isn't swept away), and if one fails only the ones not yet deleted
        // come back. Ones already sent (signing out, closing the tab) are skipped.
        const left = done.filter((n) => notePending.take(n.id));
        try {
          while (left.length) {
            await api(`/notes/${left[0].id}`, { method: "DELETE" });
            left.shift();
          }
        } catch (e) {
          putBack(left);
          toast.err("Couldn't clear all the finished notes", (e as Error).message);
        }
      },
    );
  }

  return (
    // Notes save as soon as they're added or ticked, so only ask before closing when there's unsaved text: in the
    // new-note box, or in a note being changed.
    <Modal title="My notes" onClose={onClose} wide guardInput={text.trim() !== "" || editDirty}>
      <p className="muted mt0">Your own to-do list: only you can see it.</p>
      <form
        className="notes-add"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <TextField label="What do you need to do?" value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. Approve this week's bot posts" error={error} autoFocus />
        <TextField label={`Due (${BUSINESS_TZ_LABEL})`} optional type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} />
        <Button variant="primary" icon="plus" type="submit" loading={busy}>
          Add
        </Button>
      </form>
      <div className="spread mt16">
        <Seg
          label="Show"
          value={view}
          onChange={setView}
          options={[
            { value: "open", label: "To do", n: open.length },
            { value: "done", label: "Done", n: done.length },
          ]}
        />
        {view === "done" && done.length > 0 && (
          <Button size="sm" variant="quiet" icon="trash" onClick={() => void clearDone()}>
            Clear finished
          </Button>
        )}
      </div>
      {!store.loaded ? (
        <p className="muted">Loading…</p>
      ) : !list.length ? (
        <p className="muted notes-empty">{view === "open" ? "Nothing to do. Add a note above." : "Nothing finished yet."}</p>
      ) : (
        <ul className="notes-list">
          {list.map((n) => {
            const overdue = !n.done && n.due_at && new Date(n.due_at).getTime() < now;
            return (
              <li key={n.id} className={n.done ? "done" : ""}>
                <Check label={<span className="sr-only">{n.done ? "Mark as not done" : "Mark as done"}</span>} checked={n.done} onChange={(v) => void update(n.id, { done: v })} />
                <div className="grow">
                  {editing === n.id ? (
                    <form
                      className="row"
                      style={{ gap: 6 }}
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!editText.trim()) {
                          setEditError("Write something, or delete the note with the bin button.");
                          return;
                        }
                        if (editText.trim() !== n.text) void update(n.id, { text: editText.trim() });
                        setEditing(null);
                        setEditError(null);
                      }}
                    >
                      <input
                        className="input"
                        style={{ height: 36 }}
                        value={editText}
                        onChange={(e) => {
                          setEditText(e.target.value);
                          setEditError(null);
                        }}
                        onKeyDown={(e) => {
                          // Escape here stops changing the note (keeping it as it was), not the whole window.
                          if (e.key === "Escape") {
                            e.nativeEvent.stopPropagation();
                            setEditing(null);
                            setEditError(null);
                          }
                        }}
                        aria-label="Edit note"
                        aria-invalid={!!editError || undefined}
                        aria-describedby={editError ? `note-edit-err-${n.id}` : undefined}
                        autoFocus
                      />
                      <Button size="sm" variant="soft" type="submit">
                        Save
                      </Button>
                    </form>
                  ) : (
                    <span className="note-text">{n.text}</span>
                  )}
                  {editing === n.id && editError && (
                    <span className="note-meta" style={{ color: "var(--bad)" }} id={`note-edit-err-${n.id}`} role="alert">
                      {editError}
                    </span>
                  )}
                  <span className={`note-meta ${overdue ? "overdue" : ""}`}>
                    {n.done ? `Done ${ago(n.done_at)}` : n.due_at ? `${overdue ? "Overdue · " : "Due "}${fmtBiz(n.due_at)}` : `Added ${ago(n.created_at)}`}
                  </span>
                </div>
                {!n.done && editing !== n.id && (
                  <IconButton
                    icon="edit"
                    label="Edit"
                    onClick={() => {
                      setEditing(n.id);
                      setEditText(n.text);
                      setEditError(null);
                    }}
                  />
                )}
                <IconButton icon="trash" label="Delete" danger onClick={() => remove(n.id)} />
              </li>
            );
          })}
        </ul>
      )}
    </Modal>
  );
}

function NotesButton() {
  const store = useNotes();
  const [open, setOpen] = useState(false);
  const openCount = store.notes.filter((n) => !n.done).length;
  const overdue = store.notes.some((n) => !n.done && n.due_at && new Date(n.due_at).getTime() < Date.now());
  return (
    <>
      <button
        type="button"
        className="tb-btn"
        aria-label={openCount ? `My notes, ${openCount} to do` : "My notes"}
        title="My notes"
        aria-haspopup="dialog"
        onClick={() => {
          setOpen(true);
          void store.load();
        }}
      >
        <Icon name="note" />
        {openCount > 0 && <span className={`tb-badge ${overdue ? "" : "soft"}`}>{openCount}</span>}
      </button>
      {open && <NotesModal store={store} onClose={() => setOpen(false)} />}
    </>
  );
}

// ---------------------------------------------------------------- user menu

function UserMenu({ org }: { org: string }) {
  const { user, can, logout } = useAuth();
  const [theme, setTheme] = useTheme();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  usePopover(open, close, wrap, btn);
  if (!user) return null;
  const item = (to: string, icon: IconName, label: string) => (
    <Link to={to} className="tb-menu-item" onClick={close}>
      <Icon name={icon} />
      {label}
    </Link>
  );
  return (
    <div className="tb-wrap" ref={wrap}>
      <button ref={btn} type="button" className="tb-avatar-btn" aria-label={`Account menu for ${user.name}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <InitialsAvatar name={user.name} />
      </button>
      {open && (
        <div className="tb-pop tb-user" role="dialog" aria-label="Account">
          <div className="tb-user-head">
            <InitialsAvatar name={user.name} size={52} />
            <div className="grow">
              <b>{user.name}</b>
              <span className="muted">{user.email}</span>
              <span className="muted">{org}</span>
            </div>
          </div>
          <div className="tb-role">{user.roleLabel}</div>
          <div className="tb-theme" role="group" aria-labelledby="tb-theme-label">
            <span id="tb-theme-label" className="tb-theme-label">
              Theme
            </span>
            <div className="seg seg-grid tb-theme-seg">
              {THEMES.map((t) => (
                <button key={t.value} type="button" aria-pressed={theme === t.value} onClick={() => setTheme(t.value)}>
                  {t.label}
                </button>
              ))}
            </div>
          </div>
          <div className="tb-menu">
            {item("/account", "users", "Your account")}
            {(can("settings.manage") || can("settings.brand")) && item("/settings", "settings", "Settings")}
            {/* The pharmaceutical team's one settings page, by its own name (as in the sidebar). */}
            {!can("settings.manage") && !can("settings.brand") && can("posts.compliance_signoff") && item("/settings", "settings", "Compliance rules")}
            <button
              type="button"
              className="tb-menu-item"
              onClick={() => {
                close();
                void logout();
              }}
            >
              <Icon name="logout" />
              Sign out
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- the bar

export function TopBar({ org, start }: { org: string; start?: ReactNode }) {
  const today = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Manila", weekday: "long", day: "numeric", month: "long" }).format(new Date());
  return (
    <header className="appbar">
      <div className="appbar-start">
        {start}
        <span className="appbar-date">{today}</span>
      </div>
      <div className="appbar-end">
        <NotesButton />
        <NotificationsMenu />
        <span className="appbar-sep" aria-hidden="true" />
        <UserMenu org={org} />
      </div>
    </header>
  );
}
