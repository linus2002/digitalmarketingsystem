import { ownVideoCopy, prepareVideoCopies, removeFiles } from "../services/media.js";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { one, q, tx } from "../lib/db.js";
import { badRequest, conflict, forbidden, intParam, notFound, parse, patchOf } from "../lib/http.js";
import { audit } from "../lib/audit.js";
import { requirePerm, userCan } from "../middleware/auth.js";
import { notify, usersWithPerm } from "../services/notifications.js";
import { PLATFORM_IDS } from "../services/platforms/index.js";
import {
  addDays,
  builtInEvents,
  checkSchedule,
  DEFAULT_SCHEDULING,
  eventsBetween,
  generateSeriesSlots,
  getPause,
  getScheduling,
  nextQueueSlot,
  phDayOf,
  phToday,
  postText,
  saveScheduling,
  setPause,
  upcomingEvents,
  yearlyDatesMissing,
} from "../services/schedule.js";

// The calendar's dates, reserved slots, recurring series, the pause switch and the scheduling rules.
export const scheduleRouter = Router();

const day = z.string().date();
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 09:30");

// ---------------------------------------------------------------- dates

scheduleRouter.get("/events", requirePerm("posts.view"), async (req, res) => {
  // missing=1 (the Dates window): also the team's yearly dates with no days in the range (29 February outside a leap
  // year), at their next days and marked noOccurrence, so they can still be changed or removed.
  const f = parse(z.object({ from: day, to: day, missing: z.enum(["1"]).optional() }), req.query);
  if (f.to < f.from) throw badRequest("The end of the range can't be before its start.");
  if (Date.parse(f.to) - Date.parse(f.from) > 400 * 86_400_000) throw badRequest("Ask for 400 days at most.");
  const events = await eventsBetween(f.from, f.to);
  res.json({ events: f.missing ? [...events, ...(await yearlyDatesMissing(f.from, f.to, events))] : events });
});

const eventBody = z.object({
  title: z.string().trim().min(1).max(150),
  kind: z.enum(["health", "holiday", "season", "custom", "blackout"]).default("custom"),
  start_day: day,
  end_day: day,
  yearly: z.boolean().default(false),
  note: z.string().max(1000).nullable().optional(),
});

/** No-post dates hold posts back, so only people who can approve posts may add or change them. */
function requireEventRights(req: Parameters<typeof userCan>[0], kind: string) {
  if (kind === "blackout" && !userCan(req, "posts.approve")) throw forbidden("Only people who can approve posts can set no-post dates.");
}

const YEARLY_MAX = "A yearly date can last up to 60 days.";
const tooLongForYearly = (e: { yearly: boolean; start_day: string; end_day: string }) => e.yearly && Date.parse(e.end_day) - Date.parse(e.start_day) > 60 * 86_400_000;

/**
 * Posts with a time on the days a no-post date covers (in the next 12 months), so whoever adds it sees straight away
 * which posts it will hold. Each platform's own time counts.
 */
async function postsOnNoPostDate(eventId: number) {
  const today = phToday();
  const ranges = (await eventsBetween(today, addDays(today, 365), { builtIn: false })).filter((e) => e.id === eventId && e.kind === "blackout");
  if (!ranges.length) return [];
  return q<{ id: number; title: string; status: string; at: string }>(
    `SELECT id, title, status, at FROM (
       SELECT DISTINCT ON (p.id) p.id, p.title, p.status, COALESCE(t.scheduled_at, p.scheduled_at) AS at
       FROM posts p LEFT JOIN post_targets t ON t.post_id = p.id AND t.status = 'pending'
       WHERE p.status IN ('draft','changes_requested','in_review','approved','scheduled')
         AND COALESCE(t.scheduled_at, p.scheduled_at) > now()
         AND EXISTS (SELECT 1 FROM unnest($1::date[], $2::date[]) r(s, e)
                     WHERE (COALESCE(t.scheduled_at, p.scheduled_at) AT TIME ZONE 'Asia/Manila')::date BETWEEN r.s AND r.e)
       ORDER BY p.id, at
     ) x ORDER BY at LIMIT 50`,
    [ranges.map((r) => r.start), ranges.map((r) => r.end)],
  );
}

scheduleRouter.post("/events", requirePerm("campaigns.manage"), async (req, res) => {
  const b = parse(eventBody, req.body);
  if (b.end_day < b.start_day) throw badRequest("The end can't be before the start.");
  if (tooLongForYearly(b)) throw badRequest(YEARLY_MAX);
  requireEventRights(req, b.kind);
  const row = await one(
    "INSERT INTO calendar_events (title, kind, start_day, end_day, yearly, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *",
    [b.title, b.kind, b.start_day, b.end_day, b.yearly, b.note ?? null, req.user!.id],
  );
  await audit(req, "calendar.event_added", "calendar_event", row!.id, { title: b.title, kind: b.kind, start: b.start_day, end: b.end_day });
  res.status(201).json({ event: row, affected: b.kind === "blackout" ? await postsOnNoPostDate(row!.id) : [] });
});

scheduleRouter.patch("/events/:id", requirePerm("campaigns.manage"), async (req, res) => {
  const id = intParam(req.params.id);
  const cur = await one("SELECT * FROM calendar_events WHERE id=$1", [id]);
  if (!cur) throw notFound("That date");
  const b = parse(patchOf(eventBody), req.body);
  const next = { ...cur, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) };
  if (next.end_day < next.start_day) throw badRequest("The end can't be before the start.");
  if (tooLongForYearly(next as { yearly: boolean; start_day: string; end_day: string })) throw badRequest(YEARLY_MAX);
  requireEventRights(req, cur.kind);
  requireEventRights(req, next.kind);
  const row = await one(
    "UPDATE calendar_events SET title=$2, kind=$3, start_day=$4, end_day=$5, yearly=$6, note=$7 WHERE id=$1 RETURNING *",
    [id, next.title, next.kind, next.start_day, next.end_day, next.yearly, next.note ?? null],
  );
  await audit(req, "calendar.event_changed", "calendar_event", id, b);
  res.json({ event: row, affected: next.kind === "blackout" ? await postsOnNoPostDate(id) : [] });
});

scheduleRouter.delete("/events/:id", requirePerm("campaigns.manage"), async (req, res) => {
  const id = intParam(req.params.id);
  const cur = await one("SELECT * FROM calendar_events WHERE id=$1", [id]);
  if (!cur) throw notFound("That date");
  requireEventRights(req, cur.kind);
  await q("DELETE FROM calendar_events WHERE id=$1", [id]);
  await audit(req, "calendar.event_removed", "calendar_event", id, { title: cur.title, kind: cur.kind });
  res.json({ ok: true });
});

/** Holy Week of a year as no-post dates, in one click (Palm Sunday to Black Saturday). */
scheduleRouter.post("/events/holy-week", requirePerm("posts.approve"), async (req, res) => {
  const { year } = parse(z.object({ year: z.number().int().min(2000).max(2100) }), req.body);
  const hw = builtInEvents(year, { paydays: false }).find((e) => e.title === "Holy Week")!;
  const dup = await one("SELECT id FROM calendar_events WHERE kind='blackout' AND start_day=$1 AND end_day=$2", [hw.start, hw.end]);
  if (dup) throw conflict(`Holy Week ${year} is already a no-post date.`);
  const row = await one(
    "INSERT INTO calendar_events (title, kind, start_day, end_day, note, created_by) VALUES ($1,'blackout',$2,$3,$4,$5) RETURNING *",
    [`Holy Week ${year}`, hw.start, hw.end, "No posts during Holy Week.", req.user!.id],
  );
  await audit(req, "calendar.event_added", "calendar_event", row!.id, { title: row!.title, kind: "blackout" });
  res.status(201).json({ event: row, affected: await postsOnNoPostDate(row!.id) });
});

/** Awareness and team dates in the next `days`, with what's planned for each (the calendar's "Coming up"). */
scheduleRouter.get("/upcoming", requirePerm("posts.view"), async (req, res) => {
  const { days } = parse(z.object({ days: z.coerce.number().int().min(7).max(120).default(60) }), req.query);
  res.json({ events: await upcomingEvents(days) });
});

// ---------------------------------------------------------------- the year at a glance

scheduleRouter.get("/year", requirePerm("posts.view"), async (req, res) => {
  const { year } = parse(z.object({ year: z.coerce.number().int().min(2000).max(2100) }), req.query);
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const [posts, slots, campaigns, events] = await Promise.all([
    q<{ d: string; published: number; planned: number }>(
      `SELECT to_char(COALESCE(published_at, scheduled_at) AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD') AS d,
              count(*) FILTER (WHERE status = 'published')::int AS published,
              count(*) FILTER (WHERE status <> 'published')::int AS planned
       FROM posts WHERE status <> 'cancelled' AND COALESCE(published_at, scheduled_at) >= (($1::date)::timestamp AT TIME ZONE 'Asia/Manila')
         AND COALESCE(published_at, scheduled_at) < ((($2::date) + 1)::timestamp AT TIME ZONE 'Asia/Manila')
       GROUP BY 1`,
      [from, to],
    ),
    q<{ d: string; n: number }>(
      `SELECT to_char(at AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD') AS d, count(*)::int AS n FROM plan_slots
       WHERE post_id IS NULL AND at > now() AND at >= (($1::date)::timestamp AT TIME ZONE 'Asia/Manila') AND at < ((($2::date) + 1)::timestamp AT TIME ZONE 'Asia/Manila')
       GROUP BY 1`,
      [from, to],
    ),
    q(
      `SELECT id, name, status, start_date, end_date FROM campaigns
       WHERE status <> 'archived' AND start_date IS NOT NULL AND start_date <= $2::date AND COALESCE(end_date, start_date) >= $1::date
       ORDER BY start_date`,
      [from, to],
    ),
    eventsBetween(from, to, { paydays: false }),
  ]);
  const days: Record<string, { published: number; planned: number; slots: number }> = {};
  for (const p of posts) days[p.d] = { published: p.published, planned: p.planned, slots: 0 };
  for (const s of slots) days[s.d] = { ...(days[s.d] ?? { published: 0, planned: 0, slots: 0 }), slots: s.n };
  res.json({ year, days, campaigns, events });
});

// ---------------------------------------------------------------- reserved slots

const slotBody = z.object({
  at: z.string().datetime({ offset: true }),
  topic: z.string().trim().min(1).max(200),
  note: z.string().max(1000).nullable().optional(),
  platforms: z.array(z.enum(PLATFORM_IDS)).max(PLATFORM_IDS.length).default([]),
  campaign_id: z.number().int().positive().nullable().optional(),
});

const SLOT_SQL = `SELECT s.*, c.name AS campaign_name, ps.name AS series_name, ps.message AS series_message, ps.hashtags AS series_hashtags
  FROM plan_slots s LEFT JOIN campaigns c ON c.id = s.campaign_id LEFT JOIN post_series ps ON ps.id = s.series_id`;

scheduleRouter.get("/slots", requirePerm("posts.view"), async (req, res) => {
  const f = parse(z.object({ from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }) }), req.query);
  // Open slots whose time has passed are left out: nothing can be written for them any more.
  res.json({ slots: await q(`${SLOT_SQL} WHERE s.post_id IS NULL AND s.at > now() AND s.at >= $1 AND s.at < $2 ORDER BY s.at`, [f.from, f.to]) });
});

scheduleRouter.get("/slots/:id", requirePerm("posts.view"), async (req, res) => {
  const slot = await one(`${SLOT_SQL} WHERE s.id=$1`, [intParam(req.params.id)]);
  if (!slot) throw notFound("That slot");
  res.json({ slot });
});

scheduleRouter.post("/slots", requirePerm("posts.edit"), async (req, res) => {
  const b = parse(slotBody, req.body);
  if (new Date(b.at).getTime() < Date.now() - 60_000) throw badRequest("Pick a time in the future.");
  const row = await one(
    "INSERT INTO plan_slots (at, topic, note, platforms, campaign_id, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *",
    [b.at, b.topic, b.note ?? null, b.platforms, b.campaign_id ?? null, req.user!.id],
  );
  await audit(req, "calendar.slot_added", "plan_slot", row!.id, { at: b.at, topic: b.topic });
  res.status(201).json({ slot: row });
});

scheduleRouter.patch("/slots/:id", requirePerm("posts.edit"), async (req, res) => {
  const id = intParam(req.params.id);
  const cur = await one("SELECT * FROM plan_slots WHERE id=$1", [id]);
  if (!cur) throw notFound("That slot");
  if (cur.post_id) throw conflict("A post was already written for this slot. Move the post instead.");
  const b = parse(patchOf(slotBody), req.body);
  if (b.at && new Date(b.at).getTime() < Date.now() - 60_000) throw badRequest("Pick a time in the future.");
  const row = await one(
    // A series slot moved by hand remembers the time the series made it for, so the series doesn't put it back; moved
    // back to that time, it's the series' own slot again.
    `UPDATE plan_slots SET series_at=CASE WHEN series_id IS NULL OR $2::timestamptz IS NULL THEN series_at
         WHEN $2::timestamptz = COALESCE(series_at, at) THEN NULL
         WHEN $2::timestamptz <> at THEN COALESCE(series_at, at) ELSE series_at END,
       at=COALESCE($2, at), topic=COALESCE($3, topic), note=CASE WHEN $4 THEN $5 ELSE note END,
       platforms=COALESCE($6, platforms), campaign_id=CASE WHEN $7 THEN $8::int ELSE campaign_id END WHERE id=$1 RETURNING *`,
    [id, b.at ?? null, b.topic ?? null, "note" in b, b.note ?? null, b.platforms ?? null, "campaign_id" in b, b.campaign_id ?? null],
  );
  res.json({ slot: row });
});

scheduleRouter.delete("/slots/:id", requirePerm("posts.edit"), async (req, res) => {
  const id = intParam(req.params.id);
  const rows = await q<{ topic: string; series_id: number | null; series_time: string }>(
    "DELETE FROM plan_slots WHERE id=$1 RETURNING topic, series_id, COALESCE(series_at, at) AS series_time",
    [id],
  );
  if (!rows.length) throw notFound("That slot");
  // A series slot removed by hand stays removed when the series is changed.
  if (rows[0].series_id)
    await q("INSERT INTO plan_slot_skips (series_id, at) VALUES ($1,$2) ON CONFLICT DO NOTHING", [rows[0].series_id, rows[0].series_time]);
  await audit(req, "calendar.slot_removed", "plan_slot", id, { topic: rows[0].topic });
  res.json({ ok: true });
});

// ---------------------------------------------------------------- recurring series

const seriesBody = z.object({
  name: z.string().trim().min(1).max(150),
  topic: z.string().max(1000).nullable().optional(),
  message: z.string().max(5000).nullable().optional(),
  hashtags: z.array(z.string().max(60)).max(30).default([]),
  platforms: z.array(z.enum(PLATFORM_IDS)).min(1, "Pick at least one platform.").max(PLATFORM_IDS.length).default(["facebook"]),
  weekdays: z.array(z.number().int().min(0).max(6)).min(1, "Pick at least one day.").max(7),
  time_of_day: hhmm,
  every_weeks: z.number().int().min(1).max(8).default(1),
  start_day: day,
  end_day: day.nullable().optional(),
  campaign_id: z.number().int().positive().nullable().optional(),
  active: z.boolean().default(true),
});

scheduleRouter.get("/series", requirePerm("posts.view"), async (_req, res) => {
  const rows = await q(
    `SELECT ps.*, c.name AS campaign_name,
            (SELECT count(*) FROM plan_slots s WHERE s.series_id = ps.id AND s.post_id IS NULL AND s.at > now())::int AS open_slots,
            (SELECT min(s.at) FROM plan_slots s WHERE s.series_id = ps.id AND s.post_id IS NULL AND s.at > now()) AS next_at
     FROM post_series ps LEFT JOIN campaigns c ON c.id = ps.campaign_id ORDER BY ps.active DESC, ps.name`,
  );
  res.json({ series: rows });
});

scheduleRouter.post("/series", requirePerm("campaigns.manage"), async (req, res) => {
  const b = parse(seriesBody, req.body);
  if (b.end_day && b.end_day < b.start_day) throw badRequest("The end can't be before the start.");
  const row = await one(
    `INSERT INTO post_series (name, topic, message, hashtags, platforms, weekdays, time_of_day, every_weeks, start_day, end_day, campaign_id, active, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [b.name, b.topic ?? null, b.message ?? null, b.hashtags, b.platforms, [...new Set(b.weekdays)].sort(), b.time_of_day, b.every_weeks, b.start_day, b.end_day ?? null, b.campaign_id ?? null, b.active, req.user!.id],
  );
  await generateSeriesSlots(row!.id);
  await audit(req, "calendar.series_added", "post_series", row!.id, { name: b.name });
  res.status(201).json({ series: row });
});

/**
 * Changing when a series runs (days, time, how often, start or end) redoes its open future slots; slots with a post
 * written, and slots someone moved, stay. Other changes (name, topic, platforms, campaign) are copied onto the open
 * slots in place, so moved slots stay where they are and removed ones don't come back. Stopping removes its open
 * future slots. The series row is locked throughout, so the background job can't make slots for it at the same time.
 */
scheduleRouter.patch("/series/:id", requirePerm("campaigns.manage"), async (req, res) => {
  const id = intParam(req.params.id);
  const b = parse(patchOf(seriesBody), req.body);
  await tx(async (c) => {
    const cur = await one("SELECT * FROM post_series WHERE id=$1 FOR UPDATE", [id], c);
    if (!cur) throw notFound("That series");
    const n = { ...cur, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) };
    if (n.end_day && n.end_day < n.start_day) throw badRequest("The end can't be before the start.");
    const weekdays = [...new Set(n.weekdays as number[])].sort();
    const timing =
      JSON.stringify(weekdays) !== JSON.stringify([...(cur.weekdays as number[])].sort()) ||
      n.time_of_day !== cur.time_of_day ||
      n.every_weeks !== cur.every_weeks ||
      n.start_day !== cur.start_day ||
      (n.end_day ?? null) !== (cur.end_day ?? null);
    const stopped = cur.active && !n.active;
    const started = !cur.active && n.active;
    await q(
      `UPDATE post_series SET name=$2, topic=$3, message=$4, hashtags=$5, platforms=$6, weekdays=$7, time_of_day=$8, every_weeks=$9,
         start_day=$10, end_day=$11, campaign_id=$12, active=$13, generated_until=CASE WHEN $14 THEN NULL ELSE generated_until END, updated_at=now() WHERE id=$1`,
      [id, n.name, n.topic, n.message, n.hashtags, n.platforms, weekdays, n.time_of_day, n.every_weeks, n.start_day, n.end_day ?? null, n.campaign_id ?? null, n.active, timing || started],
      c,
    );
    if (stopped) await q("DELETE FROM plan_slots WHERE series_id=$1 AND post_id IS NULL AND at > now()", [id], c);
    else if (timing) {
      await q("DELETE FROM plan_slots WHERE series_id=$1 AND post_id IS NULL AND at > now() AND series_at IS NULL", [id], c);
      // A moved slot stays only while the time the series made it for still fits the new timing (its weekday, the
      // start and end, and the every-N-weeks rhythm counted from the Monday of the start day, as the generator does).
      await q(
        `DELETE FROM plan_slots s WHERE s.series_id=$1 AND s.post_id IS NULL AND s.at > now() AND s.series_at IS NOT NULL AND NOT (
           extract(dow FROM s.series_at AT TIME ZONE 'Asia/Manila')::int = ANY($2::int[])
           AND to_char(s.series_at AT TIME ZONE 'Asia/Manila', 'HH24:MI') = $3
           AND (s.series_at AT TIME ZONE 'Asia/Manila')::date >= $4::date
           AND ($5::date IS NULL OR (s.series_at AT TIME ZONE 'Asia/Manila')::date <= $5::date)
           AND (((s.series_at AT TIME ZONE 'Asia/Manila')::date - ($4::date - ((extract(isodow FROM $4::date)::int - 1)))) / 7) % $6 = 0)`,
        [id, weekdays, String(n.time_of_day).slice(0, 5), n.start_day, n.end_day ?? null, n.every_weeks],
        c,
      );
    }
    // What the slots show, where it's still the series' own (a slot someone renamed keeps its name).
    if (!stopped)
      await q(
        `UPDATE plan_slots SET topic = CASE WHEN topic = $2 THEN $3 ELSE topic END,
           note = CASE WHEN note IS NOT DISTINCT FROM $4 THEN $5 ELSE note END,
           platforms = CASE WHEN platforms = $6::text[] THEN $7::text[] ELSE platforms END,
           campaign_id = CASE WHEN campaign_id IS NOT DISTINCT FROM $8::int THEN $9::int ELSE campaign_id END
         WHERE series_id=$1 AND post_id IS NULL AND at > now()`,
        [id, cur.name, n.name, cur.topic, n.topic, cur.platforms, n.platforms, cur.campaign_id, n.campaign_id ?? null],
        c,
      );
    if (n.active && (timing || started)) await generateSeriesSlots(id, c);
  });
  await audit(req, "calendar.series_changed", "post_series", id, b);
  res.json({ series: await one("SELECT * FROM post_series WHERE id=$1", [id]) });
});

scheduleRouter.delete("/series/:id", requirePerm("campaigns.manage"), async (req, res) => {
  const id = intParam(req.params.id);
  const cur = await one("SELECT name FROM post_series WHERE id=$1", [id]);
  if (!cur) throw notFound("That series");
  // Its open slots go with it (ON DELETE CASCADE); posts already written stay, unlinked from the slot.
  await q("UPDATE plan_slots SET series_id=NULL WHERE series_id=$1 AND post_id IS NOT NULL", [id]);
  await q("DELETE FROM post_series WHERE id=$1", [id]);
  await audit(req, "calendar.series_removed", "post_series", id, { name: cur.name });
  res.json({ ok: true });
});

// ---------------------------------------------------------------- checks and the queue

/** What to know before scheduling a post at a time: no-post date, too many posts that day, a product repeated too soon. */
// GET (short questions) or POST (with the post's text: in a query string a long post, or one with bold letters or
// emoji, can be too long for the server or a proxy, and the check would silently fail).
const checkHandler = async (req: Request, res: Response) => {
  const f = parse(
    z.object({
      at: z.string().datetime({ offset: true }),
      postId: z.coerce.number().int().positive().optional(),
      platforms: z.string().max(200).optional(),
      text: z.string().max(12_000).optional(),
    }),
    req.method === "POST" ? (req.body ?? {}) : req.query,
  );
  let platforms = (f.platforms ?? "").split(",").filter((p) => (PLATFORM_IDS as readonly string[]).includes(p));
  let text = f.text ?? "";
  if (f.postId) {
    const post = await one("SELECT * FROM posts WHERE id=$1", [f.postId]);
    if (!post) throw notFound("Post");
    if (!platforms.length) platforms = (await q<{ platform: string }>("SELECT platform FROM post_targets WHERE post_id=$1", [f.postId])).map((t) => t.platform);
    if (!text) text = postText(post);
  }
  res.json(await checkSchedule({ postId: f.postId ?? null, at: new Date(f.at), platforms, text }));
};
scheduleRouter.get("/check", requirePerm("posts.view"), checkHandler);
scheduleRouter.post("/check", requirePerm("posts.view"), checkHandler);

/** The next open queue time (shown on the post page before queueing). */
scheduleRouter.get("/queue/next", requirePerm("posts.view"), async (req, res) => {
  const { postId } = parse(z.object({ postId: z.coerce.number().int().positive().optional() }), req.query);
  const at = await nextQueueSlot(new Date(), postId ?? null);
  res.json({ at: at?.toISOString() ?? null });
});

// ---------------------------------------------------------------- pause switch

scheduleRouter.get("/pause", requirePerm("posts.view"), async (_req, res) => {
  const p = await getPause();
  const due = await one<{ n: number }>("SELECT count(*)::int AS n FROM posts WHERE status='scheduled' AND next_attempt_at <= now()");
  res.json({ ...p, overdue: due?.n ?? 0 });
});

scheduleRouter.post("/pause", requirePerm("posts.schedule"), async (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().trim().min(3, "Say why publishing is paused").max(300) }), req.body);
  const cur = await getPause();
  if (cur.paused) throw conflict("Publishing is already paused.");
  await setPause({ paused: true, reason, by: req.user!.id, byName: req.user!.name, at: new Date().toISOString() }, req.user!.id);
  await audit(req, "publishing.paused", "settings", null, { reason });
  await notify(await usersWithPerm("posts.view", [req.user!.id]), {
    kind: "publishing.paused",
    level: "warn",
    title: "Publishing is paused",
    body: `${req.user!.name} paused all publishing: ${reason}. Nothing goes out until it's resumed.`,
    link: "/calendar",
  });
  res.json(await getPause());
});

/**
 * Resumes publishing. Posts whose time passed while paused either go out now ("publish") or wait for a new time
 * ("hold": back to approved), so a backlog doesn't all go out at once after a crisis by accident.
 */
scheduleRouter.post("/resume", requirePerm("posts.schedule"), async (req, res) => {
  const { overdue } = parse(z.object({ overdue: z.enum(["publish", "hold"]) }), req.body);
  const cur = await getPause();
  if (!cur.paused) throw conflict("Publishing isn't paused.");
  let held = 0;
  if (overdue === "hold") {
    const rows = await q<{ id: number }>(
      // The approval-deadline notices start again from a clean slate once it gets a new time (and skip it while held).
      `UPDATE posts SET status='approved', next_attempt_at=NULL, last_error='Held after publishing was paused. Schedule it again.',
         deadline_reminded_at=NULL, deadline_missed_at=NULL, updated_at=now()
       WHERE status='scheduled' AND next_attempt_at <= now() RETURNING id`,
    );
    held = rows.length;
    for (const r of rows) await q("INSERT INTO post_reviews (post_id, user_id, decision, comment) VALUES ($1,$2,'unscheduled','Held after publishing was paused.')", [r.id, req.user!.id]);
  }
  await setPause({ paused: false }, req.user!.id);
  await audit(req, "publishing.resumed", "settings", null, { overdue, held });
  await notify(await usersWithPerm("posts.view", [req.user!.id]), {
    kind: "publishing.resumed",
    level: "good",
    title: "Publishing resumed",
    body: `${req.user!.name} resumed publishing.${held ? ` ${held} post${held === 1 ? "" : "s"} that were due while paused are waiting for a new time.` : ""}`,
    link: "/calendar",
  });
  res.json({ ...(await getPause()), held });
});

// ---------------------------------------------------------------- settings

const settingsBody = z.object({
  queueSlots: z.array(z.object({ dow: z.number().int().min(0).max(6), time: hhmm })).max(42),
  autoQueue: z.boolean(),
  maxPerDayPerPlatform: z.number().int().min(0).max(20),
  repeatDays: z.number().int().min(0).max(60),
  products: z.array(z.string().trim().min(2).max(80)).max(300),
  reminderHours: z.number().int().min(1).max(336),
  holdHours: z.number().int().min(0).max(72),
  awarenessLeadDays: z.number().int().min(0).max(90),
  showPaydays: z.boolean(),
});

scheduleRouter.get("/settings", requirePerm("posts.view"), async (_req, res) => {
  res.json({ settings: await getScheduling(), defaults: DEFAULT_SCHEDULING });
});

scheduleRouter.put("/settings", requirePerm("settings.brand"), async (req, res) => {
  const b = parse(settingsBody, req.body);
  if (b.holdHours >= b.reminderHours) throw badRequest("holdHours: The \"not on time\" notice has to come after the reminder (fewer hours before).");
  const uniq = new Map(b.queueSlots.map((s) => [`${s.dow}-${s.time}`, s]));
  const s = { ...b, queueSlots: [...uniq.values()].sort((x, y) => x.dow - y.dow || x.time.localeCompare(y.time)), products: [...new Set(b.products)] };
  await saveScheduling(s, req.user!.id);
  await audit(req, "settings.scheduling", "settings", null, {});
  res.json({ settings: s });
});

// ---------------------------------------------------------------- campaign templates

/**
 * Copies a campaign to new dates (last October's campaign into this October): the campaign, its posts as drafts with
 * every date moved by the same number of days, and its open slots. The copies go through review as usual.
 */
scheduleRouter.post("/campaigns/:id/copy", requirePerm("campaigns.manage"), async (req, res) => {
  const id = intParam(req.params.id);
  const b = parse(z.object({ name: z.string().trim().min(1).max(150), start_date: day }), req.body);
  const src = await one("SELECT * FROM campaigns WHERE id=$1", [id]);
  if (!src) throw notFound("Campaign");
  const posts = await q(
    `SELECT p.*, (SELECT array_agg(t.platform ORDER BY t.id) FROM post_targets t WHERE t.post_id = p.id) AS platforms
     FROM posts p WHERE p.campaign_id=$1 AND p.status <> 'cancelled' ORDER BY COALESCE(p.published_at, p.scheduled_at, p.created_at)`,
    [id],
  );
  // Where the old campaign started: its start date, or else its first post's day.
  const firstPost = posts.map((p) => p.published_at ?? p.scheduled_at).filter(Boolean)[0];
  const base: string | null = src.start_date ?? (firstPost ? phDayOf(firstPost) : null);
  const shiftDays = base ? Math.round((Date.parse(b.start_date) - Date.parse(base)) / 86_400_000) : 0;
  const shift = (v: string | Date | null) => (v ? new Date(new Date(v).getTime() + shiftDays * 86_400_000) : null);
  const moveDay = (d: string | null) => (d ? addDays(d, shiftDays) : null);
  const today = phToday();

  if (posts.length > 200) throw badRequest("This campaign has more than 200 posts: too many to copy at once.");
  const files: string[] = [];
  // Video files are copied first, outside the transaction (a big video can take a while to copy).
  const prepared = await prepareVideoCopies(
    posts.map((p) => p.media_id),
    files,
  );
  const result = await tx(async (c) => {
    const camp = await one<{ id: number }>(
      "INSERT INTO campaigns (name, objective, description, start_date, end_date, status, created_by) VALUES ($1,$2,$3,$4,$5,'planned',$6) RETURNING id",
      [b.name, src.objective, src.description, b.start_date, moveDay(src.end_date), req.user!.id],
      c,
    );
    let copied = 0;
    let undated = 0;
    for (const p of posts) {
      let at = shift(p.published_at ?? p.scheduled_at);
      // A date that would already be past is left empty, to be planned again.
      if (at && phDayOf(at) < today) {
        at = null;
        undated++;
      }
      const row = await one<{ id: number }>(
        `INSERT INTO posts (title, message, hashtags, image_url, image_prompt, link_url, campaign_id, scheduled_at, source_topic, created_by, last_edited_by,
                            video_url, media_id, extra_media_ids, ig_format, captions)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11,$12,$13,$14,$15) RETURNING id`,
        [p.title, p.message, p.hashtags, p.image_url, p.image_prompt, p.link_url, camp!.id, at, `Copied from campaign "${src.name}"`, req.user!.id, p.video_url,
          await ownVideoCopy(p.media_id, c, files, prepared),
          p.extra_media_ids ?? [], p.ig_format ?? "feed", JSON.stringify(p.captions ?? {})],
        c,
      );
      await q("INSERT INTO post_targets (post_id, platform) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING", [row!.id, p.platforms?.length ? p.platforms : ["facebook"]], c);
      copied++;
    }
    const slots = await q(
      `INSERT INTO plan_slots (at, topic, note, platforms, campaign_id, created_by)
       SELECT at + ($2 || ' days')::interval, topic, note, platforms, $3, $4 FROM plan_slots
       WHERE campaign_id=$1 AND post_id IS NULL AND at + ($2 || ' days')::interval > now() RETURNING id`,
      [id, String(shiftDays), camp!.id, req.user!.id],
      c,
    );
    return { id: camp!.id, copied, undated, slots: slots.length };
  }).catch(async (err) => {
    await removeFiles(files);
    throw err;
  });
  // Copies made beforehand but not used.
  await removeFiles([...prepared.values()]);
  await audit(req, "campaign.copied", "campaign", result.id, { from: id, shiftDays, posts: result.copied });
  res.status(201).json({ campaign: { id: result.id }, posts: result.copied, undated: result.undated, slots: result.slots, shiftDays });
});
