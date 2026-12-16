import { useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { api, useLoad } from "../lib/api";
import { useAuth } from "../lib/auth";
import { bizToday, BUSINESS_TZ_LABEL, fmtBiz, fromBizInput, soonTodayPh, toBizInput } from "../lib/format";
import { DOW_SHORT, EVENT_KIND, fmtDay, fmtHHMM, fmtRange, type CalEvent, type Series, type Slot, type Upcoming } from "../lib/schedule";
import { useToast } from "./Toast";
import { Icon } from "./Icons";
import { PLATFORM, PLATFORM_KEYS, PlatformIcon, type PlatformKey } from "./Platforms";
import { Alert, Button, Check, ConfirmModal, IconButton, Modal, SelectField, Switch, Tag, TextArea, TextField } from "./ui";
import "../styles/posts.css";

/** "Back to the calendar" as it was: the same view, period and filter (they're kept in the calendar's address). */
const useFromHere = () => {
  const loc = useLocation();
  return { from: { to: `/calendar${loc.search}`, label: "Post calendar" } };
};
const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const announcePause = () => window.dispatchEvent(new Event("publishing-pause-changed"));

/** The little label for a date on a calendar day: kind colour, title. */
export function EventTag({ ev, compact }: { ev: CalEvent; compact?: boolean }) {
  return (
    <span className={`cal-ev k-${ev.kind}`} title={`${ev.title} · ${EVENT_KIND[ev.kind].label}${ev.start !== ev.end ? ` · ${fmtRange(ev.start, ev.end)}` : ""}${ev.note ? `\n${ev.note}` : ""}`}>
      {ev.kind === "blackout" && <Icon name="alert" size={11} />}
      {compact && ev.kind === "payday" ? "Payday" : ev.title}
    </span>
  );
}

// ---------------------------------------------------------------- pause switch

interface PauseState {
  paused: boolean;
  reason?: string | null;
  byName?: string | null;
  at?: string | null;
  overdue: number;
}

/** "Pause all publishing" / "Resume publishing", for people who can schedule. Shows the state to everyone else. */
export function PauseControl() {
  const { can } = useAuth();
  const toast = useToast();
  const state = useLoad(() => api<PauseState>("/schedule/pause"), []);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [overdue, setOverdue] = useState<"hold" | "publish">("hold");
  const [busy, setBusy] = useState(false);
  const s = state.data;
  if (!s || !can("posts.schedule")) return null;

  async function act() {
    setBusy(true);
    try {
      if (s!.paused) {
        const r = await api<{ held: number }>("/schedule/resume", { body: { overdue } });
        toast.ok("Publishing resumed", r.held ? `${plural(r.held, "post")} that were due are waiting for a new time.` : undefined);
      } else {
        await api("/schedule/pause", { body: { reason: reason.trim() } });
        toast.ok("Publishing paused", "Nothing goes out until you resume it.");
      }
      setOpen(false);
      setReason("");
      announcePause();
      await state.reload();
    } catch (e) {
      toast.err("That didn't work", (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant={s.paused ? "primary" : "secondary"} icon={s.paused ? "refresh" : "alert"} onClick={() => void state.reload().then(() => setOpen(true))}>
        {s.paused ? "Resume publishing" : "Pause all publishing"}
      </Button>
      {open && (
        <Modal
          title={s.paused ? "Resume publishing?" : "Pause all publishing?"}
          onClose={() => setOpen(false)}
          actions={
            <>
              <Button variant="quiet" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button variant={s.paused ? "primary" : "danger"} loading={busy} disabled={!s.paused && reason.trim().length < 3} onClick={() => void act()}>
                {s.paused ? "Resume publishing" : "Pause everything"}
              </Button>
            </>
          }
        >
          {s.paused ? (
            <div className="stackv">
              <p className="mt0">
                Paused {s.byName ? `by ${s.byName}` : ""}
                {s.at ? ` on ${fmtBiz(s.at)}` : ""}
                {s.reason ? `: ${s.reason}` : ""}.
              </p>
              {s.overdue > 0 ? (
                <>
                  <Alert tone="warn" title={`${plural(s.overdue, "post")} came due while paused`}>
                    Choose what happens to them.
                  </Alert>
                  <Check type="radio" name="overdue" checked={overdue === "hold"} onChange={() => setOverdue("hold")} label="Hold them: they go back to approved and wait for a new time (safer)" />
                  <Check type="radio" name="overdue" checked={overdue === "publish"} onChange={() => setOverdue("publish")} label="Publish them now, one after another" />
                </>
              ) : (
                <p className="muted mt0">No posts came due while paused. Everything else goes out at its time.</p>
              )}
            </div>
          ) : (
            <div className="stackv">
              <p className="warn-line mt0">Nothing is published on any platform until someone resumes. Use it for a recall, a crisis or a national tragedy.</p>
              <TextArea label="Why" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={300} autoFocus hint="Everyone who works with posts sees this on every page." />
            </div>
          )}
        </Modal>
      )}
    </>
  );
}

// ---------------------------------------------------------------- coming up

/** Awareness dates and our own dates in the next 60 days, and whether anything is planned for them. */
export function UpcomingPanel({ onOpenDay, version = 0 }: { onOpenDay: (day: string) => void; version?: number }) {
  const { can } = useAuth();
  const nav = useNavigate();
  const from = useFromHere();
  const { data, error, reload } = useLoad(() => api<{ events: Upcoming[] }>("/schedule/upcoming", { query: { days: 60 } }), [version]);
  const list = (data?.events ?? []).filter((e) => e.kind !== "season").slice(0, 8);
  if (error && !data)
    return (
      <section className="board cal-upcoming" aria-label="Coming up">
        <p className="muted mt0">
          "Coming up" couldn't be loaded.{" "}
          <button type="button" className="btn btn-quiet btn-sm" onClick={() => void reload()}>
            Try again
          </button>
        </p>
      </section>
    );
  if (!list.length) return null;
  return (
    <section className="board cal-upcoming" aria-label="Coming up">
      <div className="spread" style={{ marginBottom: 10 }}>
        <h3 className="mt0" style={{ marginBottom: 0 }}>
          Coming up
        </h3>
        <span className="note mt0">Next 60 days</span>
      </div>
      <ul>
        {list.map((e) => (
          <li key={e.key}>
            <button type="button" className="cal-up-day" onClick={() => onOpenDay(e.start)}>
              <b>{fmtDay(e.start)}</b>
              <small>in {plural(e.inDays, "day")}</small>
            </button>
            <span className="grow">
              <EventTag ev={e} />
              {e.planned ? <Tag tone="good">{plural(e.planned, "post")} planned</Tag> : <Tag tone="warn">Nothing planned</Tag>}
            </span>
            {can("posts.edit") && !e.planned && (
              <Button size="sm" variant="soft" icon="plus" onClick={() => nav(`/posts/new?date=${e.start}`, { state: from })}>
                Plan a post
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------- our dates and no-post dates

/** A post a new no-post date holds (from the server, after adding one). */
interface HeldPost {
  id: number;
  title: string;
  status: string;
  at: string;
}
type DateForm = { title: string; kind: string; start: string; end: string; yearly: boolean; note: string };
const blankDate = (): DateForm => ({ title: "", kind: "custom", start: "", end: "", yearly: false, note: "" });
/** A team date in the Dates window; noOccurrence: yearly, with no days in the shown year (start/end are its next ones). */
type OwnDate = CalEvent & { noOccurrence?: boolean };
const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
/** A yearly date's days in a year, as the server works them out (29 Feb: a start moves to 1 Mar, an end to 28 Feb). */
function occurrenceIn(start: string, end: string, year: number): { start: string; end: string } | null {
  const across = Number(end.slice(0, 4)) - Number(start.slice(0, 4));
  const at = (y: number, mmdd: string, side: "start" | "end") => (mmdd === "02-29" && !isLeap(y) ? (side === "start" ? `${y}-03-01` : `${y}-02-28`) : `${y}-${mmdd}`);
  const s = at(year, start.slice(5), "start");
  const e = at(year + across, end.slice(5), "end");
  return e < s ? null : { start: s, end: e };
}

/** The team's own dates and no-post dates: list, add, change, remove. */
export function DatesModal({ year, onClose, onChanged }: { year: number; onClose: () => void; onChanged: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const from = useFromHere();
  // missing: also yearly dates with no days this year (only 29 Feb, outside a leap year), so they can be changed too.
  const list = useLoad(() => api<{ events: OwnDate[] }>("/schedule/events", { query: { from: `${year}-01-01`, to: `${year}-12-31`, missing: "1" } }), [year]);
  // One row per date: a yearly date that crosses New Year touches this year twice (its end in January, its start in
  // December); the one that starts this year is shown.
  const own = useMemo(() => {
    const byId = new Map<number, OwnDate>();
    for (const e of list.data?.events ?? []) {
      if (e.builtIn || e.id == null) continue;
      const had = byId.get(e.id);
      if (!had || (!had.start.startsWith(String(year)) && e.start.startsWith(String(year)))) byId.set(e.id, e);
    }
    return [...byId.values()].sort((a, b) => a.start.localeCompare(b.start) || a.title.localeCompare(b.title));
  }, [list.data, year]);
  const canBlackout = can("posts.approve");
  // A plain date unless a no-post date is picked on purpose (it holds posts back).
  const [f, setF] = useState<DateForm>(blankDate);
  /** The date being changed (the form above is used for it), or null when adding. */
  const [editing, setEditing] = useState<OwnDate | null>(null);
  /** The days the form moved to when "Every year" was turned off while changing a yearly date (to undo if turned on again). */
  const [movedTo, setMovedTo] = useState<{ start: string; end: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState<CalEvent | null>(null);
  /** Posts a no-post date just added (or changed) holds, so whoever added it sees them. */
  const [held, setHeld] = useState<{ title: string; posts: HeldPost[] } | null>(null);

  async function run<T>(label: string, fn: () => Promise<T>, ok: string): Promise<T | null> {
    setBusy(label);
    try {
      const r = await fn();
      toast.ok(ok);
      await list.reload();
      onChanged();
      return r;
    } catch (e) {
      toast.err("That didn't work", (e as Error).message);
      return null;
    } finally {
      setBusy(null);
    }
  }
  const showHeld = (title: string, r: { affected?: HeldPost[] } | null) => setHeld(r?.affected?.length ? { title, posts: r.affected } : null);
  const end = f.end || f.start;
  const valid = f.title.trim() && /^\d{4}-\d{2}-\d{2}$/.test(f.start) && end >= f.start;
  const body = () => ({ title: f.title.trim(), kind: f.kind, start_day: f.start, end_day: end, yearly: f.yearly, note: f.note.trim() || null });

  async function remove(e: CalEvent) {
    const ok = await run(`del-${e.id}`, () => api(`/schedule/events/${e.id}`, { method: "DELETE" }), e.kind === "blackout" ? "No-post date removed" : "Date removed");
    setRemoving(null);
    if (ok === null) return;
    if (editing?.id === e.id) {
      setEditing(null);
      setF(blankDate());
    }
    // Put back as it was (as a new date with the same details).
    toast.undo(`"${e.title}" removed`, () =>
      void api("/schedule/events", { body: { title: e.title, kind: e.kind, start_day: e.storedStart ?? e.start, end_day: e.storedEnd ?? e.end, yearly: !!e.yearly, note: e.note ?? null } })
        .then(() => {
          toast.ok("Date put back");
          void list.reload();
          onChanged();
        })
        .catch((err) => toast.err("Couldn't put it back", (err as Error).message)),
    );
  }
  const startEdit = (e: OwnDate) => {
    setHeld(null);
    setEditing(e);
    setMovedTo(null);
    // The saved days, not the shown year's (a yearly 29 Feb shows as 28 Feb or 1 Mar in other years).
    const start = e.storedStart ?? e.start;
    const end = e.storedEnd ?? e.end;
    setF({ title: e.title, kind: e.kind, start, end: end === start ? "" : end, yearly: !!e.yearly, note: e.note ?? "" });
  };
  /**
   * "Every year" turned off while changing a yearly date: the saved days may be an earlier year's, so the date moves to
   * the shown year's days (or, with none this year, its next ones). It would otherwise become a one-off in a past year
   * and quietly stop holding posts. Turned on again: back to the saved days, unless they were changed meanwhile.
   */
  const setYearly = (v: boolean) => {
    if (!editing?.yearly) return setF({ ...f, yearly: v });
    if (v) {
      const back = movedTo && f.start === movedTo.start && (f.end || f.start) === movedTo.end;
      setMovedTo(null);
      if (back) {
        const start = editing.storedStart ?? editing.start;
        const end = editing.storedEnd ?? editing.end;
        return setF({ ...f, yearly: true, start, end: end === start ? "" : end });
      }
      return setF({ ...f, yearly: true });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.start)) return setF({ ...f, yearly: false });
    const target = editing.noOccurrence ? Number(editing.start.slice(0, 4)) : year;
    const occ = occurrenceIn(f.start, f.end || f.start, target);
    if (!occ) return setF({ ...f, yearly: false });
    setMovedTo(occ);
    setF({ ...f, yearly: false, start: occ.start, end: occ.end === occ.start ? "" : occ.end });
  };
  /** Changing a yearly date into a one-off: the year it will be in, said plainly. */
  const onlyIn = editing?.yearly && !f.yearly && /^\d{4}/.test(f.start) ? f.start.slice(0, 4) : null;
  const mayChange = (e: CalEvent) => can("campaigns.manage") && (e.kind !== "blackout" || canBlackout);

  return (
    <Modal title={`Dates, ${year}`} onClose={onClose} wide guardInput={false}>
      <div className="stackv" style={{ gap: 16 }}>
        <p className="muted mt0">
          Awareness days, Philippine holidays and paydays are built in. Add your own dates here (a launch, a sale), and <b>no-post dates</b>: nothing is published on
          them unless someone who approves posts allows it for one post.
        </p>
        {held && (
          <Alert tone="warn" title={`${plural(held.posts.length, "post")} planned on ${held.title}`}>
            They won't go out on that day unless someone who approves posts allows it. Move them, or open each to decide.
            <ul className="cal-held">
              {held.posts.map((p) => (
                <li key={p.id}>
                  <Link to={`/posts/${p.id}`} state={from}>
                    {p.title}
                  </Link>{" "}
                  <span className="small muted">· {fmtBiz(p.at)}</span>
                </li>
              ))}
            </ul>
          </Alert>
        )}
        {own.length ? (
          <ul className="cal-dates">
            {own.map((e) => (
              <li key={e.id}>
                <EventTag ev={e} />
                <span className="grow muted small">
                  {e.noOccurrence
                    ? (e.storedStart ?? "").slice(5) === "02-29" && (e.storedEnd ?? "").slice(5) === "02-29"
                      ? `Only in leap years · next ${fmtDay(e.start, true)}`
                      : `Not in ${year} · next ${fmtDay(e.start, true)}${e.end !== e.start ? ` – ${fmtDay(e.end, true)}` : ""}`
                    : fmtRange(e.start, e.end)}
                  {e.yearly && !e.noOccurrence ? " · every year" : ""}
                  {e.note ? ` · ${e.note}` : ""}
                </span>
                {mayChange(e) && (
                  <>
                    <Button size="sm" variant="soft" disabled={!!busy} onClick={() => startEdit(e)}>
                      Change
                    </Button>
                    <IconButton
                      icon="trash"
                      label={`Remove ${e.title}`}
                      disabled={!!busy}
                      // A no-post date is asked about first (removing it lets held posts go out); others can be undone.
                      onClick={() => (e.kind === "blackout" ? setRemoving(e) : void remove(e))}
                    />
                  </>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted mt0">{list.loading ? "Loading…" : list.error ? `The dates couldn't be loaded (${list.error}).` : "None yet."}</p>
        )}
        {can("campaigns.manage") && (
          <div className="board soft stackv" style={{ gap: 12 }}>
            <div className="spread">
              <b>{editing ? `Change "${editing.title}"` : "Add a date"}</b>
              {canBlackout && !editing && (
                <Button
                  size="sm"
                  variant="soft"
                  loading={busy === "holy"}
                  onClick={async () => {
                    const r = await run("holy", () => api<{ affected?: HeldPost[] }>("/schedule/events/holy-week", { body: { year } }), `Holy Week ${year} is now a no-post date`);
                    showHeld(`Holy Week ${year}`, r);
                  }}
                >
                  Holy Week {year} as no-post dates
                </Button>
              )}
            </div>
            <div className="grid g2">
              <TextField label="What" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="Election day, Flu vaccine drive…" maxLength={150} />
              <SelectField
                label="Kind"
                value={f.kind}
                onChange={(e) => setF({ ...f, kind: e.target.value })}
                hint={f.kind === "blackout" ? "Nothing is published on these days unless someone who approves posts allows it." : undefined}
                options={[
                  { value: "custom", label: "Our date" },
                  { value: "health", label: "Health awareness" },
                  { value: "holiday", label: "Holiday" },
                  { value: "season", label: "Season" },
                  ...(canBlackout ? [{ value: "blackout", label: "No-post date (holds posts)" }] : []),
                ]}
              />
              <TextField label="From" type="date" value={f.start} onChange={(e) => setF({ ...f, start: e.target.value, end: f.end && f.end < e.target.value ? e.target.value : f.end })} />
              <TextField label="To" optional type="date" value={f.end} min={f.start || undefined} onChange={(e) => setF({ ...f, end: e.target.value })} hint="Leave empty for one day." />
            </div>
            <TextField label="Note" optional value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={1000} />
            <div className="spread">
              <span className="stackv" style={{ gap: 2 }}>
                <Switch label="Every year on these dates" checked={f.yearly} onChange={setYearly} />
                {onlyIn && <span className="small muted">Only in {onlyIn}: no longer every year.</span>}
              </span>
              <span className="row" style={{ gap: 8 }}>
                {editing && (
                  <Button
                    variant="quiet"
                    onClick={() => {
                      setEditing(null);
                      setMovedTo(null);
                      setF(blankDate());
                    }}
                  >
                    Cancel
                  </Button>
                )}
                <Button
                  variant="primary"
                  icon={editing ? "check" : "plus"}
                  disabled={!valid}
                  loading={busy === "add"}
                  onClick={async () => {
                    const title = f.title.trim();
                    const r = await run(
                      "add",
                      () =>
                        editing
                          ? api<{ affected?: HeldPost[] }>(`/schedule/events/${editing.id}`, { method: "PATCH", body: body() })
                          : api<{ affected?: HeldPost[] }>("/schedule/events", { body: body() }),
                      editing ? "Date changed" : f.kind === "blackout" ? "No-post date added" : "Date added",
                    );
                    if (r === null) return;
                    showHeld(title, r);
                    setEditing(null);
                    setMovedTo(null);
                    setF(blankDate());
                  }}
                >
                  {editing ? "Save" : "Add"}
                </Button>
              </span>
            </div>
          </div>
        )}
      </div>
      {removing && (
        <ConfirmModal
          title={`Remove the no-post date "${removing.title}"?`}
          warning={`Posts held for ${fmtRange(removing.start, removing.end)}${removing.yearly ? " (every year)" : ""} can go out again on that day.`}
          confirmLabel="Remove no-post date"
          busy={busy === `del-${removing.id}`}
          onClose={() => setRemoving(null)}
          onConfirm={() => void remove(removing)}
        />
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- recurring series

interface SeriesForm {
  name: string;
  topic: string;
  message: string;
  hashtags: string;
  platforms: PlatformKey[];
  weekdays: number[];
  time: string;
  every: string;
  start: string;
  end: string;
  campaign: string;
}
const blankSeries = (): SeriesForm => ({ name: "", topic: "", message: "", hashtags: "", platforms: ["facebook"], weekdays: [1], time: "09:00", every: "1", start: bizToday(), end: "", campaign: "" });

/** Recurring series ("every Monday 9 AM: Medicine Myth Monday"): they reserve slots on the calendar to fill. */
export function SeriesModal({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const list = useLoad(() => api<{ series: Series[] }>("/schedule/series"), []);
  const campaigns = useLoad(() => api<{ campaigns: { id: number; name: string; status: string }[] }>("/campaigns"), []);
  const [edit, setEdit] = useState<{ id: number | null; f: SeriesForm } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const manage = can("campaigns.manage");
  const [delSeries, setDelSeries] = useState<Series | null>(null);

  async function run(label: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(label);
    try {
      await fn();
      toast.ok(ok);
      await list.reload();
      onChanged();
      return true;
    } catch (e) {
      toast.err("That didn't work", (e as Error).message);
      return false;
    } finally {
      setBusy(null);
    }
  }

  const describe = (s: Series) =>
    `${s.every_weeks > 1 ? `Every ${s.every_weeks} weeks on ` : "Every "}${s.weekdays.map((d) => DOW_SHORT[d]).join(", ")} at ${fmtHHMM(s.time_of_day)}${s.end_day ? `, until ${fmtDay(s.end_day, true)}` : ""}`;

  if (edit) {
    const f = edit.f;
    const set = (patch: Partial<SeriesForm>) => setEdit({ ...edit, f: { ...f, ...patch } });
    const valid = f.name.trim() && f.weekdays.length && /^\d{2}:\d{2}$/.test(f.time) && f.start && f.platforms.length && (!f.end || f.end >= f.start);
    const body = {
      name: f.name.trim(),
      topic: f.topic.trim() || null,
      message: f.message.trim() || null,
      hashtags: f.hashtags.split(/[\s,]+/).filter(Boolean).map((h) => (h.startsWith("#") ? h : `#${h}`)),
      platforms: f.platforms,
      weekdays: f.weekdays,
      time_of_day: f.time,
      every_weeks: Number(f.every) || 1,
      start_day: f.start,
      end_day: f.end || null,
      campaign_id: f.campaign ? Number(f.campaign) : null,
    };
    return (
      <Modal
        key={`edit-${edit.id ?? "new"}`}
        title={edit.id ? "Change series" : "New recurring series"}
        onClose={() => setEdit(null)}
        wide
        actions={
          <>
            <Button variant="quiet" onClick={() => setEdit(null)}>
              Back
            </Button>
            <Button
              variant="primary"
              disabled={!valid}
              loading={busy === "save"}
              onClick={async () => {
                const ok = await run(
                  "save",
                  () => (edit.id ? api(`/schedule/series/${edit.id}`, { method: "PATCH", body }) : api("/schedule/series", { body })),
                  edit.id ? "Series changed: its open slots were updated" : "Series added: its slots are on the calendar",
                );
                if (ok) setEdit(null);
              }}
            >
              {edit.id ? "Save series" : "Add series"}
            </Button>
          </>
        }
      >
        <div className="stackv" style={{ gap: 14 }}>
          <div className="grid g2">
            <TextField label="Name" value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="Medicine Myth Monday" maxLength={150} />
            <SelectField
              label="Campaign"
              optional
              value={f.campaign}
              onChange={(e) => set({ campaign: e.target.value })}
              options={[{ value: "", label: "None" }, ...(campaigns.data?.campaigns ?? []).filter((c) => c.status !== "archived").map((c) => ({ value: c.id, label: c.name }))]}
            />
          </div>
          <div>
            <p className="label">Days</p>
            <div className="seg sch-days" role="group" aria-label="Days of the week">
              {[1, 2, 3, 4, 5, 6, 0].map((d) => (
                <button key={d} type="button" aria-pressed={f.weekdays.includes(d)} onClick={() => set({ weekdays: f.weekdays.includes(d) ? f.weekdays.filter((x) => x !== d) : [...f.weekdays, d] })}>
                  {DOW_SHORT[d]}
                </button>
              ))}
            </div>
          </div>
          <div className="grid g2">
            <TextField label={`Time (${BUSINESS_TZ_LABEL})`} type="time" value={f.time} onChange={(e) => set({ time: e.target.value })} />
            <SelectField
              label="How often"
              value={f.every}
              onChange={(e) => set({ every: e.target.value })}
              options={[1, 2, 3, 4].map((n) => ({ value: String(n), label: n === 1 ? "Every week" : `Every ${n} weeks` }))}
            />
            <TextField label="Starts" type="date" value={f.start} onChange={(e) => set({ start: e.target.value })} />
            <TextField label="Ends" optional type="date" value={f.end} min={f.start} onChange={(e) => set({ end: e.target.value })} hint="Leave empty to keep going until you stop it." />
          </div>
          <div>
            <p className="label">Platforms</p>
            <div className="row" style={{ gap: 14, flexWrap: "wrap" }}>
              {PLATFORM_KEYS.map((p) => (
                <Check key={p} label={PLATFORM[p].short} checked={f.platforms.includes(p)} onChange={(v) => set({ platforms: v ? [...f.platforms, p] : f.platforms.filter((x) => x !== p) })} />
              ))}
            </div>
          </div>
          <TextField label="What it's about" optional value={f.topic} onChange={(e) => set({ topic: e.target.value })} hint="Shown on each slot, as a reminder for the writer." maxLength={1000} />
          <TextArea label="Starting text" optional rows={4} value={f.message} onChange={(e) => set({ message: e.target.value })} hint="Each post written for a slot starts with this text. It still goes through review." />
          <TextField label="Hashtags" optional value={f.hashtags} onChange={(e) => set({ hashtags: e.target.value })} placeholder="#MythMonday #GetMeds" />
        </div>
      </Modal>
    );
  }

  const fromSeries = (s: Series): SeriesForm => ({
    name: s.name,
    topic: s.topic ?? "",
    message: s.message ?? "",
    hashtags: s.hashtags.join(" "),
    platforms: s.platforms as PlatformKey[],
    weekdays: s.weekdays,
    time: s.time_of_day,
    every: String(s.every_weeks),
    start: s.start_day,
    end: s.end_day ?? "",
    campaign: s.campaign_id ? String(s.campaign_id) : "",
  });

  return (
    <Modal key="list" title="Recurring series" onClose={onClose} wide guardInput={false}>
      <div className="stackv" style={{ gap: 14 }}>
        <p className="muted mt0">A series reserves a slot on the calendar every time it comes round (8 weeks ahead). Open a slot to write that week's post.</p>
        {(list.data?.series ?? []).length ? (
          <ul className="cal-dates">
            {list.data!.series.map((s) => (
              <li key={s.id}>
                <span className="grow">
                  <b>{s.name}</b> {!s.active && <Tag tone="mute">Stopped</Tag>}
                  <span className="small muted" style={{ display: "block" }}>
                    {describe(s)}
                    {s.active && s.next_at ? ` · next ${fmtBiz(s.next_at)}` : ""}
                    {s.active ? ` · ${plural(s.open_slots ?? 0, "open slot")}` : ""}
                  </span>
                </span>
                <span className="row" style={{ gap: 4 }}>
                  {s.platforms.map((p) => (
                    <PlatformIcon key={p} p={p as PlatformKey} size={16} />
                  ))}
                </span>
                {manage && (
                  <>
                    <Button size="sm" variant="soft" disabled={!!busy} onClick={() => setEdit({ id: s.id, f: fromSeries(s) })}>
                      Change
                    </Button>
                    <Button
                      size="sm"
                      variant="soft"
                      loading={busy === `act-${s.id}`}
                      onClick={() => void run(`act-${s.id}`, () => api(`/schedule/series/${s.id}`, { method: "PATCH", body: { active: !s.active } }), s.active ? "Series stopped" : "Series started again")}
                    >
                      {s.active ? "Stop" : "Start"}
                    </Button>
                    <IconButton
                      icon="trash"
                      label={`Delete ${s.name}`}
                      disabled={!!busy}
                      onClick={() => setDelSeries(s)}
                    />
                  </>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted mt0">{list.loading ? "Loading…" : "No series yet."}</p>
        )}
        {manage && (
          <div>
            <Button variant="primary" icon="plus" onClick={() => setEdit({ id: null, f: blankSeries() })}>
              New series
            </Button>
          </div>
        )}
      </div>
      {delSeries && (
        <ConfirmModal
          title={`Delete "${delSeries.name}"?`}
          warning="Its open slots go too. Posts already written from it stay."
          confirmLabel="Delete series"
          busy={busy === `del-${delSeries.id}`}
          onClose={() => setDelSeries(null)}
          onConfirm={async () => {
            if (await run(`del-${delSeries.id}`, () => api(`/schedule/series/${delSeries.id}`, { method: "DELETE" }), "Series deleted")) setDelSeries(null);
          }}
        />
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- slots

/** Reserve a slot on a day: a topic and a time, filled with a post later. */
/** 9 AM, or for today the next whole hour (so the default is never already past). */
function defaultTime(day: string) {
  if (day !== bizToday()) return "09:00";
  const h = new Date(Date.now() + 8 * 3_600_000).getUTCHours() + 1;
  return h > 23 ? soonTodayPh() : `${String(h).padStart(2, "0")}:00`;
}

export function ReserveSlot({ day, onDone }: { day: string; onDone: () => void }) {
  const toast = useToast();
  const [topic, setTopic] = useState("");
  const [time, setTime] = useState(() => defaultTime(day));
  const [busy, setBusy] = useState(false);
  const at = fromBizInput(`${day}T${time}`);
  return (
    <div className="board soft stackv" style={{ gap: 10 }}>
      <b>Reserve a slot</b>
      <div className="grid g2">
        <TextField label="Topic" value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="Oncology post" maxLength={200} />
        <TextField label={`Time (${BUSINESS_TZ_LABEL})`} type="time" value={time} onChange={(e) => setTime(e.target.value)} />
      </div>
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <Button
          variant="secondary"
          icon="plus"
          loading={busy}
          disabled={!topic.trim() || !at}
          onClick={async () => {
            setBusy(true);
            try {
              await api("/schedule/slots", { body: { at, topic: topic.trim() } });
              toast.ok("Slot reserved", "Open it from the calendar to write the post.");
              setTopic("");
              onDone();
            } catch (e) {
              toast.err("Couldn't reserve it", (e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          Reserve
        </Button>
      </div>
    </div>
  );
}

/** A reserved slot: write its post, move it, or remove it. */
export function SlotModal({ slot, onClose, onChanged }: { slot: Slot; onClose: () => void; onChanged: () => void }) {
  const { can } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  const from = useFromHere();
  const [when, setWhen] = useState(toBizInput(slot.at));
  // Its time has passed: a post can't be written for it any more (move it to a later time first).
  const past = new Date(slot.at).getTime() < Date.now();
  const [busy, setBusy] = useState<string | null>(null);
  const iso = fromBizInput(when);
  const edit = can("posts.edit");
  async function run(label: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(label);
    try {
      await fn();
      toast.ok(ok);
      onChanged();
      onClose();
    } catch (e) {
      toast.err("That didn't work", (e as Error).message);
    } finally {
      setBusy(null);
    }
  }
  return (
    <Modal
      title={slot.topic}
      onClose={onClose}
      actions={
        <>
          {edit && (
            <Button variant="quiet" icon="trash" loading={busy === "del"} onClick={() => void run("del", () => api(`/schedule/slots/${slot.id}`, { method: "DELETE" }), "Slot removed")}>
              Remove slot
            </Button>
          )}
          {edit && !past && (
            <Button variant="primary" icon="edit" onClick={() => nav(`/posts/new?slot=${slot.id}`, { state: from })}>
              Write the post
            </Button>
          )}
        </>
      }
    >
      <div className="stackv" style={{ gap: 12 }}>
        <p className="mt0">
          Reserved for <b>{fmtBiz(slot.at)}</b> ({BUSINESS_TZ_LABEL})
          {slot.series_name ? ` · part of the series "${slot.series_name}"` : ""}
          {slot.campaign_name ? ` · campaign ${slot.campaign_name}` : ""}.
        </p>
        {past && <Alert tone="warn">This slot's time has passed. Move it to a later time to write its post, or remove it.</Alert>}
        {slot.note && <p className="muted mt0">{slot.note}</p>}
        {!!slot.platforms.length && (
          <div className="row" style={{ gap: 6 }}>
            {slot.platforms.map((p) => (
              <PlatformIcon key={p} p={p as PlatformKey} size={18} label={PLATFORM[p as PlatformKey]?.label} />
            ))}
          </div>
        )}
        {edit && (
          <div className="row" style={{ gap: 8, alignItems: "flex-end" }}>
            <TextField label="Move to" type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
            <Button
              variant="secondary"
              disabled={!iso || iso === new Date(slot.at).toISOString()}
              loading={busy === "move"}
              onClick={() => void run("move", () => api(`/schedule/slots/${slot.id}`, { method: "PATCH", body: { at: iso } }), "Slot moved")}
            >
              Move
            </Button>
          </div>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- the year at a glance

interface YearData {
  year: number;
  days: Record<string, { published: number; planned: number; slots: number }>;
  campaigns: { id: number; name: string; status: string; start_date: string; end_date: string | null }[];
  events: CalEvent[];
}

/** Twelve small months: how full each week is, campaigns as bars, awareness dates and no-post dates. */
export function YearView({ year, onOpenDay }: { year: number; onOpenDay: (day: string) => void }) {
  const { data, error, loading, reload } = useLoad(() => api<YearData>("/schedule/year", { query: { year } }), [year]);
  const today = bizToday();
  const byDay = useMemo(() => {
    const m = new Map<string, CalEvent[]>();
    for (const e of data?.events ?? []) {
      if (e.kind === "season") continue;
      for (let d = e.start; d <= e.end; d = addDays(d, 1)) {
        // Month-long awareness: marked on its first day only, so the month doesn't drown in dots.
        if (e.kind === "health" && e.end > addDays(e.start, 7) && d !== e.start) continue;
        m.set(d, [...(m.get(d) ?? []), e]);
      }
    }
    return m;
  }, [data]);
  if (error && !data)
    return (
      <Alert tone="bad" title="The year couldn't be loaded">
        {error}{" "}
        <button type="button" className="btn btn-quiet btn-sm" onClick={() => void reload()}>
          Try again
        </button>
      </Alert>
    );

  return (
    <div className={`cal-year ${loading ? "is-loading" : ""}`} aria-busy={loading || undefined}>
      {MONTHS.map((name, m) => {
        const first = `${year}-${String(m + 1).padStart(2, "0")}-01`;
        const lead = (new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7;
        const len = new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
        const monthEnd = `${year}-${String(m + 1).padStart(2, "0")}-${String(len).padStart(2, "0")}`;
        const camps = (data?.campaigns ?? []).filter((c) => c.start_date <= monthEnd && (c.end_date ?? c.start_date) >= first);
        let total = 0;
        let empty = 0;
        const cells = Array.from({ length: len }, (_, i) => {
          const day = addDays(first, i);
          const c = data?.days[day];
          const n = (c?.published ?? 0) + (c?.planned ?? 0) + (c?.slots ?? 0);
          total += (c?.published ?? 0) + (c?.planned ?? 0);
          const evs = byDay.get(day) ?? [];
          const blackout = evs.some((e) => e.kind === "blackout");
          // A no-post date isn't an empty day to fill.
          if (!n && !blackout && day >= today && day.slice(0, 7) <= addDays(today, 90).slice(0, 7)) empty++;
          const level = n === 0 ? 0 : n === 1 ? 1 : n <= 3 ? 2 : 3;
          return (
            <button
              key={day}
              type="button"
              className={`cy-day l${level} ${blackout ? "blackout" : ""} ${day === today ? "today" : ""} ${day < today ? "past" : ""}`}
              onClick={() => onOpenDay(day)}
              title={[fmtDay(day, true), n ? `${plural((c?.published ?? 0) + (c?.planned ?? 0), "post")}${c?.slots ? `, ${plural(c.slots, "open slot")}` : ""}` : "Nothing planned", ...evs.map((e) => e.title)].join("\n")}
              aria-label={`${fmtDay(day, true)}: ${n ? plural(n, "item") : "nothing planned"}${evs.length ? `, ${evs.map((e) => e.title).join(", ")}` : ""}`}
            >
              {Number(day.slice(8))}
              {evs.some((e) => e.kind === "health" || e.kind === "custom") && <i className="cy-dot" aria-hidden="true" />}
            </button>
          );
        });
        return (
          <section key={name} className="cy-month" aria-label={`${name} ${year}`}>
            <header>
              <b>{name}</b>
              <small>
                {plural(total, "post")}
                {empty > 0 && first >= today.slice(0, 8) + "01" ? ` · ${empty} empty` : ""}
              </small>
            </header>
            <div className="cy-grid">
              {["M", "T", "W", "T", "F", "S", "S"].map((d, i) => (
                <span key={i} className="cy-dow" aria-hidden="true">
                  {d}
                </span>
              ))}
              {Array.from({ length: lead }, (_, i) => (
                <span key={`b${i}`} />
              ))}
              {cells}
            </div>
            {!!camps.length && (
              <ul className="cy-camps">
                {camps.slice(0, 3).map((c) => {
                  const s = c.start_date < first ? 0 : Number(c.start_date.slice(8)) - 1;
                  const e = (c.end_date ?? c.start_date) > monthEnd ? len : Number((c.end_date ?? c.start_date).slice(8));
                  return (
                    <li key={c.id} title={`${c.name}: ${fmtRange(c.start_date, c.end_date ?? c.start_date)}`}>
                      <span className="cy-bar" style={{ marginLeft: `${(s / len) * 100}%`, width: `${Math.max(6, ((e - s) / len) * 100)}%` }} />
                      <small>{c.name}</small>
                    </li>
                  );
                })}
                {camps.length > 3 && <li className="small muted">+ {camps.length - 3} more</li>}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- the queue

interface QueuedPost {
  id: number;
  title: string;
  scheduled_at: string;
  campaign_name: string | null;
  platforms: PlatformKey[] | null;
  queued: boolean;
}

/**
 * The queue: scheduled posts still to go out, in order. People who schedule can move a post earlier or later (it swaps
 * times with its neighbour) or take it out (back to "approved", with Undo).
 */
export function QueueModal({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const nav = useNavigate();
  const list = useLoad(() => api<{ posts: QueuedPost[] }>("/posts/queue"), []);
  const [busy, setBusy] = useState<string | null>(null);
  const mayChange = can("posts.schedule");
  const posts = list.data?.posts ?? [];

  async function act(key: string, fn: () => Promise<unknown>, ok?: string) {
    setBusy(key);
    try {
      await fn();
      if (ok) toast.ok(ok);
      list.reload();
      onChanged();
    } catch (e) {
      toast.err("That didn't work", (e as Error).message);
    } finally {
      setBusy(null);
    }
  }
  const swap = (a: QueuedPost, b: QueuedPost) => act(`swap-${a.id}-${b.id}`, () => api("/posts/queue/swap", { body: { a: a.id, b: b.id } }), "Order changed");
  const takeOut = (p: QueuedPost) =>
    act(`out-${p.id}`, async () => {
      await api(`/posts/${p.id}/unschedule`, { body: {} });
      toast.undo(`"${p.title}" taken out of the queue`, () => {
        void api(`/posts/${p.id}/schedule`, { body: { scheduledAt: p.scheduled_at } })
          .then(() => {
            toast.ok("Put back in the queue");
            list.reload();
            onChanged();
          })
          .catch((e) => toast.err("Couldn't put it back", (e as Error).message));
      });
    });

  return (
    <Modal
      wide
      title="Queue"
      onClose={onClose}
      actions={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <p className="muted mt0">
        Scheduled posts still to go out (next 90 days), in order. Times are {BUSINESS_TZ_LABEL}.{" "}
        {mayChange ? "Earlier and Later swap a post's time with its neighbour's; Take out keeps it approved but unscheduled." : ""}
      </p>
      {list.error ? (
        <Alert tone="bad">{list.error}</Alert>
      ) : !list.data ? (
        <p className="note">Loading…</p>
      ) : !posts.length ? (
        <p className="note">Nothing is scheduled. Approved posts go here with "Add to queue" or a time.</p>
      ) : (
        <ol className="queue-list">
          {posts.map((p, i) => (
            <li key={p.id}>
              <div className="q-when">
                <b>{fmtBiz(p.scheduled_at)}</b>
                {p.queued && <Tag tone="outline">Queue time</Tag>}
              </div>
              <div className="q-what">
                <button type="button" className="linklike" onClick={() => nav(`/posts/${p.id}`, { state: { from: { to: `/calendar${window.location.search}`, label: "Post calendar" } } })}>
                  {p.title}
                </button>
                <span className="row" style={{ gap: 4 }}>
                  {(p.platforms ?? []).map((pf) => (
                    <PlatformIcon key={pf} p={pf} size={16} label={PLATFORM[pf]?.label ?? pf} />
                  ))}
                  {p.campaign_name && <span className="small muted">{p.campaign_name}</span>}
                </span>
              </div>
              {mayChange && (
                <div className="q-act">
                  <Button size="sm" variant="quiet" disabled={i === 0 || !!busy} loading={busy === `swap-${posts[i - 1]?.id}-${p.id}`} onClick={() => void swap(posts[i - 1], p)}>
                    Earlier
                  </Button>
                  <Button size="sm" variant="quiet" disabled={i === posts.length - 1 || !!busy} loading={busy === `swap-${p.id}-${posts[i + 1]?.id}`} onClick={() => void swap(p, posts[i + 1])}>
                    Later
                  </Button>
                  <Button size="sm" variant="soft" disabled={!!busy} loading={busy === `out-${p.id}`} onClick={() => void takeOut(p)}>
                    Take out
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
    </Modal>
  );
}
