import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams, useLocation } from "react-router-dom";
import { api, ApiError, useLoad } from "../lib/api";
import { useAuth } from "../lib/auth";
import { bizToday, BUSINESS_TZ, BUSINESS_TZ_LABEL, fmtPh, POST_STATUS } from "../lib/format";
import { Alert, Button, LinkButton, LoadError, Modal, PageHead } from "../components/ui";
import { useToast } from "../components/Toast";
import { DatesModal, EventTag, PauseControl, ReserveSlot, QueueModal, SeriesModal, SlotModal, UpcomingPanel, YearView } from "../components/CalendarExtras";
import { blackoutOf, type CalEvent, type ScheduleCheck, type Slot } from "../lib/schedule";
import { Icon, type IconName } from "../components/Icons";
import { ExportMenu, postsDoc, type ExportablePost } from "../components/ExportImport";
import { mediaSrc } from "../components/MediaUpload";
import { PLATFORM, PLATFORM_KEYS, PlatformIcon, platformsOf, type PlatformKey, type Target } from "../components/Platforms";
import "../styles/posts.css";

interface P {
  id: number;
  title: string;
  message: string;
  status: string;
  scheduled_at: string | null;
  published_at: string | null;
  created_at: string;
  image_url: string | null;
  video_url: string | null;
  media_id: number | null;
  media_kind: "image" | "video" | null;
  targets: Target[] | null;
  deadline_missed_at?: string | null;
  expires_at?: string | null;
}
interface BotPlanned {
  id: number;
  batch_id: number;
  batch_name: string | null;
  title: string;
  scheduled_at: string;
}
/** One chip per post per platform, so the calendar shows exactly what goes where. Reserved slots: one chip each. */
type Item =
  | { kind: "post"; at: string; post: P; platform: PlatformKey; target: Target | null }
  | { kind: "bot"; at: string; bot: BotPlanned; platform: PlatformKey }
  | { kind: "slot"; at: string; slot: Slot; platform: PlatformKey | null };
type View = "month" | "week" | "year";
/** Statuses a post can be dragged to another day from: planned ones, and scheduled ones (people who schedule). */
const PLANNED = ["draft", "changes_requested", "in_review", "approved"];

const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const PH_MS = 8 * 3_600_000;
/** "Back to the calendar" as it was: same view, period and filter (they're kept in the address). */
const fromHere = (search: string) => ({ from: { to: `/calendar${search}`, label: "Post calendar" } });
const STATUSES = "draft,in_review,changes_requested,approved,scheduled,publishing,published,failed";

// All calendar maths is on Philippine calendar days ("YYYY-MM-DD"), done with UTC dates so the
// viewer's own time zone never shifts a post to another day.
const phDayOf = (iso: string) => new Date(new Date(iso).getTime() + PH_MS).toISOString().slice(0, 10);
const dayKey = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
const phMidnight = (day: string) => new Date(`${day}T00:00:00+08:00`).toISOString();
const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const mondayOf = (day: string) => addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
const timeOf = (iso: string) => fmtPh(new Date(iso), { hour: "numeric", minute: "2-digit" }, BUSINESS_TZ);
const fmtUTC = (day: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...o }).format(new Date(`${day}T00:00:00Z`));
const longDay = (day: string) => fmtUTC(day, { weekday: "long", day: "numeric", month: "long", year: "numeric" });

/** The chip's color: the platform's own status once it has one, else the post's. */
// "missed": planned (not yet approved and scheduled) and its time has passed: it won't go out, so it mustn't look lined up.
const stateOf = (it: Item) =>
  it.kind === "bot"
    ? "bot"
    : it.kind === "slot"
      ? "slot"
      : it.target?.status === "published"
        ? "published"
        : it.target?.status === "failed"
          ? "failed"
          : PLANNED.includes(it.post.status) && it.post.scheduled_at && new Date(it.post.scheduled_at).getTime() < Date.now()
            ? "missed"
            : it.post.status;
const stateLabel = (it: Item) =>
  it.kind === "bot"
    ? "Planned by bots"
    : it.kind === "slot"
      ? "Reserved slot"
      : stateOf(it) === "missed"
        ? "Planned time passed: won't go out"
        : stateOf(it) === "approved"
          ? "Approved, not scheduled"
          : (POST_STATUS[stateOf(it)]?.label ?? stateOf(it));
/** A chip's status as an icon (alongside its colour): out, failed, scheduled, waiting for review, or a draft. */
const chipIcon = (it: Item): IconName => {
  if (it.kind === "bot") return "spark";
  if (it.kind === "slot") return "clock";
  const st = stateOf(it);
  return st === "published" ? "check" : st === "failed" || st === "changes_requested" || st === "missed" ? "alert" : st === "scheduled" || st === "publishing" ? "send" : st === "in_review" ? "eye" : st === "approved" ? "shield" : "edit";
};
const titleOf = (it: Item) => (it.kind === "post" ? it.post.title : it.kind === "bot" ? it.bot.title : it.slot.topic);

function Thumb({ post }: { post: P }) {
  const src = post.media_id ? mediaSrc(post.media_id) : (post.image_url ?? post.video_url);
  const video = post.media_id ? post.media_kind === "video" : !!post.video_url;
  if (!src) return <span className="pcal-thumb text">{post.message.slice(0, 90)}</span>;
  return (
    <span className="pcal-thumb">
      {video ? <video src={`${src}#t=0.5`} preload="metadata" muted playsInline /> : <img src={src} alt="" loading="lazy" />}
      {video && (
        <span className="pcal-thumb-kind" aria-hidden="true">
          <svg viewBox="0 0 12 12" width="10" height="10">
            <path d="M3 1.8v8.4L10 6z" fill="currentColor" />
          </svg>
        </span>
      )}
    </span>
  );
}

/** A calendar item: a link to the post (or the bots page), or plain text for people who can't open the bots page. */
function ItemLink({
  it,
  canBots,
  className,
  title,
  label,
  children,
  drag,
  onSlot,
}: {
  it: Item;
  canBots: boolean;
  className: string;
  title?: string;
  label?: string;
  children: ReactNode;
  /** Set when the item can be dragged to another day. */
  drag?: (e: DragEvent) => void;
  onSlot?: (s: Slot) => void;
}) {
  const dragProps = drag ? { draggable: true, onDragStart: drag } : {};
  const loc = useLocation();
  if (it.kind === "slot")
    return (
      <button type="button" className={className} title={title} aria-label={label} onClick={() => onSlot?.(it.slot)} {...dragProps}>
        {children}
      </button>
    );
  if (it.kind === "bot" && !canBots)
    return (
      <span className={className} title={title} aria-label={label}>
        {children}
      </span>
    );
  return (
    <Link to={it.kind === "post" ? `/posts/${it.post.id}` : `/bots?batch=${it.bot.batch_id}`} state={fromHere(loc.search)} className={className} title={title} aria-label={label} {...dragProps}>
      {children}
    </Link>
  );
}

/** The most posts the calendar loads for one month or week (500 a request). */
const MAX_POSTS = 2000;
/** The posts in a range, a page at a time (up to MAX_POSTS); platform: only that platform's (asked of the server). */
async function loadPosts(from: string, to: string, platform: PlatformKey | null): Promise<{ posts: P[]; hasMore: boolean }> {
  const byId = new Map<number, P>();
  let hasMore = false;
  for (let offset = 0; offset < MAX_POSTS; offset += 500) {
    const r = await api<{ posts: P[]; hasMore?: boolean }>("/posts", { query: { from, to, status: STATUSES, limit: 500, offset, dated: "1", sort: "oldest", ...(platform ? { platform } : {}) } });
    for (const p of r.posts) byId.set(p.id, p);
    hasMore = !!r.hasMore;
    if (!hasMore) break;
  }
  return { posts: [...byId.values()], hasMore };
}

/** A real calendar date written YYYY-MM-DD (not "2027-02-31"). */
const realDay = (d: string | null | undefined): d is string => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

export function CalendarPage() {
  const { can } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  const today = bizToday();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  // Where you were is kept in the address (?v=week&w=2027-03-01, ?m=2027-03, ?y=2027, ?pf=facebook), so opening a
  // post and coming back (or Back) lands on the same view, period and filter.
  const [view, setView] = useState<View>(() => (["month", "week", "year"].includes(params.get("v") ?? "") ? (params.get("v") as View) : "month"));
  const [month, setMonth] = useState(() => {
    // A month from the address only when it's a real one (01 to 12): "2027-13" would show the wrong month.
    const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(params.get("m") ?? "");
    return m ? { y: Number(m[1]), m: Number(m[2]) - 1 } : { y: Number(today.slice(0, 4)), m: Number(today.slice(5, 7)) - 1 };
  });
  const [weekStart, setWeekStart] = useState(() => (realDay(params.get("w")) ? mondayOf(params.get("w")!) : mondayOf(today)));
  const [year, setYear] = useState(() => (/^\d{4}$/.test(params.get("y") ?? "") ? Number(params.get("y")) : Number(today.slice(0, 4))));
  const [only, setOnly] = useState<PlatformKey | null>(() => (PLATFORM_KEYS.includes(params.get("pf") as PlatformKey) ? (params.get("pf") as PlatformKey) : null));
  // (Also when the address lost them: the sidebar link opens a bare /calendar while this view stays as it was.)
  // Another view or period is a new step in the browser's history, so Back returns to the one before (the year view
  // after opening a day from it). The platform filter and filling in a bare address replace the current step.
  useEffect(() => {
    const cur = params;
    const n = new URLSearchParams(cur);
    // ?date= is a one-off "open this day" (handled below); it never stays in the address.
    n.delete("date");
    n.set("v", view);
    n.delete("m");
    n.delete("w");
    n.delete("y");
    if (view === "month") n.set("m", `${month.y}-${String(month.m + 1).padStart(2, "0")}`);
    if (view === "week") n.set("w", weekStart);
    if (view === "year") n.set("y", String(year));
    if (only) n.set("pf", only);
    else n.delete("pf");
    if (n.toString() === cur.toString()) return;
    // Correcting an address that wasn't a real view and period (?m=2026-13, a week not starting on Monday) replaces it,
    // so Back doesn't return to the broken one.
    const cv = cur.get("v");
    const curValid =
      (cv === "month" && /^\d{4}-(0[1-9]|1[0-2])$/.test(cur.get("m") ?? "")) ||
      (cv === "week" && realDay(cur.get("w")) && mondayOf(cur.get("w")!) === cur.get("w")) ||
      (cv === "year" && /^\d{4}$/.test(cur.get("y") ?? ""));
    const moved = curValid && !cur.has("date") && ["v", "m", "w", "y"].some((k) => cur.get(k) !== n.get(k));
    setParams(n, { replace: !moved });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, month, weekStart, year, only, params.has("v")]);
  const [openDay, setOpenDay] = useState<string | null>(null);
  // Back and Forward change the address: the view follows it.
  const addressKey = ["v", "m", "w", "y", "pf"].map((k) => params.get(k) ?? "").join("|");
  useEffect(() => {
    const v = params.get("v") as View | null;
    if (!v || !["month", "week", "year"].includes(v)) return;
    // Any change of view or period from the address (Back, Forward) closes an open day: it may no longer be shown.
    let changed = false;
    if (v !== view) {
      setView(v);
      changed = true;
    }
    const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(params.get("m") ?? "");
    if (v === "month" && m && (Number(m[1]) !== month.y || Number(m[2]) - 1 !== month.m)) {
      setMonth({ y: Number(m[1]), m: Number(m[2]) - 1 });
      changed = true;
    }
    const w = params.get("w");
    if (v === "week" && realDay(w) && mondayOf(w) !== weekStart) {
      setWeekStart(mondayOf(w));
      changed = true;
    }
    const y = params.get("y");
    if (v === "year" && /^\d{4}$/.test(y ?? "") && Number(y) !== year) {
      setYear(Number(y));
      changed = true;
    }
    if (changed) setOpenDay(null);
    const pf = PLATFORM_KEYS.includes(params.get("pf") as PlatformKey) ? (params.get("pf") as PlatformKey) : null;
    if (pf !== only) setOnly(pf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addressKey]);
  const [openSlot, setOpenSlot] = useState<Slot | null>(null);
  const [panel, setPanel] = useState<null | "dates" | "series" | "queue">(null);
  /** A drop (or an Undo) onto a no-post date, waiting for "schedule anyway". time: an Undo's exact time back. */
  const [blocked, setBlocked] = useState<{ id: number; day: string; title: string; event: CalEvent; time?: string; isUndo?: boolean } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [dropDay, setDropDay] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  // The same, read when it's called: an Undo runs a movePost from an earlier render, where `moving` is stale.
  const movingRef = useRef(false);
  /** Bumped after anything changes, so "Coming up" counts again. */
  const [version, setVersion] = useState(0);

  /** Opens a day in the month view (from the year view, "Coming up" or a ?date= link). */
  const showDay = (day: string) => {
    setMonth({ y: Number(day.slice(0, 4)), m: Number(day.slice(5, 7)) - 1 });
    setWeekStart(mondayOf(day));
    setView((v) => (v === "year" ? "month" : v));
    setOpenDay(day);
  };
  // ?date=YYYY-MM-DD (from a reminder): open that day once. Only the date itself is watched, and the address sync above
  // removes it, in the same update as everything else (two separate address updates in one go can undo each other).
  const askedDay = params.get("date");
  useEffect(() => {
    if (realDay(askedDay)) showDay(askedDay);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askedDay]);

  // Month: six-week grid starting on Monday. Week: the seven days from weekStart.
  const days = useMemo(() => {
    if (view === "week") return Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
    const first = new Date(Date.UTC(month.y, month.m, 1));
    const start = dayKey(month.y, month.m, 1 - ((first.getUTCDay() + 6) % 7));
    return Array.from({ length: 42 }, (_, i) => addDays(start, i));
  }, [view, month, weekStart]);
  const monthPrefix = dayKey(month.y, month.m, 1).slice(0, 7);
  const rangeFrom = phMidnight(days[0]);
  const rangeTo = phMidnight(addDays(days[days.length - 1], 1));

  // Every post in the range (up to MAX_POSTS). When there are more than that and a platform is picked, that platform's
  // posts are asked for on their own, so the filtered view is complete.
  const base = useLoad(() => loadPosts(rangeFrom, rangeTo, null), [rangeFrom, rangeTo]);
  const serverFilter = only && base.data?.hasMore ? only : null;
  const filtered = useLoad(() => (serverFilter ? loadPosts(rangeFrom, rangeTo, serverFilter) : Promise.resolve(null)), [rangeFrom, rangeTo, serverFilter]);
  const data = (serverFilter && filtered.data) || base.data;
  const error = base.error ?? (serverFilter ? filtered.error : null);
  const loading = base.loading || (!!serverFilter && filtered.loading);
  const reload = () => {
    void base.reload();
    if (serverFilter) void filtered.reload();
  };
  // Times the bots planned but haven't handed off yet. Optional: the page works without it.
  const bots = useLoad(
    () =>
      api<{ items: BotPlanned[] }>("/bots/planned", { query: { from: rangeFrom, to: rangeTo } }).catch((e) => {
        if (e instanceof ApiError && (e.status === 404 || e.status === 403)) return { items: [] as BotPlanned[] };
        throw e;
      }),
    [rangeFrom, rangeTo],
  );
  // Reserved slots and the calendar's dates (awareness days, holidays, no-post dates) for the days on screen.
  // A failure is shown with Retry (below): without the dates, no-post days would silently lose their marking.
  const slots = useLoad(() => api<{ slots: Slot[] }>("/schedule/slots", { query: { from: rangeFrom, to: rangeTo } }), [rangeFrom, rangeTo]);
  const events = useLoad(() => api<{ events: CalEvent[] }>("/schedule/events", { query: { from: days[0], to: days[days.length - 1] } }), [days[0], days[days.length - 1]]);
  const reloadAll = () => {
    setVersion((v) => v + 1);
    reload();
    void slots.reload();
    void events.reload();
  };
  const eventsByDay = useMemo(() => {
    const m = new Map<string, CalEvent[]>();
    for (const e of events.data?.events ?? []) {
      // Seasons and month-long awareness show on their first day (and on the 1st of the month on screen), not every day.
      const long = e.end > addDays(e.start, 7);
      for (let d = e.start < days[0] ? days[0] : e.start; d <= e.end && d <= days[days.length - 1]; d = addDays(d, 1)) {
        if (long && e.kind !== "blackout" && d !== e.start && !d.endsWith("-01") && d !== days[0]) continue;
        m.set(d, [...(m.get(d) ?? []), e]);
      }
    }
    const order = ["blackout", "health", "custom", "holiday", "season", "payday"];
    for (const list of m.values()) list.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
    return m;
  }, [events.data, days]);
  const blackoutDay = (d: string) => (eventsByDay.get(d) ?? []).find((e) => e.kind === "blackout") ?? null;

  const byDay = useMemo(() => {
    const m = new Map<string, Item[]>();
    const push = (it: Item) => {
      if (only && it.platform !== only) return;
      const k = phDayOf(it.at);
      m.set(k, [...(m.get(k) ?? []), it]);
    };
    for (const p of data?.posts ?? []) {
      const when = p.published_at ?? p.scheduled_at;
      if (!when) continue;
      for (const platform of platformsOf(p)) {
        const target = p.targets?.find((t) => t.platform === platform) ?? null;
        // Each platform at its own time when it has one (LinkedIn at 8 AM, Facebook at 1 PM).
        push({ kind: "post", at: target?.published_at ?? target?.scheduled_at ?? when, post: p, platform, target });
      }
    }
    // Bot batches hand posts to the Facebook Page.
    for (const b of bots.data?.items ?? []) if (b.scheduled_at) push({ kind: "bot", at: b.scheduled_at, bot: b, platform: "facebook" });
    for (const sl of slots.data?.slots ?? []) {
      const pf = (sl.platforms[0] as PlatformKey | undefined) ?? null;
      if (only && sl.platforms.length && !sl.platforms.includes(only)) continue;
      const k = phDayOf(sl.at);
      m.set(k, [...(m.get(k) ?? []), { kind: "slot", at: sl.at, slot: sl, platform: pf }]);
    }
    const pfIndex = (p: PlatformKey | null) => (p ? PLATFORM_KEYS.indexOf(p) : -1);
    for (const list of m.values()) list.sort((a, b) => a.at.localeCompare(b.at) || pfIndex(a.platform) - pfIndex(b.platform));
    return m;
  }, [data, bots.data, slots.data, only]);

  // Posts per platform in the month or week being viewed (for the platform cards).
  const pfCounts = useMemo(() => {
    const inView = (iso: string) => {
      const d = phDayOf(iso);
      return view === "week" ? d >= days[0] && d <= days[6] : d.startsWith(monthPrefix);
    };
    const c: Record<string, number> = { all: 0 };
    // From the list of every platform (not the one asked for a single platform), so the other cards keep their counts.
    for (const p of base.data?.posts ?? []) {
      const when = p.published_at ?? p.scheduled_at;
      if (!when || !inView(when)) continue;
      c.all++;
      for (const pf of platformsOf(p)) c[pf] = (c[pf] ?? 0) + 1;
    }
    return c;
  }, [base.data, view, days, monthPrefix]);

  const shift = (n: number) =>
    view === "year"
      ? setYear((y) => y + n)
      : view === "week"
        ? setWeekStart((w) => addDays(w, 7 * n))
        : setMonth((m) => ({ y: m.y + Math.floor((m.m + n) / 12), m: (((m.m + n) % 12) + 12) % 12 }));
  const goToday = () => {
    setMonth({ y: Number(today.slice(0, 4)), m: Number(today.slice(5, 7)) - 1 });
    setWeekStart(mondayOf(today));
    setYear(Number(today.slice(0, 4)));
  };
  const switchView = (v: View) => {
    // Keep the same stretch of time in view when switching.
    if (v === "year") setYear(view === "week" ? Number(addDays(weekStart, 3).slice(0, 4)) : month.y);
    else if (view === "year") {
      // This year: today's month (and week). Another year: the month that was showing, in that year.
      const thisYear = year === Number(today.slice(0, 4));
      const m = thisYear ? Number(today.slice(5, 7)) - 1 : month.m;
      setMonth({ y: year, m });
      if (v === "week") setWeekStart(mondayOf(thisYear ? today : `${year}-${String(m + 1).padStart(2, "0")}-01`));
    }
    else if (v === "week") setWeekStart(mondayOf(monthPrefix === today.slice(0, 7) ? today : `${monthPrefix}-01`));
    else {
      // The week's Thursday decides the month (and its year, so the week of 29 Dec 2025 opens January 2026).
      const mid = addDays(weekStart, 3);
      setMonth({ y: Number(mid.slice(0, 4)), m: Number(mid.slice(5, 7)) - 1 });
    }
    setView(v);
  };
  const canPlan = (day: string) => can("posts.edit") && day >= today;
  const plan = (day: string) => nav(`/posts/new?date=${day}`, { state: fromHere(location.search) });
  const rangeLabel =
    view === "year"
      ? String(year)
      : view === "month"
      ? new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", month: "long", year: "numeric" }).format(new Date(Date.UTC(month.y, month.m, 1)))
      : `${fmtUTC(days[0], { day: "numeric", month: "short" })} – ${fmtUTC(days[6], { day: "numeric", month: "short", year: "numeric" })}`;
  const firstLoad = loading && !data;

  const itemKey = (it: Item) => (it.kind === "post" ? `p${it.post.id}-${it.platform}` : it.kind === "slot" ? `s${it.slot.id}` : `b${it.bot.id}`);
  const itemTitle = (it: Item) =>
    it.kind === "post"
      ? `${it.post.title} · ${PLATFORM[it.platform].label} · ${stateLabel(it)}`
      : it.kind === "slot"
        ? `${it.slot.topic} · Reserved slot${it.slot.series_name ? ` (${it.slot.series_name})` : ""}: open it to write the post`
        : `${it.bot.title} · Planned by bots${it.bot.batch_name ? ` (${it.bot.batch_name})` : ""}`;

  // ---- Drag a post or a slot to another day (keeps its time of day).
  const canDrag = (it: Item) =>
    it.kind === "slot"
      ? can("posts.edit")
      : it.kind === "post" && ((PLANNED.includes(it.post.status) && can("posts.edit")) || (it.post.status === "scheduled" && can("posts.schedule")));
  const dragOf = (it: Item) =>
    canDrag(it)
      ? (e: DragEvent) => {
          e.dataTransfer.effectAllowed = "move";
          // A post's chip carries its own day: with its own platform time it can sit on another day than the post.
          e.dataTransfer.setData(
            "text/plain",
            JSON.stringify(it.kind === "slot" ? { slot: it.slot.id, at: it.slot.at } : { post: (it as { post: P }).post.id, from: phDayOf(it.at) }),
          );
          setDragging(true);
        }
      : undefined;
  const warnAfterMove = (title: string, day: string, check?: ScheduleCheck, undo?: () => void, allowed = false) => {
    // A planned (not yet scheduled) post may sit on a no-post date; say so, since it can't be scheduled there. (Not when
    // it was just allowed there with "Move it anyway".)
    const notes = [
      ...(check?.blackout && !allowed ? [`${fmtUTC(day, { day: "numeric", month: "short" })} is a no-post date (${check.blackout.title}): it can't be scheduled there unless someone allows it.`] : []),
      ...(check?.warnings ?? []),
    ];
    if (notes.length) toast.err(`Moved "${title}", but check this`, notes.join(" "));
    // A wrong drop can be undone: it goes back to the day and time it had.
    if (undo) toast.undo(`Moved "${title}"`, undo);
    else if (!notes.length) toast.ok(`Moved "${title}"`);
  };
  async function movePost(id: number, day: string, override = false, isUndo = false, time?: string) {
    if (movingRef.current) return void toast.info("One move at a time", "Wait for the last move to finish, then try again.");
    const p = data?.posts.find((x) => x.id === id);
    const was = p?.scheduled_at ?? null;
    const title = p?.title ?? blocked?.title ?? "the post";
    movingRef.current = true;
    setMoving(true);
    try {
      const r = await api<{ check?: ScheduleCheck }>(`/posts/${id}/move`, { body: { day, override, ...(time ? { time } : {}) } });
      // Back to the day and time it had. Never allowed onto a no-post date on its own: if that day is one now, the
      // same question as a drop is asked.
      const undo = !isUndo && was ? () => void movePost(id, phDayOf(was), false, true, new Date(new Date(was).getTime() + PH_MS).toISOString().slice(11, 16)) : undefined;
      if (isUndo) toast.ok("Moved back");
      else warnAfterMove(title, day, r.check, undo, override);
      setBlocked(null);
      reloadAll();
    } catch (e) {
      const ev = blackoutOf(e);
      if (ev) setBlocked({ id, day, title, event: ev, time, isUndo });
      else toast.err(isUndo ? "Couldn't move it back" : "Couldn't move it", (e as Error).message);
    } finally {
      movingRef.current = false;
      setMoving(false);
    }
  }
  async function onDrop(e: DragEvent, day: string) {
    e.preventDefault();
    setDragging(false);
    setDropDay(null);
    let what: { post?: number; slot?: number; at?: string; from?: string };
    try {
      what = JSON.parse(e.dataTransfer.getData("text/plain"));
    } catch {
      return;
    }
    if (what.post) {
      const p = data?.posts.find((x) => x.id === what.post);
      const postDay = p?.scheduled_at ?? p?.published_at ? phDayOf((p!.scheduled_at ?? p!.published_at)!) : null;
      // The whole post moves (every platform by the same number of days), measured from the chip that was dragged.
      const from = what.from ?? postDay;
      if (!from || from === day) return;
      const delta = Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
      const target = postDay ? addDays(postDay, delta) : day;
      if (target < today) return toast.err("Couldn't move it", "That would put the post's own time in the past.");
      await movePost(what.post, target);
    } else if (what.slot && what.at) {
      if (phDayOf(what.at) === day) return;
      const at = new Date(`${day}T${new Date(new Date(what.at).getTime() + PH_MS).toISOString().slice(11, 16)}:00+08:00`).toISOString();
      await moveSlot(what.slot, at, what.at);
    }
  }
  /** Moves a reserved slot (was: its time before, for Undo). One move at a time, like posts. */
  async function moveSlot(id: number, at: string, was: string | null) {
    if (movingRef.current) return void toast.info("One move at a time", "Wait for the last move to finish, then try again.");
    movingRef.current = true;
    setMoving(true);
    try {
      await api(`/schedule/slots/${id}`, { method: "PATCH", body: { at } });
      if (was) toast.undo("Slot moved", () => void moveSlot(id, was, null));
      else toast.ok("Moved back");
      reloadAll();
    } catch (err) {
      toast.err(was ? "Couldn't move it" : "Couldn't move it back", (err as Error).message);
    } finally {
      movingRef.current = false;
      setMoving(false);
    }
  }
  const dropProps = (day: string) =>
    dragging && day >= today
      ? {
          onDragOver: (e: DragEvent) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            if (dropDay !== day) setDropDay(day);
          },
          onDragLeave: () => setDropDay((d) => (d === day ? null : d)),
          onDrop: (e: DragEvent) => void onDrop(e, day),
        }
      : {};
  useEffect(() => {
    const end = () => {
      setDragging(false);
      setDropDay(null);
    };
    window.addEventListener("dragend", end);
    return () => window.removeEventListener("dragend", end);
  }, []);
  const dayEvents = (k: string, max: number) => {
    const evs = eventsByDay.get(k) ?? [];
    if (!evs.length) return null;
    return (
      <span className="cal-evs">
        {evs.slice(0, max).map((ev) => (
          <EventTag key={ev.key} ev={ev} compact />
        ))}
        {evs.length > max && <span className="cal-ev-more">+{evs.length - max}</span>}
      </span>
    );
  };
  // Bot-planned times open the bots page only for people allowed there; others see a plain (non-link) item.
  const canBots = can("content.generate");


  /** Month cell chip: time and platform, colored by status. */
  const chip = (it: Item) => (
    <ItemLink
      canBots={canBots}
      key={itemKey(it)}
      it={it}
      className={`pcal-chip s-${stateOf(it)} ${canDrag(it) ? "can-drag" : ""}`}
      title={itemTitle(it)}
      label={`${timeOf(it.at)}, ${itemTitle(it)}`}
      drag={dragOf(it)}
      onSlot={setOpenSlot}
    >
      {/* The status as an icon too, not only as a colour. */}
      <Icon name={chipIcon(it)} size={13} />
      <b>{timeOf(it.at)}</b>
      <span className="pcal-chip-title">{titleOf(it)}</span>
      {it.platform && <PlatformIcon p={it.platform} size={15} />}
    </ItemLink>
  );
  /** Full row (day details, phone agenda). */
  const row = (it: Item) => (
    <ItemLink canBots={canBots} it={it} className={`pcal-row s-${stateOf(it)}`} onSlot={setOpenSlot}>
      {it.platform ? <PlatformIcon p={it.platform} size={22} /> : <Icon name="clock" size={20} />}
      <span className="grow">
        <b>
          {timeOf(it.at)} · {titleOf(it)}
        </b>
        <small>
          {it.platform ? `${PLATFORM[it.platform].label} · ` : ""}
          {stateLabel(it)}
          {it.kind === "bot" && `${it.bot.batch_name ? ` · ${it.bot.batch_name}` : ""}: not handed off yet`}
          {it.kind === "slot" && `${it.slot.series_name ? ` · ${it.slot.series_name}` : ""}: open it to write the post`}
          {it.kind === "post" && it.post.deadline_missed_at && PLANNED.includes(it.post.status) ? " · not approved in time" : ""}
        </small>
      </span>
    </ItemLink>
  );

  const gridRef = useRef<HTMLDivElement>(null);
  const agendaRef = useRef<HTMLDivElement>(null);
  // The month being viewed: its posts (full details) plus what the bots have planned, in date order.
  const buildExport = async () => {
    const from = view === "week" ? days[0] : `${monthPrefix}-01`;
    const to = view === "week" ? addDays(days[6], 1) : new Date(Date.UTC(month.y, month.m + 1, 1)).toISOString().slice(0, 10);
    const inRange = (iso: string) => {
      const d = phDayOf(iso);
      return d >= from && d < to;
    };
    const r = await api<{ posts: (ExportablePost & { id: number })[] }>("/posts", { query: { from: phMidnight(from), to: phMidnight(to), status: STATUSES, limit: 500 } });
    const posts = r.posts
      .filter((p) => (p.published_at ?? p.scheduled_at) && inRange((p.published_at ?? p.scheduled_at)!))
      .sort((a, b) => (a.published_at ?? a.scheduled_at ?? "").localeCompare(b.published_at ?? b.scheduled_at ?? ""));
    const planned = (bots.data?.items ?? [])
      .filter((b) => inRange(b.scheduled_at))
      .map((b) => ({ title: b.title, when: `${longDay(phDayOf(b.scheduled_at))} ${timeOf(b.scheduled_at)}`, note: `Not handed off yet${b.batch_name ? ` (batch: ${b.batch_name})` : ""}` }));
    return postsDoc(
      posts,
      `Content calendar: ${rangeLabel}`,
      `${posts.length} post${posts.length === 1 ? "" : "s"}${planned.length ? ` and ${planned.length} planned by bots` : ""} · ${BUSINESS_TZ_LABEL}`,
      `calendar-${view === "week" ? days[0] : monthPrefix}`,
      planned,
    );
  };
  // The picture is of whichever view is showing: the grid, or the agenda list on phones.
  const pngTarget = () => (gridRef.current && gridRef.current.offsetParent ? gridRef.current : agendaRef.current);
  const openItems = openDay ? (byDay.get(openDay) ?? []) : [];
  const agendaDays = days.filter((d) => (view === "week" || d.startsWith(monthPrefix)) && ((byDay.get(d)?.length ?? 0) > 0 || d === today));
  const MONTH_CHIPS = 2;

  return (
    <>
      <PageHead
        title="Post calendar"
        sub={`Planned, scheduled and published posts on every platform, in ${BUSINESS_TZ_LABEL}. Open a day to see everything on it.`}
        actions={
          // New post first; the pause switch (rarely used, high stakes) last, styled as a warning, so it isn't the
          // first thing a hurried click lands on.
          <span className="row cal-head-acts" style={{ gap: 8 }}>
            {can("posts.edit") && (
              <span className="cal-act-new">
                <LinkButton to="/posts/new" variant="primary" icon="plus">
                  New post
                </LinkButton>
              </span>
            )}
            <ExportMenu build={buildExport} pngTarget={pngTarget} disabled={loading || view === "year"} />
            <span className="cal-act-pause">
              <PauseControl />
            </span>
          </span>
        }
      />
      {error && <LoadError error={error} retry={reload} />}
      {bots.error && <p className="note mt0">Bot-planned times couldn't be loaded ({bots.error}).</p>}
      {data?.hasMore && (
        <Alert tone="warn" title={`Only ${MAX_POSTS.toLocaleString("en")} posts are shown`}>
          There are more in this {view === "week" ? "week" : "month"}
          {serverFilter ? ` on ${PLATFORM[serverFilter].label}` : ""}. {serverFilter ? "Use the week view" : "Pick a platform, or use the week view,"} to see the rest.
        </Alert>
      )}
      {(slots.error || events.error) && (
        <Alert tone="warn" title="Some of the calendar couldn't be loaded">
          {events.error ? "No-post dates, awareness days and holidays" : "Reserved slots"}
          {slots.error && events.error ? " and reserved slots" : ""} may be missing from the calendar, so a no-post day may not be marked.{" "}
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            onClick={() => {
              if (slots.error) void slots.reload();
              if (events.error) void events.reload();
            }}
          >
            Try again
          </button>
        </Alert>
      )}

      {/* Platforms: one card per network in its own colours; click to show only that platform. */}
      <div className="pcal-pfs" role="group" aria-label="Show platform">
        <button type="button" className="pcal-pf pf-all" aria-pressed={!only} onClick={() => setOnly(null)} aria-label={`All platforms, ${pfCounts.all} posts`}>
          <span className="pcal-pf-ico" aria-hidden="true">
            <Icon name="cal" size={14} />
          </span>
          <span className="pcal-pf-txt">
            <b>All</b>
            <small>{pfCounts.all} post{pfCounts.all === 1 ? "" : "s"}</small>
          </span>
        </button>
        {PLATFORM_KEYS.map((p) => (
          <button key={p} type="button" className={`pcal-pf pf-${p}`} aria-pressed={only === p} onClick={() => setOnly(only === p ? null : p)}>
            {only === p && (
              <span className="pf-showing" aria-hidden="true">
                Showing
              </span>
            )}
            <span className="pcal-pf-ico" aria-hidden="true">
              <PlatformIcon p={p} size={17} />
            </span>
            <span className="pcal-pf-txt">
              <b>{PLATFORM[p].short}</b>
              <small>
                {pfCounts[p] ?? 0} post{pfCounts[p] === 1 ? "" : "s"}
              </small>
            </span>
          </button>
        ))}
      </div>

      {/* Navigation on the left, colour key on the right. */}
      <div className="pcal-toolbar">
        <div className="pcal-nav">
          <div className="seg" role="group" aria-label="Calendar view">
            <button type="button" aria-pressed={view === "month"} onClick={() => switchView("month")}>
              Month
            </button>
            <button type="button" aria-pressed={view === "week"} onClick={() => switchView("week")}>
              Week
            </button>
            <button type="button" aria-pressed={view === "year"} onClick={() => switchView("year")}>
              Year
            </button>
          </div>
          <div className="pcal-range">
            <button type="button" className="btn btn-icon" aria-label={`Previous ${view}`} onClick={() => shift(-1)}>
              <Icon name="chev-l" />
            </button>
            <b aria-live="polite">{rangeLabel}</b>
            <button type="button" className="btn btn-icon" aria-label={`Next ${view}`} onClick={() => shift(1)}>
              <Icon name="chev-r" />
            </button>
          </div>
          <Button size="sm" variant="secondary" onClick={goToday}>
            Today
          </Button>
          <Button size="sm" variant="soft" icon="flag" onClick={() => setPanel("dates")}>
            Dates
          </Button>
          <Button size="sm" variant="soft" icon="refresh" onClick={() => setPanel("series")}>
            Series
          </Button>
          <Button size="sm" variant="soft" icon="list" onClick={() => setPanel("queue")}>
            Queue
          </Button>
          {loading && (
            <span className="note mt0" role="status">
              Loading…
            </span>
          )}
        </div>
        <ul className="pcal-key" aria-label="Colour key">
          <li className="key-lab">Key:</li>
          {["in_review", "approved", "scheduled", "published", "failed"].map((s) => (
            <li key={s} className={`k-${s}`}>
              <i aria-hidden="true" />
              {s === "approved" ? "Approved, not scheduled" : POST_STATUS[s].label}
            </li>
          ))}
          <li className="k-missed">
            <i aria-hidden="true" />
            Planned time passed
          </li>
          <li className="k-bot">
            <i aria-hidden="true" />
            Planned by bots
          </li>
          <li className="k-slot">
            <i aria-hidden="true" />
            Reserved slot
          </li>
          <li className="k-blackout">
            <i aria-hidden="true" />
            No-post date
          </li>
        </ul>
      </div>

      {view === "year" ? (
        <YearView year={year} onOpenDay={showDay} />
      ) : view === "month" ? (
        <div ref={gridRef} className={`pcal-grid ${loading ? "is-loading" : ""}`} aria-busy={loading || undefined}>
          {DOW.map((d) => (
            <div key={d} className="pcal-dow" aria-hidden="true">
              {d}
            </div>
          ))}
          {days.map((k) => {
            const items = byDay.get(k) ?? [];
            const out = !k.startsWith(monthPrefix);
            return (
              <div
                key={k}
                className={`pcal-day ${out ? "out" : ""} ${k === today ? "today" : ""} ${blackoutDay(k) ? "blackout" : ""} ${dropDay === k ? "drop-here" : ""}`}
                {...dropProps(k)}
              >
                <button
                  type="button"
                  className="pcal-dnum"
                  onClick={() => setOpenDay(k)}
                  aria-label={`${longDay(k)}${k === today ? ", today" : ""}: ${items.length ? `${items.length} item${items.length === 1 ? "" : "s"}` : "nothing planned"}`}
                >
                  {Number(k.slice(8, 10))}
                </button>
                {dayEvents(k, 2)}
                {!firstLoad && items.slice(0, MONTH_CHIPS).map(chip)}
                {items.length > MONTH_CHIPS && (
                  <button type="button" className="pcal-more" onClick={() => setOpenDay(k)}>
                    + {items.length - MONTH_CHIPS} more
                  </button>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div ref={gridRef} className={`pcal-week ${loading ? "is-loading" : ""}`} aria-busy={loading || undefined}>
          {days.map((k) => {
            const items = byDay.get(k) ?? [];
            return (
              <section
                key={k}
                className={`pcal-wcol ${k === today ? "today" : ""} ${blackoutDay(k) ? "blackout" : ""} ${dropDay === k ? "drop-here" : ""}`}
                aria-label={longDay(k)}
                {...dropProps(k)}
              >
                <button type="button" className="pcal-whead" onClick={() => setOpenDay(k)}>
                  {fmtUTC(k, { weekday: "short" })} <b>{Number(k.slice(8, 10))}</b>
                </button>
                {dayEvents(k, 3)}
                {!firstLoad &&
                  items.map((it) => (
                    <ItemLink
                      canBots={canBots}
                      key={itemKey(it)}
                      it={it}
                      className={`pcal-card s-${stateOf(it)} ${canDrag(it) ? "can-drag" : ""}`}
                      title={itemTitle(it)}
                      drag={dragOf(it)}
                      onSlot={setOpenSlot}
                    >
                      <span className="pcal-card-top">
                        <Icon name={it.kind === "bot" ? "spark" : it.kind === "slot" ? "clock" : "doc"} size={12} />
                        <b>{timeOf(it.at)}</b>
                      </span>
                      {it.kind === "post" ? <Thumb post={it.post} /> : <span className="pcal-thumb text">{titleOf(it)}</span>}
                      {it.platform && (
                        <span className="pcal-card-pf">
                          <PlatformIcon p={it.platform} size={16} label={PLATFORM[it.platform].label} />
                        </span>
                      )}
                    </ItemLink>
                  ))}
                {!firstLoad && !items.length && canPlan(k) && (
                  <button type="button" className="pcal-wplan" onClick={() => plan(k)} aria-label={`Plan a post on ${longDay(k)}`}>
                    <Icon name="plus" size={14} />
                  </button>
                )}
              </section>
            );
          })}
        </div>
      )}

      {/* Agenda (small screens) */}
      {view !== "year" && (
      <div ref={agendaRef} className="pcal-agenda" aria-busy={loading || undefined}>
        {firstLoad ? (
          <p className="muted">Loading…</p>
        ) : agendaDays.length ? (
          agendaDays.map((k) => {
            const items = byDay.get(k) ?? [];
            return (
              <section key={k} className={k === today ? "today" : ""}>
                <h3>
                  <span>
                    {longDay(k)}
                    {k === today && <span className="muted"> · today</span>}
                  </span>
                  {canPlan(k) && (
                    <Button size="sm" variant="soft" icon="plus" onClick={() => plan(k)}>
                      Plan a post
                    </Button>
                  )}
                </h3>
                {items.length ? (
                  <ul className="pcal-list">
                    {items.map((it) => (
                      <li key={itemKey(it)}>{row(it)}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted mt0">Nothing planned.</p>
                )}
              </section>
            );
          })
        ) : (
          <p className="muted">Nothing planned {view === "week" ? "this week" : "this month"}.</p>
        )}
      </div>
      )}
      {view !== "year" && <p className="note">Drag a post or a reserved slot to another day to move it; it keeps its time.</p>}

      <UpcomingPanel onOpenDay={showDay} version={version} />

      {openDay && (
        <Modal
          title={longDay(openDay)}
          onClose={() => setOpenDay(null)}
          actions={
            <>
              <Button variant="quiet" onClick={() => setOpenDay(null)}>
                Close
              </Button>
              {canPlan(openDay) && (
                <Button variant="primary" icon="plus" onClick={() => plan(openDay)}>
                  Plan a post
                </Button>
              )}
            </>
          }
        >
          {!!(eventsByDay.get(openDay) ?? []).length && (
            <div className="cal-evs big" style={{ marginBottom: 12 }}>
              {(eventsByDay.get(openDay) ?? []).map((ev) => (
                <EventTag key={ev.key} ev={ev} />
              ))}
            </div>
          )}
          {blackoutDay(openDay) && (
            <Alert tone="warn" title={`No-post date: ${blackoutDay(openDay)!.title}`}>
              Posts due on this day are held unless someone who approves posts allowed them.
            </Alert>
          )}
          {openItems.length ? (
            <ul className="pcal-list">
              {openItems.map((it) => (
                <li key={itemKey(it)}>
                  {row(it)}
                  {/* Moving without dragging: keyboard and touch can pick another day here. */}
                  {it.kind === "post" && canDrag(it) && (
                    <MoveToDay
                      today={today}
                      from={phDayOf(it.at)}
                      label={`Move "${it.post.title}"${it.platform ? ` (${PLATFORM[it.platform].label})` : ""} to another day`}
                      busy={moving}
                      // Like dragging: the whole post moves by as many days as this row's own day does.
                      onMove={(d) => {
                        const postDay = it.post.scheduled_at ? phDayOf(it.post.scheduled_at) : null;
                        const delta = Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${phDayOf(it.at)}T00:00:00Z`)) / 86_400_000);
                        const target = postDay ? addDays(postDay, delta) : d;
                        if (target < today) return toast.err("Couldn't move it", "That would put the post's own time in the past.");
                        void movePost(it.post.id, target);
                      }}
                    />
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted mt0">Nothing planned for this day.</p>
          )}
          {canPlan(openDay) && (
            <div className="mt24">
              <ReserveSlot day={openDay} onDone={reloadAll} />
            </div>
          )}
          <p className="note">Times are {BUSINESS_TZ_LABEL}.</p>
        </Modal>
      )}
      {openSlot && <SlotModal slot={openSlot} onClose={() => setOpenSlot(null)} onChanged={reloadAll} />}
      {panel === "dates" && <DatesModal year={view === "year" ? year : view === "week" ? Number(addDays(weekStart, 3).slice(0, 4)) : month.y} onClose={() => setPanel(null)} onChanged={reloadAll} />}
      {panel === "series" && <SeriesModal onClose={() => setPanel(null)} onChanged={reloadAll} />}
      {panel === "queue" && <QueueModal onClose={() => setPanel(null)} onChanged={reloadAll} />}
      {blocked && (
        <Modal
          title="That's a no-post date"
          onClose={() => setBlocked(null)}
          actions={
            <>
              <Button variant="quiet" onClick={() => setBlocked(null)}>
                {blocked.isUndo ? "Leave it where it is" : "Keep it where it was"}
              </Button>
              {can("posts.approve") && (
                <Button variant="danger" loading={moving} onClick={() => void movePost(blocked.id, blocked.day, true, blocked.isUndo, blocked.time)}>
                  Move it anyway
                </Button>
              )}
            </>
          }
        >
          <p className="mt0">
            {longDay(blocked.day)} is marked <b>{blocked.event.title}</b>: nothing should be published that day.
          </p>
          <p className="muted">
            {can("posts.approve")
              ? `Move "${blocked.title}" anyway only if it really has to go out then. It's recorded in the audit log.`
              : "Only someone who can approve posts can schedule a post on a no-post date."}
          </p>
        </Modal>
      )}
    </>
  );
}

/** "Move to" for a post in the day dialog: a date and a button (the keyboard and touch way to move a post). */
function MoveToDay({ today, from, label, busy, onMove }: { today: string; from: string; label: string; busy: boolean; onMove: (day: string) => void }) {
  const [day, setDay] = useState("");
  return (
    <span className="move-to">
      <input className="input" type="date" min={today} value={day} aria-label={label} onChange={(e) => setDay(e.target.value)} />
      {/^\d{4}-\d{2}-\d{2}$/.test(day) && (
        <span className="field-readout" aria-hidden="true" style={{ marginTop: 0 }}>
          {fmtUTC(day, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}
        </span>
      )}
      <Button size="sm" variant="soft" disabled={!day || day === from || day < today || busy} onClick={() => onMove(day)}>
        Move
      </Button>
    </span>
  );
}
