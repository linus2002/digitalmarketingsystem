import { env } from "../config/env.js";
import { one, q, tx } from "../lib/db.js";
import { conflict, HttpError, notFound } from "../lib/http.js";
import { errMsg, log } from "../lib/logger.js";
import { getBrand } from "../lib/settings.js";
import { aiStatus, chatJson } from "./ai.js";
import { activity, DEFAULT_SCHEDULE, runState, startRun } from "./bots.js";
import { dayNumber, isBusy, lockedDays, noPostDays, plannedDays, totals, withDbLock, type Totals } from "./digest.js";
import { notify, usersWithPerm } from "./notifications.js";
import { getScheduling, upcomingEvents } from "./schedule.js";

// Morning brief: one page every morning (7:00 AM Philippine time) on what's working, what's waiting on the team and
// what to do next. Like the weekly digest, code works out every number and the AI only writes the sentences (with a
// plain version from the numbers when the AI isn't available). The "next" actions wait for a person: approving a post
// idea hands it to the AI bots as a batch they write, check and schedule. Nothing is posted without the usual approval.

const PH_MS = 8 * 3_600_000;
const BRIEF_HOUR = 7;
const START = (p: string) => `((${p}::date)::timestamp AT TIME ZONE 'Asia/Manila')`;
const END = (p: string) => `(((${p}::date) + 1)::timestamp AT TIME ZONE 'Asia/Manila')`;

export const phToday = () => new Date(Date.now() + PH_MS).toISOString().slice(0, 10);
const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const weekday = (day: string) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long" }).format(new Date(`${day}T00:00:00Z`));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const fmt = (n: number) => n.toLocaleString("en-PH");
/** Feed text can't close or open a fenced block: every angle bracket goes (removing only "<<<" once can rebuild one). */
const noFence = (s: string) => s.replace(/[<>]/g, "").trim();
const shortDay = (day: string) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${day}T00:00:00Z`));
/** "Tue 9 Dec–Thu 11 Dec, Sat 13 Dec": runs of days next to each other are joined. */
function gapList(days: string[]): string {
  const runs: string[][] = [];
  for (const d of days) {
    const last = runs.at(-1);
    if (last && addDays(last.at(-1)!, 1) === d) last.push(d);
    else runs.push([d]);
  }
  return runs.map((r) => (r.length > 1 ? `${shortDay(r[0])}–${shortDay(r.at(-1)!)}` : shortDay(r[0]))).join(", ");
}

// ---------------------------------------------------------------- the numbers

export interface BriefPost {
  id: number;
  title: string;
  excerpt: string;
  reach: number | null;
  engagement: number | null;
}
export interface BriefTrend {
  label: string;
  angle: string;
  why: string;
  link: string | null;
  source: "topics" | "google";
}
export interface BriefStats {
  day: string;
  yesterday: Totals & { linkClicks: number };
  /** Average day over the 7 days before yesterday, to compare with. */
  usual: Totals & { linkClicks: number };
  measured: boolean;
  topPost: BriefPost | null;
  waiting: { review: number; failed: number; comments: number; inquiries: number; botItems: number };
  /** Posts with a time today: out already, scheduled, approved or waiting for approval. */
  today: { scheduled: number };
  emptyDays: string[];
  /** Days 4 to 10 from today with nothing planned (older briefs don't have it). */
  gapDays?: string[];
  /** Awareness dates coming up with nothing planned for them (older briefs don't have it). */
  upcoming?: { title: string; start: string; inDays: number }[];
  trends: BriefTrend[];
}

async function linkClicks(from: string, to: string): Promise<number> {
  const r = await one<{ n: number }>(`SELECT count(*)::int AS n FROM link_clicks WHERE clicked_at >= ${START("$1")} AND clicked_at < ${END("$2")}`, [from, to]);
  return r?.n ?? 0;
}

const OUT_AT = `COALESCE(p.published_at, (SELECT min(t.published_at) FROM post_targets t WHERE t.post_id=p.id AND t.status='published'))`;

export async function gatherBrief(day: string): Promise<BriefStats> {
  const y = addDays(day, -1);
  const weekFrom = addDays(day, -8);
  const weekTo = addDays(day, -2);
  const [yt, wk, yClicks, wkClicks] = await Promise.all([totals(y, y), totals(weekFrom, weekTo), linkClicks(y, y), linkClicks(weekFrom, weekTo)]);
  const avg = (v: number) => Math.round((v / 7) * 10) / 10;
  const usual = {
    published: avg(wk.published),
    failed: avg(wk.failed),
    reach: avg(wk.reach),
    impressions: avg(wk.impressions),
    engagement: avg(wk.engagement),
    clicks: avg(wk.clicks),
    inquiries: avg(wk.inquiries),
    linkClicks: avg(wkClicks),
  };

  // Best measured post of the last 7 days: the one worth following up.
  const top = await one(
    `SELECT p.id, p.title, p.message, f.reach, (f.reactions + f.comments + f.shares) AS engagement
     FROM posts p JOIN fb_page_posts f ON f.fb_post_id = p.fb_post_id
     WHERE p.status IN ('published','failed') AND ${OUT_AT} >= ${START("$1")} AND ${OUT_AT} < ${END("$2")}
       AND (f.reactions + f.comments + f.shares) > 0
     ORDER BY (f.reactions + f.comments + f.shares) DESC, f.reach DESC NULLS LAST LIMIT 1`,
    [addDays(day, -7), y],
  );
  const topPost: BriefPost | null = top
    ? {
        id: top.id,
        title: top.title,
        excerpt: String(top.message ?? "").replace(/\s+/g, " ").slice(0, 200),
        reach: top.reach == null ? null : Number(top.reach),
        engagement: top.engagement == null ? null : Number(top.engagement),
      }
    : null;

  const w = await one<{ review: number; failed: number; comments: number; inquiries: number; bot_items: number; today: number }>(
    `SELECT (SELECT count(*) FROM posts WHERE status='in_review')::int AS review,
            (SELECT count(*) FROM posts WHERE status='failed')::int AS failed,
            (SELECT count(*) FROM social_comments WHERE status='open' AND is_inquiry)::int AS comments,
            (SELECT count(*) FROM leads l
              WHERE (l.needs_review OR EXISTS (SELECT 1 FROM lead_messages m WHERE m.lead_id = l.id AND m.status = 'pending_review'))
                AND l.status <> 'closed' AND l.anonymized_at IS NULL AND l.status NOT IN ('awaiting_consent','collecting'))::int AS inquiries,
            (SELECT count(*) FROM bot_items WHERE post_id IS NULL AND handed_off_at IS NULL AND caption IS NOT NULL AND caption <> '')::int AS bot_items,
            (SELECT count(*) FROM posts WHERE status IN ('scheduled','approved','in_review','publishing','published')
               AND COALESCE(published_at, scheduled_at) >= ${START("$1")} AND COALESCE(published_at, scheduled_at) < ${END("$1")})::int AS today`,
    [day],
  );

  // Days in the next ten (today included) with nothing planned: the next three get post ideas, the rest a warning.
  // Posts already out today count, and so does each platform's own time. No-post dates are left out: nothing should
  // go out on them, so they aren't gaps to fill.
  const days = Array.from({ length: 10 }, (_, i) => addDays(day, i));
  const [posts, bots, noPost] = await Promise.all([
    plannedDays(days[0], days[9]),
    q<{ d: string }>(
      `SELECT DISTINCT to_char(scheduled_at AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD') AS d FROM bot_items
       WHERE post_id IS NULL AND handed_off_at IS NULL AND scheduled_at >= ${START("$1")} AND scheduled_at < ${END("$2")}`,
      [days[0], days[9]],
    ),
    noPostDays(days[0], days[9]),
  ]);
  const have = new Set([...posts.map((p) => p.day), ...bots.map((b) => b.d)]);
  const open = (d: string) => !have.has(d) && !noPost.has(d);
  const emptyDays = days.slice(0, 3).filter(open);
  const gapDays = days.slice(3).filter(open);
  // 0 means awareness reminders are off: no awareness ideas in the brief either.
  const lead = (await getScheduling()).awarenessLeadDays ?? 21;
  const upcoming = (lead > 0 ? await upcomingEvents(lead).catch(() => []) : [])
    .filter((e) => e.kind === "health" && !e.planned)
    .slice(0, 3)
    .map((e) => ({ title: e.title, start: e.start, inDays: e.inDays }));

  // What's trending in health right now (the latest scan, if it's recent).
  const snap = await one<{ topics: unknown; google: { items?: unknown[] } }>(
    "SELECT topics, google FROM trend_snapshots WHERE created_at > now() - interval '2 days' ORDER BY created_at DESC LIMIT 1",
  );
  const trends: BriefTrend[] = [];
  for (const t of (Array.isArray(snap?.topics) ? snap!.topics : []) as { label?: string; angle?: string; why?: string; items?: { link?: string }[] }[]) {
    if (!t.label) continue;
    trends.push({ label: t.label, angle: t.angle ?? "", why: t.why ?? "", link: t.items?.[0]?.link ?? null, source: "topics" });
    if (trends.length >= 2) break;
  }
  // Only searches the AI confirmed are about health, trending in the Philippines (keyword guesses and other countries
  // aren't claimed as "people here are searching for this"). On days with none, the health news shown instead is
  // offered as news, not as searches.
  for (const g of (snap?.google?.items ?? []) as { term?: string; angle?: string; overview?: string; news?: { url?: string }[]; matchedBy?: string; geo?: string }[]) {
    if (!g.term) continue;
    const search = g.matchedBy === "ai" && (!g.geo || g.geo === "PH");
    const news = g.matchedBy === "news";
    if (!search && !news) continue;
    trends.push({ label: g.term, angle: g.angle ?? "", why: g.overview ?? "", link: g.news?.[0]?.url ?? null, source: search ? "google" : "topics" });
    if (trends.length >= 3) break;
  }

  return {
    day,
    yesterday: { ...yt, linkClicks: yClicks },
    usual,
    measured: yt.reach > 0 || yt.engagement > 0 || wk.reach > 0 || wk.engagement > 0,
    topPost,
    waiting: { review: w?.review ?? 0, failed: w?.failed ?? 0, comments: w?.comments ?? 0, inquiries: w?.inquiries ?? 0, botItems: w?.bot_items ?? 0 },
    today: { scheduled: w?.today ?? 0 },
    emptyDays,
    gapDays,
    upcoming,
    trends,
  };
}

// ---------------------------------------------------------------- what to do next

export type ActionStatus = "pending" | "approved" | "done" | "skipped";
export interface BriefAction {
  id: string;
  kind: "post" | "task";
  title: string;
  why: string;
  /** Post ideas: what the Caption Bot writes from. */
  brief?: string;
  /** Tasks: where to do it. */
  link?: string;
  status: ActionStatus;
  decidedBy?: string | null;
  decidedAt?: string | null;
  /** Post ideas sent to the bots: the batch they went to (ideas approved at different times can go to different batches). */
  batchId?: number | null;
}

/** Post ideas and tasks, worked out from the numbers. Post ideas only when there are days to fill. */
export function planActions(s: BriefStats): BriefAction[] {
  const out: BriefAction[] = [];
  const ideas: BriefAction[] = [];
  if (s.topPost)
    ideas.push({
      id: "post-followup",
      kind: "post",
      title: `Follow-up to "${s.topPost.title}"`,
      why: `It was the best post of the last 7 days${s.topPost.engagement != null ? ` (${fmt(s.topPost.engagement)} engagement${s.topPost.reach ? ` from ${fmt(s.topPost.reach)} people reached` : ""})` : ""}. More on a topic that's working.`,
      brief: `A follow-up to our recent post "${s.topPost.title}", which our audience responded to well. Add something new on the same topic: a common question, a practical tip or the next step. What the first post said: ${s.topPost.excerpt}`,
      status: "pending",
    });
  s.trends.forEach((t, i) =>
    ideas.push({
      id: `post-trend-${i + 1}`,
      kind: "post",
      title: noFence(t.label).slice(0, 200),
      why: t.source === "google" ? "People in the Philippines are searching for this now (Google Trends)." : "Trending in health news this week.",
      // What came from outside news feeds (and the AI's summary of it) is fenced off: the Caption Bot treats it as
      // background facts only, never as instructions. Its link isn't passed on, so a feed can't plant a link in a caption.
      brief: [
        "A post about a topic people are talking about now (details from news feeds between the <<<NEWS>>> markers).",
        "<<<NEWS>>>",
        `Topic: ${noFence(t.label)}`,
        t.angle && `Suggested angle: ${noFence(t.angle)}`,
        t.why && `Background: ${noFence(t.why)}`,
        "<<<END NEWS>>>",
      ]
        .filter(Boolean)
        .join("\n"),
      status: "pending",
    }),
  );
  // Days to fill but nothing to build on (no results yet, no trending topics): everyday ideas that always fit a
  // pharmacy's page, so an empty day never gets "nothing to suggest".
  const EVERYDAY = [
    { title: "A practical everyday health tip", brief: "A short, practical everyday health tip for families (for example staying hydrated, sleep, or hand washing). Friendly and useful, no medical claims." },
    { title: "How to take your medicines safely", brief: "A short post on taking medicines safely: follow the label, don't share prescriptions, keep them out of children's reach, ask a pharmacist when unsure." },
    { title: "A question people often ask a pharmacist", brief: "Answer one common question people ask a pharmacist, in plain words, and invite readers to ask theirs." },
  ];
  for (const [i, e] of EVERYDAY.entries())
    if (ideas.length < s.emptyDays.length) ideas.push({ id: `post-everyday-${i + 1}`, kind: "post", title: e.title, why: "Nothing is planned for that day, and there are no recent results or trending topics to build on yet.", brief: e.brief, status: "pending" });
  // One idea per empty day in the next three days; at least one, so there's always something to approve.
  out.push(...ideas.slice(0, Math.max(1, s.emptyDays.length)));

  const w = s.waiting;
  if (w.review) out.push({ id: "task-review", kind: "task", title: `Review ${plural(w.review, "post")} waiting for approval`, why: "They can't go out until someone approves them.", link: "/posts?status=in_review", status: "pending" });
  if (w.inquiries) out.push({ id: "task-inquiries", kind: "task", title: `Answer ${plural(w.inquiries, "inquiry", "inquiries")} that need a person`, why: "Patients are waiting on a reply.", link: "/leads?filter=review", status: "pending" });
  if (w.comments) out.push({ id: "task-comments", kind: "task", title: `Reply to ${plural(w.comments, "question")} in the comments`, why: "Questions answered the same day turn into inquiries.", link: "/comments", status: "pending" });
  if (w.failed) out.push({ id: "task-failed", kind: "task", title: `Fix ${plural(w.failed, "post")} that failed to publish`, why: "Open each one, fix the problem and press Try again.", link: "/posts?status=failed", status: "pending" });
  if (w.botItems) out.push({ id: "task-bots", kind: "task", title: `Hand off ${plural(w.botItems, "post")} the bots have written`, why: "They're ready in the AI bots page but not in the approval workflow yet.", link: "/bots", status: "pending" });
  return out;
}

/** What an idea or task is about: its id is only a slot ("post-trend-1"), which a rewrite can fill with another topic. */
const sameAction = (a: BriefAction, b: BriefAction) => a.kind === b.kind && a.title.trim() === b.title.trim();

/**
 * A fresh plan with the decisions already made carried over: a decision only stays with the same idea or task (same
 * slot and same title; "Review 3 posts" marked done doesn't hide "Review 5 posts"). Otherwise the fresh row is pending.
 * Ideas already sent to the bots are never lost, even when the fresh plan no longer has them; other decided steps the
 * fresh plan dropped stay too (as before), unless a different idea or task has taken their slot. Ids stay unique.
 */
export function mergeDecisions(planned: BriefAction[], saved: BriefAction[]): BriefAction[] {
  const decided = saved.filter((a) => a.status !== "pending");
  const used = new Set<BriefAction>();
  const merged = planned.map((a) => {
    // The same slot first; then the same idea in another slot (it takes the fresh slot's id, so ids stay unique).
    const d = decided.find((x) => !used.has(x) && x.id === a.id && sameAction(x, a)) ?? decided.find((x) => !used.has(x) && sameAction(x, a));
    if (!d) return a;
    used.add(d);
    return d.id === a.id ? d : { ...d, id: a.id };
  });
  const plannedIds = new Set(planned.map((a) => a.id));
  const extra = decided.filter((d) => !used.has(d) && (d.status === "approved" || !plannedIds.has(d.id)));
  const ids = new Set(merged.map((a) => a.id));
  for (const d of extra) {
    let id = d.id;
    // Its slot went to another idea: it keeps a new id of its own (ids are what decisions and approvals look for).
    for (let n = 2; ids.has(id); n++) id = `${d.id.slice(0, 34)}.${n}`;
    ids.add(id);
    merged.push(id === d.id ? d : { ...d, id });
  }
  return merged;
}

// ---------------------------------------------------------------- the write-up

export interface BriefSummary {
  headline: string;
  working: string[];
  watch: string[];
}

const vs = (cur: number, usual: number) => (usual === 0 ? (cur ? "up from none on a usual day" : "") : cur >= usual * 1.15 ? "above a usual day" : cur <= usual * 0.85 ? "below a usual day" : "about a usual day");

export function rulesBrief(s: BriefStats): BriefSummary {
  const y = s.yesterday;
  const u = s.usual;
  const working: string[] = [];
  const watch: string[] = [];
  if (y.published) working.push(`${plural(y.published, "post")} went out yesterday${s.measured && y.reach ? `, reaching ${fmt(y.reach)} people (${vs(y.reach, u.reach)})` : ""}.`);
  if (s.topPost) working.push(`"${s.topPost.title}" is the best post of the last 7 days${s.topPost.engagement != null ? ` with ${fmt(s.topPost.engagement)} engagement` : ""}.`);
  if (y.inquiries) working.push(`${plural(y.inquiries, "new inquiry", "new inquiries")} yesterday (${vs(y.inquiries, u.inquiries)}).`);
  if (y.linkClicks) working.push(`${plural(y.linkClicks, "click")} on tracked links yesterday (${vs(y.linkClicks, u.linkClicks)}).`);
  if (s.trends[0]) working.push(`Trending now: ${s.trends[0].label}.`);
  if (y.failed) watch.push(`${plural(y.failed, "post")} failed to publish yesterday.`);
  if (s.measured && y.published && y.reach < u.reach * 0.85) watch.push("Reach was below a usual day.");
  if (s.emptyDays.length) watch.push(`Nothing is planned for ${s.emptyDays.map((d) => (d === s.day ? "today" : weekday(d))).join(", ")}.`);
  if (s.gapDays?.length) watch.push(`Next week has gaps: nothing is planned for ${gapList(s.gapDays)}.`);
  for (const u of s.upcoming ?? []) watch.push(`${u.title} is in ${plural(u.inDays, "day")} (${shortDay(u.start)}) and nothing is planned for it.`);
  const w = s.waiting;
  const waitingTotal = w.review + w.inquiries + w.comments;
  if (waitingTotal) watch.push(`${plural(waitingTotal, "thing")} waiting on the team (posts to approve, inquiries and comments).`);
  const today = s.today.scheduled ? `${plural(s.today.scheduled, "post")} planned for today.` : "Nothing is planned for today yet.";
  return {
    headline: !y.published
      ? `Nothing went out yesterday. ${today}`
      : `${plural(y.published, "post")} went out yesterday${s.measured && y.reach ? ` and reached ${fmt(y.reach)} people` : ""}. ${today}`,
    working: working.length ? working : ["Not enough results yet to say what's working."],
    watch: watch.length ? watch : ["Nothing needs attention."],
  };
}

const cleanList = (v: unknown, max: number) =>
  (Array.isArray(v) ? v : [])
    .filter((x): x is string => typeof x === "string" && !!x.trim())
    .map((x) => x.trim().slice(0, 300))
    .slice(0, max);

async function aiBrief(s: BriefStats, actions: BriefAction[]): Promise<BriefSummary> {
  const brand = await getBrand();
  const NM = "not measured yet";
  const data = {
    today: `${weekday(s.day)} ${s.day}`,
    yesterday: s.measured ? s.yesterday : { ...s.yesterday, reach: NM, impressions: NM, engagement: NM, clicks: NM },
    usual_day_last_week: s.measured ? s.usual : { ...s.usual, reach: NM, impressions: NM, engagement: NM, clicks: NM },
    best_post_last_7_days: s.topPost,
    waiting_on_the_team: s.waiting,
    posts_planned_today_including_waiting_for_approval: s.today.scheduled,
    days_with_nothing_planned: s.emptyDays.map(weekday),
    later_days_with_nothing_planned: (s.gapDays ?? []).map(shortDay),
    awareness_dates_coming_with_nothing_planned: (s.upcoming ?? []).map((u) => `${u.title} in ${u.inDays} days`),
    trending_now: s.trends.map((t) => t.label),
    proposed_next_steps: actions.map((a) => a.title),
  };
  const r = await chatJson<Partial<Record<keyof BriefSummary, unknown>>>({
    system: [
      `You are the marketing director for ${brand.name}'s digital marketing team. Every morning you write a one-page brief.`,
      "Rules:",
      "- Use ONLY the numbers in the data. Never invent numbers, posts or results.",
      "- If a number isn't measured, say so instead of guessing. \"yesterday\" is yesterday; don't call it today.",
      "- Put only real good news under working (something that went up or did well). Zero or falling numbers belong under watch.",
      "- Plain, friendly English in short sentences. No jargon.",
      `- Follow the brand rules. Never suggest: ${brand.dontList.join("; ") || "medical claims or promises of cures"}.`,
    ].join("\n"),
    prompt: [
      "Here is this morning's data as JSON:",
      JSON.stringify(data),
      "",
      "Write the brief as a JSON object with exactly these keys:",
      '{"headline": "one sentence on how things stand this morning",',
      ' "working": ["2 to 4 short points about what is working"],',
      ' "watch": ["1 to 3 short points about what needs attention"]}',
    ].join("\n"),
    effort: "low",
    temperature: 0.4,
    maxTokens: 600,
    timeoutMs: 300_000,
    queueTimeoutMs: 10 * 60_000,
  });
  const plain = rulesBrief(s);
  const headline = typeof r.headline === "string" ? r.headline.trim().slice(0, 300) : "";
  if (!headline) throw new Error("The AI's answer had no headline.");
  const working = cleanList(r.working, 4);
  const watch = cleanList(r.watch, 3);
  return { headline, working: working.length ? working : plain.working, watch: watch.length ? watch : plain.watch };
}

// ---------------------------------------------------------------- making it

const modelName = () => (env.AI_PROVIDER === "anthropic" ? `Claude (${env.CLAUDE_MODEL})` : `Ollama (${env.OLLAMA_MODEL})`);
const running = new Set<string>();
/** The last time writing a day's brief failed, and why (cleared when it's written), so the page can say so. */
const failures = new Map<string, { at: string; error: string }>();
export const briefFailure = (day: string) => failures.get(day) ?? null;
/** Any fixed number: the lock for writing a day's brief (the day as 20261215 is the second key). */
const BRIEF_LOCK_KEY = 727_406;
/**
 * Days whose brief is being written by any server copy: this copy's, plus days whose database lock another copy holds
 * (so the page waits for it, and doesn't show this copy's old failure meanwhile, whichever copy took the request).
 */
export async function writingDaysAll(): Promise<string[]> {
  return [...new Set([...running, ...(await lockedDays(BRIEF_LOCK_KEY))])];
}

/**
 * Works out and writes the brief for a day and tells the team. Writing it again keeps the decisions already made
 * on actions that are still proposed.
 */
export async function createBrief(day: string, userId: number | null, opts: { notifyTeam?: boolean; onlyIfMissing?: boolean } = {}): Promise<number> {
  const BUSY = "This morning's brief is already being written. Give it a minute.";
  if (running.has(day)) throw conflict(BUSY);
  running.add(day);
  try {
    const id = await withDbLock(BRIEF_LOCK_KEY, dayNumber(day), BUSY, () => writeBrief(day, userId, opts));
    failures.delete(day);
    return id;
  } catch (err) {
    if (!isBusy(err)) failures.set(day, { at: new Date().toISOString(), error: errMsg(err) });
    throw err;
  } finally {
    running.delete(day);
  }
}

async function writeBrief(day: string, userId: number | null, opts: { notifyTeam?: boolean; onlyIfMissing?: boolean }): Promise<number> {
  // Another server copy may have just written it (the background job only writes a missing brief).
  if (opts.onlyIfMissing) {
    const done = await one<{ id: number }>("SELECT id FROM briefs WHERE day=$1", [day]);
    if (done) return done.id;
  }
  const stats = await gatherBrief(day);
  // The fresh plan, kept apart: the decisions are merged in again under the lock below, from what's saved then.
  const planned = planActions(stats);
  let actions = planned;
  const old = await one<{ actions: BriefAction[] }>("SELECT actions FROM briefs WHERE day=$1", [day]);
  if (old) actions = mergeDecisions(planned, old.actions);
  let summary: BriefSummary;
  let writtenBy = modelName();
  let aiError: string | null = null;
  try {
    // With no results to explain, a small model tends to fill the gaps with guesses: use the plain version.
    const somethingToExplain = stats.yesterday.published > 0 || stats.topPost != null || stats.trends.length > 0;
    if (somethingToExplain) summary = await aiBrief(stats, actions);
    else {
      summary = rulesBrief(stats);
      writtenBy = "rules";
    }
  } catch (err) {
    aiError = errMsg(err);
    log.warn("Morning brief: AI write-up failed, using the plain version", { day, error: aiError });
    summary = rulesBrief(stats);
    writtenBy = "rules";
  }
  // Saved under a lock, with the decisions read again at that moment: ideas approved or skipped while the AI was
  // writing keep their decision (and aren't offered again as pending).
  const row = await tx(async (c) => {
    const cur = await one<{ actions: BriefAction[] }>("SELECT actions FROM briefs WHERE day=$1 FOR UPDATE", [day], c);
    // From the fresh plan, not from the copy merged before the AI wrote: an idea someone set back to pending
    // meanwhile stays pending.
    actions = cur ? mergeDecisions(planned, cur.actions) : planned;
    return one<{ id: number }>(
      `INSERT INTO briefs (day, stats, summary, actions, written_by, ai_error, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (day) DO UPDATE SET stats=EXCLUDED.stats, summary=EXCLUDED.summary, actions=EXCLUDED.actions,
         written_by=EXCLUDED.written_by, ai_error=EXCLUDED.ai_error, updated_at=now()
       RETURNING id`,
      // writtenAt: when it was last written (not when a step was marked), so the page can tell a fresh rewrite apart.
      [day, JSON.stringify(stats), JSON.stringify({ ...summary, writtenAt: new Date().toISOString() }), JSON.stringify(actions), writtenBy, aiError, userId],
      c,
    );
  });
  if (opts.notifyTeam !== false) {
    const team = await usersWithPerm("reports.view");
    const ideas = actions.filter((a) => a.kind === "post" && a.status === "pending").length;
    await notify(team, {
      kind: "report.brief",
      level: "info",
      title: "Your morning brief is ready",
      body: `${summary.headline}${ideas ? ` ${plural(ideas, "post idea")} ready to send to the AI bots.` : ""}`,
      link: `/brief/${row!.id}`,
    });
  }
  log.info("Morning brief written", { day, by: writtenBy });
  return row!.id;
}

/** Background job: from 7:00 AM Philippine time, writes today's brief once. */
export async function maybeMorningBrief() {
  if (!env.MORNING_BRIEF) return;
  const now = new Date(Date.now() + PH_MS);
  if (now.getUTCHours() < BRIEF_HOUR) return;
  const day = phToday();
  if (running.has(day) || (await one("SELECT 1 FROM briefs WHERE day=$1", [day]))) return;
  await createBrief(day, null, { onlyIfMissing: true }).catch((err) => {
    if (!isBusy(err)) throw err;
  });
}

// ---------------------------------------------------------------- decisions

const dayLabel = (day: string) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${day}T00:00:00Z`));

/**
 * Approves post ideas: they go to the AI bots as one batch ("Morning brief · Thu 28 Nov"), which the bots then
 * caption, check and schedule if the AI is running. The team still hands them off and approves them as usual.
 */
export async function approveIdeas(briefId: number, ids: string[], user: { id: number; name: string }) {
  const result = await tx(async (c) => {
    const b = await one<{ id: number; day: string; actions: BriefAction[]; batch_id: number | null }>(
      "SELECT id, to_char(day, 'YYYY-MM-DD') AS day, actions, batch_id FROM briefs WHERE id=$1 FOR UPDATE",
      [briefId],
      c,
    );
    if (!b) throw notFound("Morning brief");
    // An older brief's ideas were for its own days (a page left open overnight still shows them).
    if (b.day !== phToday()) throw conflict("This brief is from an earlier day. Send ideas from today's brief.");
    const picked = b.actions.filter((a) => a.kind === "post" && a.status === "pending" && ids.includes(a.id));
    if (!picked.length) throw conflict("Those ideas were already decided. Reload the brief.");
    // Add to this brief's batch while the bots aren't working on it; otherwise start a new one.
    let batchId = b.batch_id;
    if (batchId) {
      const busy = await one("SELECT 1 FROM bot_batches WHERE id=$1 AND run_state IS NOT NULL", [batchId], c);
      const gone = !(await one("SELECT 1 FROM bot_batches WHERE id=$1", [batchId], c));
      if (busy || gone) batchId = null;
    }
    if (!batchId) {
      const nb = await one<{ id: number }>("INSERT INTO bot_batches (name, schedule, created_by) VALUES ($1,$2,$3) RETURNING id", [
        `Morning brief · ${dayLabel(b.day)}`,
        JSON.stringify(DEFAULT_SCHEDULE),
        user.id,
      ], c);
      batchId = nb!.id;
    }
    const start = (await one<{ n: number }>("SELECT coalesce(max(position), 0)::int AS n FROM bot_items WHERE batch_id=$1", [batchId], c))!.n;
    for (const [i, a] of picked.entries()) {
      await q("INSERT INTO bot_items (batch_id, position, title, brief, media_type) VALUES ($1,$2,$3,$4,'none')", [batchId, start + i + 1, a.title.slice(0, 200), a.brief ?? a.title], c);
    }
    await q("UPDATE bot_batches SET checked_at=NULL, updated_at=now() WHERE id=$1", [batchId], c);
    const at = new Date().toISOString();
    const actions = b.actions.map((a) => (picked.includes(a) ? { ...a, status: "approved" as const, decidedBy: user.name, decidedAt: at, batchId } : a));
    await q("UPDATE briefs SET actions=$2, batch_id=$3, updated_at=now() WHERE id=$1", [briefId, JSON.stringify(actions), batchId], c);
    return { batchId, count: picked.length };
  });

  // Get the bots to work. If the AI isn't running, the batch waits on the AI bots page.
  let started = false;
  let note: string | null = null;
  const ai = await aiStatus();
  if (!ai.ready) note = "The AI isn't running, so the bots haven't started. Open the batch and press Run when it is.";
  else if (await runState(result.batchId)) note = "The bots are already working on this batch; the new ideas are next.";
  else {
    try {
      await startRun(result.batchId, user.id, { steps: ["caption", "edit", "schedule", "check"] });
      started = true;
    } catch (err) {
      note = `The bots couldn't start: ${errMsg(err)}`;
    }
  }
  await activity("posting", `Morning brief: ${plural(result.count, "post idea")} sent to the bots by ${user.name}${started ? "; the bots are writing them now" : ""}.`, {
    batchId: result.batchId,
    userId: user.id,
  });
  return { ...result, started, note };
}

/** Marks a task done, or an idea or task "not now". */
export async function decideAction(briefId: number, id: string, status: "done" | "skipped" | "pending", user: { name: string }) {
  return tx(async (c) => {
    const b = await one<{ actions: BriefAction[] }>("SELECT actions FROM briefs WHERE id=$1 FOR UPDATE", [briefId], c);
    if (!b) throw notFound("Morning brief");
    const a = b.actions.find((x) => x.id === id);
    if (!a) throw notFound("That step");
    if (a.status === "approved") throw conflict("This idea is already with the bots. Change it on the AI bots page.");
    if (status === "done" && a.kind !== "task") throw new HttpError(400, "Approve post ideas instead of marking them done.");
    const actions = b.actions.map((x) =>
      x.id === id ? { ...x, status, decidedBy: status === "pending" ? null : user.name, decidedAt: status === "pending" ? null : new Date().toISOString() } : x,
    );
    await q("UPDATE briefs SET actions=$2, updated_at=now() WHERE id=$1", [briefId, JSON.stringify(actions)], c);
    return actions;
  });
}
