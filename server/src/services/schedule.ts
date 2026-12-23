import { ownVideoCopy, prepareVideoCopies, removeFiles } from "./media.js";
import { complianceOf } from "./signoff.js";
import { env } from "../config/env.js";
import { one, q, tx, type Db, type Row } from "../lib/db.js";
import { errMsg, log } from "../lib/logger.js";
import { getSetting, setSetting } from "../lib/settings.js";
import { graph, requirePage } from "./meta.js";
import { notify, usersWithPerm } from "./notifications.js";
import { composeMessage } from "./publisher.js";
import { getCreds, PLATFORM_LABEL, type PlatformId } from "./platforms/index.js";

// Scheduling for the year ahead: the calendar's dates (health-awareness days, Philippine holidays, paydays, the team's
// own dates and no-post dates), the posting queue, the pause switch, the checks run before a post is scheduled, and the
// background work (recurring series, approval deadlines, expiring posts, reminders before awareness dates).
// Every day here is a Philippine calendar day ("YYYY-MM-DD"), worked out with UTC dates so the server's own time zone
// never moves anything to another day.

export const PH_MS = 8 * 3_600_000;
export const phDayOf = (d: Date | string | number) => new Date(new Date(d).getTime() + PH_MS).toISOString().slice(0, 10);
export const phToday = () => phDayOf(Date.now());
export const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
/** 0 = Sunday … 6 = Saturday. */
export const dowOf = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
/** The moment a Philippine day and time ("HH:MM") happen. */
export const phAt = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+08:00`);
/** "HH:MM" in Philippine time. */
export const phTimeOf = (d: Date | string) => new Date(new Date(d).getTime() + PH_MS).toISOString().slice(11, 16);
export const dayLabel = (day: string) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" }).format(new Date(`${day}T00:00:00Z`));
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const plural = (n: number, w: string, many = `${w}s`) => `${n} ${n === 1 ? w : many}`;

// ---------------------------------------------------------------- settings

export interface QueueSlot {
  /** 0 = Sunday … 6 = Saturday. */
  dow: number;
  /** "HH:MM", Philippine time. */
  time: string;
}
export interface SchedulingSettings {
  /** The weekly posting times the queue fills. */
  queueSlots: QueueSlot[];
  /** Approving a post without picking a time puts it in the next open queue slot. */
  autoQueue: boolean;
  /** Warn when one platform would get more than this many posts on one day (0 = no limit). */
  maxPerDayPerPlatform: number;
  /** Warn when a product on the list below is in another post within this many days (0 = off). */
  repeatDays: number;
  /** Products and medicines to watch for repeats. */
  products: string[];
  /** Hours before a planned time to remind people a post still isn't approved and scheduled. */
  reminderHours: number;
  /** Hours before a planned time after which an unapproved post is reported as not going out on time. */
  holdHours: number;
  /** Days ahead to warn that an awareness date has nothing planned for it. */
  awarenessLeadDays: number;
  /** Show the 15th and the last day of the month (paydays) on the calendar. */
  showPaydays: boolean;
}

export const DEFAULT_SCHEDULING: SchedulingSettings = {
  queueSlots: [
    { dow: 1, time: "09:00" },
    { dow: 3, time: "13:00" },
    { dow: 5, time: "13:00" },
  ],
  autoQueue: false,
  maxPerDayPerPlatform: 2,
  repeatDays: 7,
  products: [],
  reminderHours: 48,
  holdHours: 2,
  awarenessLeadDays: 21,
  showPaydays: true,
};

export const getScheduling = () => getSetting<SchedulingSettings>("scheduling", DEFAULT_SCHEDULING);
export const saveScheduling = (s: SchedulingSettings, userId: number) => setSetting("scheduling", s, userId);

// ---------------------------------------------------------------- pause switch

export interface PauseState {
  paused: boolean;
  reason?: string | null;
  by?: number | null;
  byName?: string | null;
  at?: string | null;
}
export const getPause = () => getSetting<PauseState>("publishing.pause", { paused: false });
export const setPause = (p: PauseState, userId: number) => setSetting("publishing.pause", p, userId);

// ---------------------------------------------------------------- calendar dates

export type EventKind = "health" | "holiday" | "season" | "payday" | "custom" | "blackout";
export interface CalEvent {
  /** Stable id: "b:" + name for built-in dates, "e:" + row id for the team's own. */
  key: string;
  /** The team's own dates only. */
  id?: number;
  title: string;
  kind: EventKind;
  start: string;
  end: string;
  note?: string | null;
  builtIn: boolean;
  yearly?: boolean;
  /** The team's own dates: the saved first and last day (a yearly date's start/end are this year's occurrence). */
  storedStart?: string;
  storedEnd?: string;
  /**
   * A yearly date with no days in the range asked for (only 29 February, outside a leap year; or saved from a later
   * year): start/end are its next days after the range. Only from yearlyDatesMissing, for the Dates window.
   */
  noOccurrence?: boolean;
}

/** Easter Sunday (Gregorian), for Holy Week. */
function easter(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
const lastDayOfMonth = (year: number, m: number) => new Date(Date.UTC(year, m, 0)).toISOString().slice(0, 10);
/** The nth weekday (0 = Sunday) of a month, or the last one when n is -1. */
function nthWeekday(year: number, month: number, dow: number, n: number): string {
  if (n === -1) {
    const last = lastDayOfMonth(year, month);
    return addDays(last, -((dowOf(last) - dow + 7) % 7));
  }
  const first = `${year}-${String(month).padStart(2, "0")}-01`;
  return addDays(first, ((dow - dowOf(first) + 7) % 7) + 7 * (n - 1));
}
const md = (year: number, mmdd: string) => `${year}-${mmdd}`;

// Lunar New Year moves every year; the Philippines observes it as a special day.
const LUNAR_NEW_YEAR: Record<number, string> = {
  2026: "02-17", 2027: "02-06", 2028: "01-26", 2029: "02-13", 2030: "02-03", 2031: "01-23", 2032: "02-11", 2033: "01-31", 2034: "02-19", 2035: "02-08",
  2036: "01-28", 2037: "02-15", 2038: "02-04", 2039: "01-24", 2040: "02-12", 2041: "02-01", 2042: "01-22", 2043: "02-10", 2044: "01-30", 2045: "02-17",
};

const HOLIDAY_NOTE = "Philippine holiday. The official list (and any moved dates) is proclaimed each year: check it before planning around this day.";

/** The built-in dates of one year: health-awareness days and months, Philippine holidays, seasons and paydays. */
export function builtInEvents(year: number, opts: { paydays?: boolean } = {}): CalEvent[] {
  const out: CalEvent[] = [];
  const add = (name: string, kind: EventKind, start: string, end = start, note?: string) =>
    out.push({ key: `b:${name}:${start}`, title: name, kind, start, end, note: note ?? null, builtIn: true });
  const month = (name: string, m: number, note?: string) => add(name, "health", md(year, `${String(m).padStart(2, "0")}-01`), lastDayOfMonth(year, m), note);

  // Health awareness: the days and months a pharmacy brand posts around.
  add("World Cancer Day", "health", md(year, "02-04"));
  add("International Childhood Cancer Day", "health", md(year, "02-15"));
  month("Philippine Heart Month", 2);
  month("Colorectal Cancer Awareness Month", 3);
  add("World Kidney Day", "health", nthWeekday(year, 3, 4, 2));
  add("World Tuberculosis Day", "health", md(year, "03-24"));
  add("World Health Day", "health", md(year, "04-07"));
  add("World Immunization Week", "health", md(year, "04-24"), md(year, "04-30"));
  add("World Malaria Day", "health", md(year, "04-25"));
  add("World No Tobacco Day", "health", md(year, "05-31"));
  month("Dengue Awareness Month", 6, "Philippines. The rainy season starts: dengue prevention, clean-up, when to see a doctor.");
  add("World Blood Donor Day", "health", md(year, "06-14"));
  month("Nutrition Month", 7, "Philippines.");
  add("World Hepatitis Day", "health", md(year, "07-28"));
  month("Breastfeeding Awareness Month", 8, "Philippines.");
  month("Childhood Cancer Awareness Month", 9);
  add("World Pharmacists Day", "health", md(year, "09-25"));
  add("World Heart Day", "health", md(year, "09-29"));
  month("Breast Cancer Awareness Month", 10);
  add("World Mental Health Day", "health", md(year, "10-10"));
  month("Lung Cancer Awareness Month", 11);
  add("World Diabetes Day", "health", md(year, "11-14"));
  add("World AMR Awareness Week", "health", md(year, "11-18"), md(year, "11-24"), "Antimicrobial resistance: taking antibiotics only as prescribed.");
  add("World AIDS Day", "health", md(year, "12-01"));

  // Seasons.
  add("Rainy season: flu and dengue", "season", md(year, "06-01"), md(year, "11-30"), "Flu, dengue and leptospirosis cases rise with the rains.");
  add("Christmas season", "season", md(year, "12-01"), md(year, "12-31"));

  // Philippine holidays.
  const e = easter(year);
  add("New Year's Day", "holiday", md(year, "01-01"), md(year, "01-01"), HOLIDAY_NOTE);
  if (LUNAR_NEW_YEAR[year]) add("Lunar New Year", "holiday", md(year, LUNAR_NEW_YEAR[year]), md(year, LUNAR_NEW_YEAR[year]), HOLIDAY_NOTE);
  add("EDSA People Power anniversary", "holiday", md(year, "02-25"), md(year, "02-25"), HOLIDAY_NOTE);
  add("Holy Week", "holiday", addDays(e, -7), addDays(e, -1), "Maundy Thursday and Good Friday are regular holidays, Black Saturday a special day. Many brands post little or nothing this week.");
  add("Araw ng Kagitingan", "holiday", md(year, "04-09"), md(year, "04-09"), HOLIDAY_NOTE);
  add("Labor Day", "holiday", md(year, "05-01"), md(year, "05-01"), HOLIDAY_NOTE);
  add("Independence Day", "holiday", md(year, "06-12"), md(year, "06-12"), HOLIDAY_NOTE);
  add("Ninoy Aquino Day", "holiday", md(year, "08-21"), md(year, "08-21"), HOLIDAY_NOTE);
  add("National Heroes Day", "holiday", nthWeekday(year, 8, 1, -1), nthWeekday(year, 8, 1, -1), HOLIDAY_NOTE);
  add("All Saints' Day", "holiday", md(year, "11-01"), md(year, "11-01"), HOLIDAY_NOTE);
  add("All Souls' Day", "holiday", md(year, "11-02"), md(year, "11-02"), HOLIDAY_NOTE);
  add("Bonifacio Day", "holiday", md(year, "11-30"), md(year, "11-30"), HOLIDAY_NOTE);
  add("Feast of the Immaculate Conception", "holiday", md(year, "12-08"), md(year, "12-08"), HOLIDAY_NOTE);
  add("Christmas Eve", "holiday", md(year, "12-24"), md(year, "12-24"), HOLIDAY_NOTE);
  add("Christmas Day", "holiday", md(year, "12-25"), md(year, "12-25"), HOLIDAY_NOTE);
  add("Rizal Day", "holiday", md(year, "12-30"), md(year, "12-30"), HOLIDAY_NOTE);
  add("New Year's Eve", "holiday", md(year, "12-31"), md(year, "12-31"), HOLIDAY_NOTE);

  if (opts.paydays !== false)
    for (let m = 1; m <= 12; m++) {
      add("Payday", "payday", `${year}-${String(m).padStart(2, "0")}-15`);
      add("Payday", "payday", lastDayOfMonth(year, m));
    }
  return out;
}

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
/**
 * A yearly date's days in the year it starts in: from its start month-day to its end month-day (so "28 Feb – 1 Mar"
 * covers 1 March every year, whether or not February has a 29th that year). A range that crosses New Year ends in the
 * next year. 29 February in a year without one: a start moves to 1 March and an end to 28 February (a date that is only
 * 29 February is skipped that year).
 */
export function yearlyOccurrence(startDay: string, endDay: string, year: number): { start: string; end: string } | null {
  const yearsAcross = Number(endDay.slice(0, 4)) - Number(startDay.slice(0, 4));
  const at = (y: number, mmdd: string, side: "start" | "end") =>
    mmdd === "02-29" && !isLeap(y) ? (side === "start" ? `${y}-03-01` : `${y}-02-28`) : `${y}-${mmdd}`;
  const start = at(year, startDay.slice(5), "start");
  const end = at(year + yearsAcross, endDay.slice(5), "end");
  return end < start ? null : { start, end };
}

/** Every calendar date that touches the days from..to (inclusive): built-in ones and the team's own. */
export async function eventsBetween(from: string, to: string, opts: { builtIn?: boolean; paydays?: boolean } = {}): Promise<CalEvent[]> {
  const out: CalEvent[] = [];
  const y0 = Number(from.slice(0, 4));
  const y1 = Number(to.slice(0, 4));
  const overlaps = (e: { start: string; end: string }) => e.start <= to && e.end >= from;
  if (opts.builtIn !== false) {
    const paydays = opts.paydays ?? (await getScheduling()).showPaydays;
    for (let y = y0; y <= y1; y++) out.push(...builtInEvents(y, { paydays }).filter(overlaps));
  }
  const rows = await q<{ id: number; title: string; kind: EventKind; start_day: string; end_day: string; yearly: boolean; note: string | null }>(
    "SELECT id, title, kind, start_day, end_day, yearly, note FROM calendar_events WHERE yearly OR (start_day <= $2 AND end_day >= $1) ORDER BY start_day",
    [from, to],
  );
  for (const r of rows) {
    if (!r.yearly) {
      out.push({ key: `e:${r.id}`, id: r.id, title: r.title, kind: r.kind, start: r.start_day, end: r.end_day, note: r.note, builtIn: false, yearly: false, storedStart: r.start_day, storedEnd: r.end_day });
      continue;
    }
    // The same month and day every year (a range that crosses New Year carries into the next year), from the year it
    // was saved for: not in the years before.
    for (let y = Math.max(y0 - 1, Number(r.start_day.slice(0, 4))); y <= y1; y++) {
      const occ = yearlyOccurrence(r.start_day, r.end_day, y);
      if (!occ) continue;
      const ev = { key: `e:${r.id}:${y}`, id: r.id, title: r.title, kind: r.kind, start: occ.start, end: occ.end, note: r.note, builtIn: false, yearly: true, storedStart: r.start_day, storedEnd: r.end_day };
      if (overlaps(ev)) out.push(ev);
    }
  }
  return out.sort((a, b) => a.start.localeCompare(b.start) || a.title.localeCompare(b.title));
}

/**
 * The team's yearly dates that have no days from..to (shown: what eventsBetween gave for that range), each at its next
 * days after the range and marked noOccurrence, so the Dates window can still list, change and remove them.
 */
export async function yearlyDatesMissing(from: string, to: string, shown: CalEvent[]): Promise<CalEvent[]> {
  const have = new Set(shown.filter((e) => !e.builtIn && e.id != null).map((e) => e.id));
  const rows = await q<{ id: number; title: string; kind: EventKind; start_day: string; end_day: string; note: string | null }>(
    "SELECT id, title, kind, start_day, end_day, note FROM calendar_events WHERE yearly ORDER BY start_day",
  );
  const out: CalEvent[] = [];
  for (const r of rows) {
    if (have.has(r.id)) continue;
    // A leap year comes within 8 years; a date saved for a later year starts then.
    const y0 = Math.max(Number(from.slice(0, 4)), Number(r.start_day.slice(0, 4)));
    for (let y = y0; y <= y0 + 8; y++) {
      const occ = yearlyOccurrence(r.start_day, r.end_day, y);
      if (!occ || occ.start <= to) continue;
      out.push({ key: `e:${r.id}:next`, id: r.id, title: r.title, kind: r.kind, start: occ.start, end: occ.end, note: r.note, builtIn: false, yearly: true, storedStart: r.start_day, storedEnd: r.end_day, noOccurrence: true });
      break;
    }
  }
  return out;
}

/** The no-post date covering a Philippine day, if there is one. */
export async function blackoutOn(day: string): Promise<CalEvent | null> {
  const list = await eventsBetween(day, day, { builtIn: false });
  return list.find((e) => e.kind === "blackout") ?? null;
}

// ---------------------------------------------------------------- checks before scheduling

export interface ScheduleCheck {
  /** A no-post date on that day: scheduling needs someone who can approve to allow it. */
  blackout: CalEvent | null;
  /** Things worth a second look; they don't stop anything. */
  warnings: string[];
  /** What else is on that day (awareness days, holidays), for context. */
  events: CalEvent[];
}

const ACTIVE = "('in_review','approved','scheduled','publishing','published')";

/**
 * What to know before a post goes out at a time: a no-post date, too many posts on one platform that day, and the same
 * product in another post too soon. postId: the post being scheduled (left out of the counts).
 */
export async function checkSchedule(opts: { postId?: number | null; at: Date; platforms: string[]; text: string }): Promise<ScheduleCheck> {
  const s = await getScheduling();
  const day = phDayOf(opts.at);
  const [events, blackout] = await Promise.all([eventsBetween(day, day, { paydays: false }), blackoutOn(day)]);
  const warnings: string[] = [];
  const id = opts.postId ?? 0;

  if (s.maxPerDayPerPlatform > 0 && opts.platforms.length) {
    const rows = await q<{ platform: string; n: number }>(
      `SELECT t.platform, count(DISTINCT p.id)::int AS n FROM posts p JOIN post_targets t ON t.post_id = p.id
       WHERE p.id <> $1 AND p.status IN ${ACTIVE} AND t.platform = ANY($2::text[])
         AND COALESCE(t.published_at, t.scheduled_at, p.published_at, p.scheduled_at) >= (($3::date)::timestamp AT TIME ZONE 'Asia/Manila')
         AND COALESCE(t.published_at, t.scheduled_at, p.published_at, p.scheduled_at) < ((($3::date) + 1)::timestamp AT TIME ZONE 'Asia/Manila')
       GROUP BY t.platform`,
      [id, opts.platforms, day],
    );
    for (const r of rows)
      if (r.n >= s.maxPerDayPerPlatform)
        warnings.push(
          `${PLATFORM_LABEL[r.platform as PlatformId] ?? r.platform} already has ${plural(r.n, "post")} on ${dayLabel(day)} (the limit is ${s.maxPerDayPerPlatform} a day).`,
        );
  }

  if (s.repeatDays > 0 && s.products.length && opts.text.trim()) {
    const text = opts.text.toLowerCase();
    const named = s.products.filter((p) => p.trim() && text.includes(p.trim().toLowerCase()));
    for (const product of named.slice(0, 5)) {
      const other = await one<{ id: number; title: string; at: string }>(
        `SELECT p.id, p.title, COALESCE(p.published_at, p.scheduled_at) AS at FROM posts p
         WHERE p.id <> $1 AND p.status IN ${ACTIVE} AND (p.title ILIKE $2 OR p.message ILIKE $2)
           AND COALESCE(p.published_at, p.scheduled_at) BETWEEN $3::timestamptz - ($4 || ' days')::interval AND $3::timestamptz + ($4 || ' days')::interval
         ORDER BY abs(extract(epoch FROM COALESCE(p.published_at, p.scheduled_at) - $3::timestamptz)) LIMIT 1`,
        [id, `%${product.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%`, opts.at.toISOString(), String(s.repeatDays)],
      );
      if (other) warnings.push(`"${product.trim()}" is also in "${other.title}" on ${dayLabel(phDayOf(other.at))}, within ${plural(s.repeatDays, "day")}.`);
    }
  }
  return { blackout, warnings, events: events.filter((e) => e.kind !== "blackout") };
}

/** The text the checks read: the post's title, its text and hashtags, and each platform's own caption. */
export function postText(post: Row): string {
  const own = Object.values((post.captions as Record<string, string> | null) ?? {});
  return [post.title, composeMessage(post as { message: string; hashtags: string[] }), ...own].join("\n");
}

// ---------------------------------------------------------------- the queue

/**
 * The next open queue time after `after`: a weekly queue slot that isn't on a no-post date and has no other post
 * within half an hour. Looks up to 12 weeks ahead. `taken`: times already given out in this run (bulk queueing).
 */
export async function nextQueueSlot(after: Date, excludePostId: number | null = null, taken: Date[] = []): Promise<Date | null> {
  const s = await getScheduling();
  if (!s.queueSlots.length) return null;
  const start = phDayOf(after);
  const end = addDays(start, 84);
  const [busy, events] = await Promise.all([
    q<{ at: Date }>(
      `SELECT COALESCE(t.scheduled_at, p.scheduled_at) AS at FROM posts p JOIN post_targets t ON t.post_id = p.id
       WHERE p.status IN ('scheduled','publishing') AND p.id <> $1 AND COALESCE(t.scheduled_at, p.scheduled_at) BETWEEN $2 AND $3`,
      [excludePostId ?? 0, after, phAt(end, "23:59")],
    ),
    eventsBetween(start, end, { builtIn: false }),
  ]);
  const blackout = events.filter((e) => e.kind === "blackout");
  const times = [...busy.map((b) => new Date(b.at).getTime()), ...taken.map((t) => t.getTime())];
  const slots = [...s.queueSlots].sort((a, b) => a.time.localeCompare(b.time));
  for (let day = start; day <= end; day = addDays(day, 1)) {
    if (blackout.some((b) => day >= b.start && day <= b.end)) continue;
    for (const slot of slots.filter((x) => x.dow === dowOf(day))) {
      const at = phAt(day, slot.time);
      if (at.getTime() < after.getTime() + 15 * 60_000) continue;
      if (times.some((t) => Math.abs(t - at.getTime()) < 30 * 60_000)) continue;
      return at;
    }
  }
  return null;
}

// ---------------------------------------------------------------- per-platform times

/** A scheduled post's next due time: the earliest time of a platform it still has to go to. */
export async function refreshNextAttempt(postId: number, db?: Db) {
  await q(
    `UPDATE posts p SET next_attempt_at = COALESCE(
       (SELECT min(COALESCE(t.scheduled_at, p.scheduled_at)) FROM post_targets t WHERE t.post_id = p.id AND t.status = 'pending'), p.scheduled_at)
     WHERE p.id = $1 AND p.status = 'scheduled'`,
    [postId],
    db,
  );
}

/** Moves each platform's own time along with the post (a post moved a day later keeps its platforms' times apart). */
export async function shiftTargetTimes(postId: number, ms: number, db?: Db) {
  if (!ms) return;
  await q("UPDATE post_targets SET scheduled_at = scheduled_at + ($2 || ' milliseconds')::interval WHERE post_id=$1 AND scheduled_at IS NOT NULL AND status <> 'published'", [
    postId,
    String(ms),
  ], db);
}

// ---------------------------------------------------------------- background work

/**
 * Recurring series: reserve their slots up to 8 weeks ahead. Each series is done under a lock on its row, so a change
 * to the series (PATCH /schedule/series/:id) and this background run never work on it at the same time. Slots someone
 * moved (series_at) or removed (plan_slot_skips) aren't made again. db: the caller's transaction, which already holds
 * the series' lock (only with a seriesId).
 */
export async function generateSeriesSlots(seriesId?: number, db?: Db) {
  const today = phToday();
  const horizon = addDays(today, 56);
  const DUE = `active AND ($1::int IS NULL OR id = $1) AND (end_day IS NULL OR end_day >= $2::date) AND (generated_until IS NULL OR generated_until < $3::date)`;
  const ids = await q<{ id: number }>(`SELECT id FROM post_series WHERE ${DUE}`, [seriesId ?? null, today, horizon], db);
  for (const { id } of ids) {
    const run = async (c: Db) => {
      const s = await one(`SELECT * FROM post_series WHERE ${DUE} FOR UPDATE`, [id, today, horizon], c);
      if (!s) return; // changed or stopped in the meantime
      const startDay: string = s.start_day;
      const from = [startDay, today, s.generated_until ? addDays(s.generated_until, 1) : startDay].sort().at(-1)!;
      const until = s.end_day && s.end_day < horizon ? s.end_day : horizon;
      // Weeks count from the Monday of the start day, so "every 2 weeks" keeps the same rhythm however often it's made.
      const anchor = addDays(startDay, -((dowOf(startDay) + 6) % 7));
      // No-post dates: nothing is reserved on them (nothing would go out then anyway).
      const blackout = from <= until ? (await eventsBetween(from, until, { builtIn: false })).filter((e) => e.kind === "blackout") : [];
      for (let day = from; day <= until; day = addDays(day, 1)) {
        if (!(s.weekdays as number[]).includes(dowOf(day))) continue;
        if (blackout.some((b) => day >= b.start && day <= b.end)) continue;
        if (Math.floor(daysBetween(anchor, day) / 7) % s.every_weeks !== 0) continue;
        const at = phAt(day, s.time_of_day);
        if (at.getTime() < Date.now()) continue;
        await q(
          `INSERT INTO plan_slots (at, topic, note, platforms, campaign_id, series_id, created_by)
           SELECT $1::timestamptz, $2::text, $3::text, $4::text[], $5::int, $6::int, $7::int
           WHERE NOT EXISTS (SELECT 1 FROM plan_slots WHERE series_id = $6::int AND series_at = $1::timestamptz)
             AND NOT EXISTS (SELECT 1 FROM plan_slot_skips WHERE series_id = $6::int AND at = $1::timestamptz)
           ON CONFLICT (series_id, at) WHERE series_id IS NOT NULL DO NOTHING`,
          [at, s.name, s.topic, s.platforms, s.campaign_id, s.id, s.created_by],
          c,
        );
      }
      await q("UPDATE post_series SET generated_until=$2 WHERE id=$1", [s.id, until], c);
    };
    if (db) await run(db);
    else await tx(run);
  }
}

/**
 * Whether the pharmaceutical team still has blocking problems to sign off (the same check as approval: captions and
 * subtitles included). Not when only subtitles are still being made: that's nothing for them to do yet.
 */
async function complianceBlocked(post: Row): Promise<boolean> {
  return (await complianceOf(post)).open > 0;
}

/**
 * Approval deadlines for posts with a planned time that aren't scheduled yet:
 * - reminderHours before: whoever has to act next is reminded (the author, approvers, the pharmaceutical team, or
 *   whoever schedules);
 * - holdHours before: the author and approvers are told it won't go out at the planned time. (An unapproved post is
 *   never published, so it's already held; this makes sure people know.)
 */
export async function approvalDeadlines() {
  const s = await getScheduling();
  const due = await q(
    // Not posts held back by the publisher (a no-post day, or due while publishing was paused): their people were
    // already told it was held, so a "won't go out on time" notice on top would only repeat it.
    `SELECT * FROM posts WHERE status IN ('draft','changes_requested','in_review','approved')
       AND NOT (status = 'approved' AND next_attempt_at IS NULL AND COALESCE(last_error, '') LIKE 'Held%')
       AND scheduled_at > now() - interval '1 day' AND scheduled_at <= now() + ($1 || ' hours')::interval
       AND (deadline_reminded_at IS NULL OR (deadline_missed_at IS NULL AND scheduled_at <= now() + ($2 || ' hours')::interval))
     ORDER BY scheduled_at LIMIT 50`,
    [String(s.reminderHours), String(s.holdHours)],
  );
  for (const p of due) {
    const when = `${dayLabel(phDayOf(p.scheduled_at))}, ${phTimeOf(p.scheduled_at)}`;
    const missed = new Date(p.scheduled_at).getTime() <= Date.now() + s.holdHours * 3_600_000;
    const authors = [p.created_by, p.last_edited_by];
    let who: (number | null)[] = authors;
    let step = "isn't sent for review yet";
    if (p.status === "in_review") {
      who = (await usersWithPerm("posts.approve")).filter((u) => u !== p.created_by && u !== p.last_edited_by);
      step = "is waiting for approval";
      if (await complianceBlocked(p)) {
        who = [...who, ...(await usersWithPerm("posts.compliance_signoff"))];
        step = "is waiting for approval and the pharmaceutical team's sign-off";
      }
    } else if (p.status === "approved") {
      who = await usersWithPerm("posts.schedule");
      step = "is approved but not scheduled";
    }
    // Claimed before telling anyone: when two server copies tick at once, only the one whose update comes back notifies.
    const claimed = missed
      ? await one(
          "UPDATE posts SET deadline_missed_at=now(), deadline_reminded_at=COALESCE(deadline_reminded_at, now()) WHERE id=$1 AND deadline_missed_at IS NULL RETURNING id",
          [p.id],
        )
      : await one("UPDATE posts SET deadline_reminded_at=now() WHERE id=$1 AND deadline_reminded_at IS NULL RETURNING id", [p.id]);
    if (!claimed) continue;
    if (missed) {
      await notify([...new Set([...who, ...authors])], {
        kind: "post.deadline",
        level: "bad",
        title: "A post won't go out on time",
        body: `"${p.title}" was planned for ${when} (Philippine time) but ${step}. It won't be published until it's approved and scheduled: pick a new time.`,
        link: `/posts/${p.id}`,
      });
    } else {
      await notify(who, {
        kind: "post.deadline",
        level: "warn",
        title: "A planned post needs you soon",
        body: `"${p.title}" is planned for ${when} (Philippine time) and ${step}.`,
        link: `/posts/${p.id}`,
      });
    }
  }
}

/**
 * Posts past their end date. Whatever hasn't gone out yet is cancelled; whatever is live is taken down from Facebook,
 * and the team is told to remove it from the other platforms (they can't be removed automatically). The post is locked
 * first, so the publisher can't start sending it in the meantime (it also skips posts past their end date).
 */
export async function expirePosts() {
  // Not posts already finished without anything live (cancelled, or failed everywhere): there's nothing to stop or take
  // down, and a note on them would only say "Nothing was live." One that is live somewhere is still taken down.
  const DUE = `expires_at <= now() AND expired_at IS NULL AND status <> 'publishing'
    AND (status NOT IN ('cancelled','failed') OR EXISTS (SELECT 1 FROM post_targets t WHERE t.post_id = posts.id AND t.status = 'published'))`;
  const due = await q<{ id: number }>(`SELECT id FROM posts WHERE ${DUE} LIMIT 20`);
  for (const { id } of due) {
    const claimed = await tx(async (c) => {
      const p = await one(`SELECT * FROM posts WHERE id=$1 AND ${DUE} FOR UPDATE SKIP LOCKED`, [id], c);
      if (!p) return null;
      const targets = await q<{ platform: PlatformId; status: string; external_id: string | null; url: string | null }>(
        "SELECT platform, status, external_id, external_url AS url FROM post_targets WHERE post_id=$1",
        [id],
        c,
      );
      const stillToGo = !["published", "failed", "cancelled"].includes(p.status);
      // Nothing more goes out: waiting platforms are dropped and the post is cancelled unless it's fully out.
      if (stillToGo) await q("UPDATE posts SET status='cancelled', next_attempt_at=NULL, updated_at=now() WHERE id=$1", [id], c);
      await q("UPDATE posts SET expired_at=now() WHERE id=$1", [id], c);
      return { p, targets, stillToGo };
    });
    if (!claimed) continue;
    const { p, targets, stillToGo } = claimed;
    const people = [p.created_by, p.approved_by, p.last_edited_by];
    const live = targets.filter((t) => t.status === "published");
    const removed: string[] = [];
    const manual: string[] = [];
    for (const t of live) {
      // Only a post that test mode recorded was never really out. A real post (published before test mode was turned
      // on) is still up: in test mode nothing is sent to the platform, so it has to be removed by hand.
      if (t.external_id?.startsWith("dryrun_")) {
        removed.push(`${PLATFORM_LABEL[t.platform]} (Test mode)`);
        continue;
      }
      if (env.PUBLISH_DRY_RUN) {
        manual.push(PLATFORM_LABEL[t.platform]);
        continue;
      }
      if (t.platform === "facebook" && t.external_id) {
        try {
          const page = await requirePage();
          await graph(t.external_id, { method: "DELETE", token: page.token });
          removed.push(PLATFORM_LABEL[t.platform]);
          continue;
        } catch (err) {
          log.warn("Couldn't take an expired post down from Facebook", { postId: p.id, error: errMsg(err) });
        }
      }
      manual.push(t.url ? `${PLATFORM_LABEL[t.platform]} (${t.url})` : PLATFORM_LABEL[t.platform]);
    }
    const parts = [
      stillToGo && (live.length ? "The platforms it hadn't reached yet were cancelled." : "It hadn't gone out, so it was cancelled."),
      removed.length && `Taken down from ${removed.join(", ")}.`,
      manual.length && `Remove it by hand from ${manual.join(", ")}.`,
    ].filter(Boolean);
    const note = `End date passed. ${parts.join(" ") || "Nothing was live."}`;
    await q("INSERT INTO post_reviews (post_id, user_id, decision, comment) VALUES ($1, NULL, $2, $3)", [p.id, stillToGo ? "cancelled" : "comment", note.slice(0, 1000)]);
    if (!stillToGo && !live.length) continue; // failed earlier with nothing live: nothing to tell
    await notify(people, {
      kind: "post.expired",
      level: manual.length ? "warn" : "info",
      title: manual.length ? "An expired post needs taking down" : live.length ? "An expired post was taken down" : "A post expired before it went out",
      body: `"${p.title}": ${note}`,
      link: `/posts/${p.id}`,
    });
  }
}

/** How many posts and reserved slots are planned for an awareness date (from 3 days before it, up to a week in). */
export async function plannedFor(ev: CalEvent): Promise<number> {
  const from = addDays(ev.start, -3);
  const to = [ev.end, addDays(ev.start, 7)].sort()[0];
  const r = await one<{ n: number }>(
    `SELECT ((SELECT count(*) FROM posts WHERE status <> 'cancelled' AND COALESCE(published_at, scheduled_at) >= (($1::date)::timestamp AT TIME ZONE 'Asia/Manila')
                AND COALESCE(published_at, scheduled_at) < ((($2::date) + 1)::timestamp AT TIME ZONE 'Asia/Manila'))
           + (SELECT count(*) FROM plan_slots WHERE post_id IS NULL AND at > now() AND at >= (($1::date)::timestamp AT TIME ZONE 'Asia/Manila')
                AND at < ((($2::date) + 1)::timestamp AT TIME ZONE 'Asia/Manila')))::int AS n`,
    [from, to],
  );
  return r?.n ?? 0;
}

/** Awareness dates and the team's own dates coming up in the next `days`, with what's planned for each. */
export async function upcomingEvents(days: number) {
  const today = phToday();
  const list = (await eventsBetween(addDays(today, 1), addDays(today, days), { paydays: false })).filter(
    (e) => e.start > today && (e.kind === "health" || e.kind === "custom" || e.kind === "season"),
  );
  const out: (CalEvent & { inDays: number; planned: number })[] = [];
  for (const e of list) out.push({ ...e, inDays: daysBetween(today, e.start), planned: await plannedFor(e) });
  return out;
}

/** Once per date: tell the people who write posts an awareness date is coming with nothing planned for it. */
export async function awarenessReminders() {
  const s = await getScheduling();
  if (!s.awarenessLeadDays) return;
  for (const e of await upcomingEvents(s.awarenessLeadDays)) {
    if (e.planned || e.kind === "season") continue;
    const key = `${e.key}`;
    const fresh = await q("INSERT INTO calendar_reminders (key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING key", [key]);
    if (!fresh.length) continue;
    await notify(await usersWithPerm("posts.edit"), {
      kind: "calendar.upcoming",
      level: "info",
      title: `${e.title} starts in ${plural(e.inDays, "day")}`,
      body: `${dayLabel(e.start)}. Nothing is planned for it yet.`,
      link: `/calendar?date=${e.start}`,
    });
  }
}

/**
 * Evergreen posts: every evergreen_days after the post (or its last copy) went out, a fresh copy is made as a draft,
 * on the same platforms, for the team to check, approve and schedule as usual. Nothing is reposted on its own.
 */
export async function recycleEvergreen() {
  const due = await q<{ id: number; media_id: number | null }>(
    // Not past its end date (a finished promotion isn't reposted), and no earlier copy still waiting untouched in
    // drafts (so unused copies don't pile up: the next one comes once that one is used or deleted).
    `SELECT p.id, p.media_id FROM posts p WHERE p.evergreen AND p.status='published' AND p.published_at IS NOT NULL
       AND (p.expires_at IS NULL OR p.expires_at > now())
       AND COALESCE(p.last_recycled_at, p.published_at) <= now() - (p.evergreen_days || ' days')::interval
       AND NOT EXISTS (SELECT 1 FROM posts c WHERE c.recycled_from = p.id AND c.status = 'draft')
     LIMIT 10`,
  );
  for (const { id, media_id } of due) {
    const files: string[] = [];
    // The video is copied before the transaction (copying a big file mustn't hold a database connection).
    const prepared = await prepareVideoCopies([media_id], files);
    const copy = await tx(async (c) => {
      const p = await one(
        `UPDATE posts SET last_recycled_at=now() WHERE id=$1 AND evergreen AND (expires_at IS NULL OR expires_at > now())
           AND COALESCE(last_recycled_at, published_at) <= now() - (evergreen_days || ' days')::interval RETURNING *`,
        [id],
        c,
      );
      if (!p) return null;
      const mediaId = await ownVideoCopy(p.media_id, c, files, prepared);
      const row = await one<{ id: number }>(
        `INSERT INTO posts (title, message, hashtags, image_url, image_prompt, link_url, campaign_id, source_topic, created_by, last_edited_by,
                            video_url, media_id, extra_media_ids, ig_format, captions, recycled_from)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
        [p.title, p.message, p.hashtags, p.image_url, p.image_prompt, p.link_url, p.campaign_id, `Evergreen repost of "${String(p.title).slice(0, 150)}"`, p.created_by,
          p.video_url, mediaId, p.extra_media_ids ?? [], p.ig_format ?? "feed", JSON.stringify(p.captions ?? {}), p.id],
        c,
      );
      await q(
        "INSERT INTO post_targets (post_id, platform) SELECT $1, platform FROM post_targets WHERE post_id=$2 ON CONFLICT DO NOTHING",
        [row!.id, p.id],
        c,
      );
      await q("INSERT INTO post_targets (post_id, platform) SELECT $1, 'facebook' WHERE NOT EXISTS (SELECT 1 FROM post_targets WHERE post_id=$1)", [row!.id], c);
      return { from: p, id: row!.id };
    }).catch(async (err) => {
      await removeFiles(files);
      throw err;
    });
    await removeFiles([...prepared.values()]); // made beforehand but not used (it was claimed by another run)
    if (!copy) continue;
    await notify([copy.from.created_by, copy.from.last_edited_by], {
      kind: "post.evergreen",
      level: "info",
      title: "An evergreen post is ready to go again",
      body: `A fresh copy of "${copy.from.title}" is in drafts. Check it's still accurate, then send it for review.`,
      link: `/posts/${copy.id}`,
    });
  }
}

/**
 * Sign-ins that can't renew themselves (LinkedIn's last 60 days): the administrators are told 7 days before, and again
 * the day it expires, so scheduled LinkedIn posts don't start failing without warning. Once per sign-in.
 */
export async function warnExpiringSignIns() {
  const c = await getCreds("linkedin").catch(() => null);
  const exp = Number(c?.expiresAt ?? 0);
  if (!c?.accessToken || !exp) return;
  const days = Math.ceil((exp - Date.now()) / 86_400_000);
  if (days > 7) return;
  const stage = days <= 0 ? "expired" : "soon";
  const fresh = await q("INSERT INTO calendar_reminders (key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING key", [`signin:linkedin:${exp}:${stage}`]);
  if (!fresh.length) return;
  await notify(await usersWithPerm("settings.manage"), {
    kind: "platform.expiring",
    level: stage === "expired" ? "bad" : "warn",
    title: stage === "expired" ? "The LinkedIn sign-in has expired" : `The LinkedIn sign-in expires in ${plural(days, "day")}`,
    body: `LinkedIn sign-ins last 60 days. Press Connect again in Settings → Social accounts${stage === "expired" ? ": LinkedIn posts can't go out until then." : " before it runs out, or LinkedIn posts will fail."}`,
    link: "/settings?tab=social",
  });
}

let ticking = false;
/** Every few minutes: series slots, approval deadlines, expiring posts and awareness reminders. */
export async function schedulingTick() {
  if (ticking) return;
  ticking = true;
  try {
    for (const [name, fn] of [
      ["series slots", () => generateSeriesSlots()],
      ["approval deadlines", approvalDeadlines],
      ["expiring posts", expirePosts],
      ["awareness reminders", awarenessReminders],
      ["evergreen copies", recycleEvergreen],
      ["expiring sign-ins", warnExpiringSignIns],
    ] as const) {
      await fn().catch((err) => log.error(`Scheduling: ${name} failed`, { error: errMsg(err) }));
    }
  } finally {
    ticking = false;
  }
}
