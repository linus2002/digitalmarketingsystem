import { Router, type Request } from "express";
import { z } from "zod";
import { one, q, tx, type Db, type Row } from "../lib/db.js";
import { badRequest, conflict, forbidden, HttpError, intParam, notFound, parse, patchOf } from "../lib/http.js";
import { audit } from "../lib/audit.js";
import { notify, usersWithPerm } from "../services/notifications.js";
import { fmtPh } from "../services/bots.js";
import { requirePerm, userCan } from "../middleware/auth.js";
import { composeMessage } from "../services/publisher.js";
import { postBotStatus } from "../services/teamReview.js";
import { toFacebookText } from "../lib/fbText.js";
import { isPrivateHost } from "../lib/safeFetch.js";
import { env } from "../config/env.js";
import { platformProblem } from "../lib/platformRules.js";
import { getBrand } from "../lib/settings.js";
import { complianceOf, signatureOf, signoffQueue } from "../services/signoff.js";
import { linksForPost } from "../services/links.js";
import { mayApprove, maySignOff, notOwnWorkSql } from "../services/fourEyes.js";
import { blackoutOn, checkSchedule, dayLabel, getScheduling, nextQueueSlot, phAt, phDayOf, phTimeOf, postText, refreshNextAttempt, shiftTargetTimes } from "../services/schedule.js";
import { connectedPlatforms, defaultPlatformsFor, getDefaultPlatforms, PLATFORM_IDS, PLATFORM_LABEL, type PlatformId } from "../services/platforms/index.js";

export const postsRouter = Router();

// draft → in_review → approved → scheduled → publishing → published
//            ↘ changes_requested → (edit) → in_review          ↘ failed → (retry) → scheduled
// Editing an approved or scheduled post sends it back to draft: what gets published is always what was approved.

// Media must be something Facebook can download: https, a public host, and (for video) a direct file.
const PAGE_HOSTS = /(^|\.)(facebook\.com|fb\.watch|fb\.com|instagram\.com|youtube\.com|youtu\.be|vimeo\.com|tiktok\.com|drive\.google\.com|docs\.google\.com|dropbox\.com)$/i;
const VIDEO_EXT = /\.(mp4|mov|m4v|webm)$/i;

/** Same rules as client/src/pages/PostEditor.tsx mediaProblem(). */
function mediaUrl(kind: "image" | "video") {
  return z
    .string()
    .trim()
    .max(1000)
    .url()
    .superRefine((v, ctx) => {
      let u: URL;
      try {
        u = new URL(v);
      } catch {
        return;
      }
      const fail = (message: string) => ctx.addIssue({ code: "custom", message });
      if (u.protocol !== "https:") return fail(`The ${kind} link must start with https://`);
      if (u.username || u.password) return fail(`The ${kind} link can't contain a username or password.`);
      if (isPrivateHost(u.hostname)) return fail(`The ${kind} link must be on a public website Facebook can reach (not localhost or a private network).`);
      if (PAGE_HOSTS.test(u.hostname)) return fail(`That's a link to a web page, not the ${kind} file itself. Use a direct link to the file.`);
      if (kind === "video" && !VIDEO_EXT.test(u.pathname)) return fail("The video link must point directly to a .mp4, .mov, .m4v or .webm file.");
    });
}

const postBody = z.object({
  title: z.string().min(1, "Add a title.").max(200, "The title is too long (up to 200 characters)."),
  message: z.string().min(1, "Add the post text.").max(5000, "The post text is too long (up to 5,000 characters)."),
  hashtags: z.array(z.string().max(60)).max(30).default([]),
  image_url: mediaUrl("image").nullable().optional(),
  video_url: mediaUrl("video").nullable().optional(),
  /** An uploaded image or video (POST /api/media). */
  media_id: z.number().int().positive().nullable().optional(),
  image_prompt: z.string().max(2000).nullable().optional(),
  // The link people are sent to (through a tracked link): a public web address only, never javascript:, data: or
  // an address inside the office network.
  link_url: z
    .string()
    .url("The link isn't a full web address. It should start with https://")
    .max(1000, "The link is too long (up to 1,000 characters).")
    .superRefine((v, ctx) => {
      let u: URL;
      try {
        u = new URL(v);
      } catch {
        return;
      }
      if (u.protocol !== "https:" && u.protocol !== "http:") ctx.addIssue({ code: "custom", message: "The link must be a web address starting with https://" });
      else if (u.username || u.password) ctx.addIssue({ code: "custom", message: "The link can't contain a username or password." });
      else if (isPrivateHost(u.hostname)) ctx.addIssue({ code: "custom", message: "The link must be a public website (not localhost or a private network)." });
    })
    .nullable()
    .optional(),
  campaign_id: z.number().int().nullable().optional(),
  scheduled_at: z.string().datetime({ offset: true }).nullable().optional(),
  ai_generated: z.boolean().optional(),
  source_topic: z.string().max(300).nullable().optional(),
  /** More uploaded images after media_id (carousel on Instagram, several photos on Facebook). */
  extra_media_ids: z.array(z.number().int().positive()).max(9, "A carousel has up to 10 images.").optional(),
  /** Instagram: a normal post/Reel, or a Story. */
  ig_format: z.enum(["feed", "story"]).optional(),
  /** A different caption (with its hashtags) for some platforms; the others get message + hashtags. */
  captions: z.partialRecord(z.enum(PLATFORM_IDS), z.string().max(5000, "A platform's own caption is too long (up to 5,000 characters).")).optional(),
  /** Post it again every evergreen_days (a fresh copy is made as a draft). */
  evergreen: z.boolean().optional(),
  evergreen_days: z.number().int().min(14).max(365).optional(),
  /** Where it goes. Defaults to Facebook. */
  platforms: z.array(z.enum(PLATFORM_IDS)).min(1, "Pick at least one platform.").max(PLATFORM_IDS.length).optional(),
  /** New posts: the reserved calendar slot this post fills. */
  slot_id: z.number().int().positive().nullable().optional(),
});

const BOTH_MEDIA = "Use one image or one video per post (an upload or a link, not both). Remove the others.";
/** Fields that change what gets published. Same list as the editor's "needs approval again" warning. */
const CONTENT_FIELDS = ["title", "message", "hashtags", "image_url", "video_url", "media_id", "link_url", "extra_media_ids", "ig_format", "captions"] as const;

/** Carousel images must be uploaded images, after an uploaded image. */
async function checkGallery(mainMediaId: number | null | undefined, extra: number[] | undefined) {
  if (!extra?.length) return;
  const main = mainMediaId ? await one<{ kind: string }>("SELECT kind FROM media WHERE id=$1", [mainMediaId]) : null;
  if (main?.kind !== "image") throw badRequest("More images can only be added after an uploaded image (not a video or a link).");
  const rows = await q<{ id: number; kind: string }>("SELECT id, kind FROM media WHERE id = ANY($1)", [extra]);
  if (rows.length !== new Set(extra).size || rows.some((r) => r.kind !== "image")) throw badRequest("Every extra file must be an uploaded image.");
}

/** Saves the carousel and Instagram format (kept apart from the main UPDATE, which is already long). */
async function saveExtras(
  id: number,
  b: { extra_media_ids?: number[]; ig_format?: "feed" | "story"; captions?: Record<string, string>; evergreen?: boolean; evergreen_days?: number },
  db?: Db,
) {
  if (b.extra_media_ids !== undefined) await q("UPDATE posts SET extra_media_ids=$2 WHERE id=$1", [id, [...new Set(b.extra_media_ids)]], db);
  if (b.ig_format !== undefined) await q("UPDATE posts SET ig_format=$2 WHERE id=$1", [id, b.ig_format], db);
  if (b.captions !== undefined) {
    // Empty ones mean "use the main caption".
    const kept = Object.fromEntries(Object.entries(b.captions).filter(([, v]) => v.trim()));
    await q("UPDATE posts SET captions=$2 WHERE id=$1", [id, JSON.stringify(kept)], db);
  }
  if (b.evergreen !== undefined) await q("UPDATE posts SET evergreen=$2 WHERE id=$1", [id, b.evergreen], db);
  if (b.evergreen_days !== undefined) await q("UPDATE posts SET evergreen_days=$2 WHERE id=$1", [id, b.evergreen_days], db);
}

/** Each platform the post goes to, with its own status and link. */
const TARGETS_SQL = `(SELECT COALESCE(json_agg(json_build_object('platform', t.platform, 'status', t.status, 'url', t.external_url, 'error', t.last_error,
                       'published_at', t.published_at, 'uncertain', t.uncertain, 'scheduled_at', t.scheduled_at) ORDER BY t.id), '[]'::json) FROM post_targets t WHERE t.post_id = p.id) AS targets`;

/** Sets the platforms a post goes to. Ones it's already published on always stay. */
async function setPlatforms(postId: number, platforms: PlatformId[], db?: Db) {
  // One that may already be live (no answer, or interrupted) stays until someone checks it.
  const unsure = await q<{ platform: PlatformId }>("SELECT platform FROM post_targets WHERE post_id=$1 AND uncertain AND NOT (platform = ANY($2::text[]))", [postId, platforms], db);
  if (unsure.length)
    throw conflict(`It may already be live on ${unsure.map((t) => PLATFORM_LABEL[t.platform]).join(", ")}. Check that platform and mark what you found before taking it off.`);
  await q("DELETE FROM post_targets WHERE post_id=$1 AND status <> 'published' AND NOT (platform = ANY($2::text[]))", [postId, platforms], db);
  await q("INSERT INTO post_targets (post_id, platform) SELECT $1, unnest($2::text[]) ON CONFLICT (post_id, platform) DO NOTHING", [postId, platforms], db);
}

/**
 * Before scheduling: failed platforms get another go, except ones whose post may already be live (no answer, or
 * interrupted mid-send). Those wait until a person checks the platform and says what they found
 * (POST /:id/targets/:platform), so Try again never posts twice.
 */
async function resetFailedTargets(postId: number, db?: Db) {
  await q("UPDATE post_targets SET status='pending', last_error=NULL, updated_at=now() WHERE post_id=$1 AND status='failed' AND NOT uncertain", [postId], db);
}

/** Problems that would stop the post going out on one of its platforms (rules, and connections when live). */
async function platformProblems(post: Row, rulesOnly = false): Promise<string[]> {
  const targets = await q<{ platform: PlatformId }>("SELECT platform FROM post_targets WHERE post_id=$1 AND status <> 'published'", [post.id]);
  const list = targets.length ? targets.map((t) => t.platform) : (["facebook"] as PlatformId[]);
  const media = post.media_id
    ? { kind: post.media_kind as "image" | "video", mime: post.media_mime as string }
    : post.video_url
      ? { kind: "video" as const }
      : post.image_url
        ? { kind: "image" as const }
        : null;
  const text = toFacebookText(composeMessage(post as { message: string; hashtags: string[] }));
  const connected = env.PUBLISH_DRY_RUN || rulesOnly ? null : await connectedPlatforms();
  const out: string[] = [];
  for (const p of list) {
    const own = (post.captions as Record<string, string> | null)?.[p]?.trim();
    const problem = platformProblem(p, { text: own ? toFacebookText(own) : text, link: post.link_url ?? null, media });
    if (problem) out.push(problem);
    else if (connected && !connected[p]) out.push(`${PLATFORM_LABEL[p]} isn't connected (Settings → Social accounts).`);
  }
  return out;
}
/** The compliance check and sign-off state (shared with the pharmaceutical team's queue). */
const compliance = complianceOf;
/**
 * Refuses to let the post go out (approve, schedule, queue, publish now, retry) while the compliance check blocks it.
 * Only the platforms still to be sent count: a problem only on a platform it's already published on doesn't hold back
 * the rest (it can't be fixed there any more).
 */
async function requireCompliant(post: Row) {
  const c = await compliance(post, { unsentOnly: true });
  if (c.cleared) return;
  // Not a wording problem: nothing to fix or sign off yet, just wait for the subtitles.
  if (c.pending && !c.open) throw conflict(c.pendingText!);
  // Only what no sign-off covers: a problem that came up after the sign-off (a platform added, a new brand rule) is new.
  const list = c.issues.filter((i) => i.level === "block" && !i.signedOff).map((i) => i.text);
  const why = !c.signoff ? "" : c.signoff.valid ? " for these too (they came up after their sign-off)" : " again (the text changed after their sign-off)";
  throw badRequest(`The compliance check blocks this post: ${list.join(" ")} Fix the wording, or ask the pharmaceutical team to sign it off${why}.`);
}

async function requirePlatformsReady(post: Row) {
  const problems = await platformProblems(post);
  if (problems.length) throw badRequest(`This post can't go out yet: ${problems.join(" ")} Fix it, or take that platform off the post.`);
}

/**
 * A no-post date on the day a post would go out. Without `override` the request is refused (409, details.code
 * "blackout", so the screen can ask); with it, only someone who can approve posts may go ahead.
 * Returns the post's blackout_ok: whether it may go out on a no-post date.
 */
async function blackoutGate(req: Request, at: Date, override?: boolean): Promise<boolean> {
  const b = await blackoutOn(phDayOf(at));
  if (!b) return false;
  if (!override)
    throw new HttpError(409, `${dayLabel(phDayOf(at))} is a no-post date (${b.title}). Pick another day, or schedule it anyway if it really must go out then.`, {
      code: "blackout",
      event: b,
    });
  if (!userCan(req, "posts.approve")) throw forbidden(`${dayLabel(phDayOf(at))} is a no-post date (${b.title}). Only someone who can approve posts can schedule one then.`);
  return true;
}

/** Refuses times at or after the post's end date: it would only be cancelled (or taken down) on that date. */
function requireBeforeEnd(post: Row, times: (Date | string | null | undefined)[]) {
  if (!post.expires_at) return;
  const end = new Date(post.expires_at).getTime();
  const late = times.filter(Boolean).map((t) => new Date(t!)).find((t) => t.getTime() >= end);
  if (late) throw conflict(`This post ends ${fmtPh(new Date(post.expires_at))}, so it can't go out at ${fmtPh(late)}. Pick an earlier time, or change its end date.`);
}

/** The times a post's platforms will go out at, besides the post's own: each platform's own time. */
const ownTargetTimes = async (postId: number, db?: Db) =>
  (await q<{ scheduled_at: string }>("SELECT scheduled_at FROM post_targets WHERE post_id=$1 AND scheduled_at IS NOT NULL AND status <> 'published'", [postId], db)).map(
    (t) => new Date(t.scheduled_at),
  );

/**
 * Schedules an approved (or already scheduled) post for `at`. Each platform's own time moves with it; one that would
 * already have passed falls back to the post's time. db: inside the caller's transaction.
 */
async function doSchedule(req: Request, post: Row, at: Date, blackoutOk: boolean, note: string | null, db?: Db) {
  const run = async (c: Db) => {
    await resetFailedTargets(post.id, c);
    await guarded(
      "UPDATE posts SET status='scheduled', scheduled_at=$3, next_attempt_at=$3, attempts=0, last_error=NULL, blackout_ok=$4, blackout_ok_day=(CASE WHEN $4 THEN ($3::timestamptz AT TIME ZONE 'Asia/Manila')::date END), deadline_reminded_at=NULL, deadline_missed_at=NULL, updated_at=now()",
      post.id,
      ["approved", "scheduled"],
      [at, blackoutOk],
      "scheduled",
      c,
    );
    if (post.scheduled_at) await shiftTargetTimes(post.id, at.getTime() - new Date(post.scheduled_at).getTime(), c);
    await q("UPDATE post_targets SET scheduled_at=NULL WHERE post_id=$1 AND scheduled_at < now()", [post.id], c);
    // Every time it will go out at (the post's and each platform's own): before its end date, and a platform's own
    // time on another, no-post day needs the same allowance as the post's own day.
    const own = await ownTargetTimes(post.id, c);
    requireBeforeEnd(post, [at, ...own]);
    // An allowance covers the post's own day only, never another no-post day a platform's own time falls on.
    for (const t of own) {
      if (phDayOf(t) === phDayOf(at)) continue;
      const b = await blackoutOn(phDayOf(t));
      if (b) throw conflict(`${dayLabel(phDayOf(t))} is a no-post date (${b.title}), and one platform's own time is that day. Change that platform's time first.`);
    }
    await refreshNextAttempt(post.id, c);
    await review(post.id, req, "scheduled", note ?? at.toISOString(), c);
  };
  if (db) await run(db);
  else await tx(run);
}

async function checkMediaExists(id: number | null | undefined) {
  if (!id) return;
  if (!(await one("SELECT id FROM media WHERE id=$1", [id]))) throw badRequest("That uploaded file wasn't found. Upload it again.");
}
const mediaCount = (...xs: unknown[]) => xs.filter(Boolean).length;
const EDITABLE = ["draft", "changes_requested", "in_review", "approved", "scheduled", "failed"];
/** Posts with a planned time that isn't scheduled yet: moving them just moves the plan. */
const PLANNABLE = ["draft", "changes_requested", "in_review", "approved"];
/**
 * A planned (not scheduled) post given another day: a "Held …" note or a no-post allowance was for the old day, so
 * they go (otherwise the approval reminders skip it as still held, and the allowance would carry to another day).
 * Only when the Manila day really changes: a new time on the same day keeps both. `at`: the new time's parameter.
 */
const newPlannedDay = (at: string) => {
  const other = `(scheduled_at AT TIME ZONE 'Asia/Manila')::date IS DISTINCT FROM (${at}::timestamptz AT TIME ZONE 'Asia/Manila')::date`;
  return `last_error=CASE WHEN ${other} THEN NULL ELSE last_error END, blackout_ok=CASE WHEN ${other} THEN false ELSE blackout_ok END,
          blackout_ok_day=CASE WHEN ${other} THEN NULL ELSE blackout_ok_day END`;
};

/** The post's updated_at as the screen shows it: a sign-off or approval is for the version the person looked at. */
const SEEN = z.string({ error: "Reload the post and try again." }).datetime({ offset: true });
/** Refuses when the post changed since that version (JS Dates hold milliseconds and Postgres microseconds, hence 2 ms). */
function requireSeen(post: Row, seen: string) {
  if (Math.abs(new Date(post.updated_at).getTime() - new Date(seen).getTime()) > 2)
    throw new HttpError(409, "This post changed since you opened it. Reload to see the new wording.", { code: "stale" });
}

async function load(id: number): Promise<Row> {
  const post = await one(
    `SELECT p.*, c.name AS campaign_name, cu.name AS created_by_name, au.name AS approved_by_name, eu.name AS last_edited_by_name,
            md.kind AS media_kind, md.mime AS media_mime, md.original_name AS media_name, md.size_bytes AS media_size, ${TARGETS_SQL}
     FROM posts p LEFT JOIN campaigns c ON c.id=p.campaign_id LEFT JOIN users cu ON cu.id=p.created_by LEFT JOIN users au ON au.id=p.approved_by
     LEFT JOIN users eu ON eu.id=p.last_edited_by LEFT JOIN media md ON md.id=p.media_id
     WHERE p.id=$1`,
    [id],
  );
  if (!post) throw notFound("Post");
  return post;
}

async function review(postId: number, req: Request, decision: string, comment: string | null = null, db?: Db) {
  await q("INSERT INTO post_reviews (post_id, user_id, decision, comment) VALUES ($1,$2,$3,$4)", [postId, req.user!.id, decision, comment], db);
}

function requireStatus(post: Row, allowed: string[], action: string) {
  if (!allowed.includes(post.status)) throw conflict(`A ${String(post.status).replaceAll("_", " ")} post can't be ${action}.`);
}

/**
 * Runs a status-changing UPDATE only if the post is still in one of the allowed states: the JS
 * check before it can race with the publisher or another person. $1 = id, $2 = allowed states, extra params from $3.
 */
async function guarded(sql: string, id: number, allowed: string[], params: unknown[], action: string, db?: Db) {
  const rows = await q(`${sql} WHERE id=$1 AND status = ANY($2::text[]) RETURNING id`, [id, allowed, ...params], db);
  if (!rows.length) throw conflict(`This post changed in the meantime, so it couldn't be ${action}. Reload and try again.`);
}

const dateParam = z
  .string()
  .trim()
  .refine(
    (v) => /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(v) && !Number.isNaN(Date.parse(v)),
    "must be a date (YYYY-MM-DD) or an ISO date-time",
  )
  .optional();

postsRouter.get("/", requirePerm("posts.view"), async (req, res) => {
  const f = parse(
    z.object({
      status: z.string().max(200).optional(),
      from: dateParam,
      to: dateParam,
      campaignId: z.coerce.number().int().optional(),
      q: z.string().max(100).optional(),
      limit: z.coerce.number().int().min(1).max(500).default(200),
      offset: z.coerce.number().int().min(0).default(0),
      /** "me": only posts this person may approve (not their own or last edited), as the nav badge counts them. */
      for: z.enum(["me", "signoff", "waiting"]).optional(),
      platform: z.enum(PLATFORM_IDS).optional(),
      /** Only posts whose planned time has passed without being approved and scheduled. */
      overdue: z.enum(["1"]).optional(),
      /** "1": only posts with a time (the calendar); undated drafts don't use up the limit. */
      dated: z.enum(["1"]).optional(),
      /** "oldest": earliest first, so a full month loses its last days, not its first. */
      sort: z.enum(["oldest"]).optional(),
    }),
    req.query,
  );
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    where.push(sql.replaceAll("?", `$${params.length}`));
  };
  // A bare date is a Philippine day (midnight in Manila), not midnight in the database's own time zone.
  const phDate = (v: string | undefined) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? phAt(v, "00:00").toISOString() : v);
  f.from = phDate(f.from);
  f.to = phDate(f.to);
  const statuses = f.status?.split(",").map((x) => x.trim()).filter(Boolean);
  // The sign-off queue includes posts held back at publish time (failed), whatever status the list was opened with.
  if (statuses?.length && f.for !== "signoff") add("p.status = ANY(?::text[])", statuses);
  if (f.from && f.to) {
    // A post whose own time is outside the range but one of its platforms' times is inside (LinkedIn on Tuesday
    // while the post goes out on Monday) is in range too.
    params.push(f.from, f.to);
    const a = `$${params.length - 1}::timestamptz`;
    const z2 = `$${params.length}::timestamptz`;
    where.push(
      `((COALESCE(p.published_at, p.scheduled_at, p.created_at) >= ${a} AND COALESCE(p.published_at, p.scheduled_at, p.created_at) < ${z2})
        OR EXISTS (SELECT 1 FROM post_targets t WHERE t.post_id = p.id AND COALESCE(t.published_at, t.scheduled_at) >= ${a} AND COALESCE(t.published_at, t.scheduled_at) < ${z2}))`,
    );
  } else {
    if (f.from) add("COALESCE(p.published_at, p.scheduled_at, p.created_at) >= ?::timestamptz", f.from);
    if (f.to) add("COALESCE(p.published_at, p.scheduled_at, p.created_at) < ?::timestamptz", f.to);
  }
  if (f.dated) where.push("(p.published_at IS NOT NULL OR p.scheduled_at IS NOT NULL)");
  if (f.campaignId) add("p.campaign_id = ?", f.campaignId);
  if (f.platform) add("EXISTS (SELECT 1 FROM post_targets t WHERE t.post_id = p.id AND t.platform = ?)", f.platform);
  if (f.overdue) add("p.status = ANY(?::text[]) AND p.scheduled_at < now()", PLANNABLE);
  // Same rule as GET /status/badges: authors and last editors can't approve their own posts (admins can).
  if (f.for === "me") add(notOwnWorkSql("?::int", "posts.approve"), req.user!.id);
  // "waiting": exactly what Home counts as waiting on this person (failed posts they can retry, posts in review they
  // may approve, and their own posts sent back for changes).
  if (f.for === "waiting") {
    params.push(userCan(req, "posts.schedule"), userCan(req, "posts.approve"), req.user!.id);
    const [sch, apr, me] = [`$${params.length - 2}::boolean`, `$${params.length - 1}::boolean`, `$${params.length}::int`];
    where.push(`((p.status='failed' AND ${sch}) OR (p.status='in_review' AND ${apr} AND ${notOwnWorkSql(me, "posts.approve")}) OR (p.status='changes_requested' AND p.created_by=${me}))`);
  }
  // "signoff": the pharmaceutical team's queue (wording the compliance check blocks, not yet signed off).
  if (f.for === "signoff") add("p.id = ANY(?::int[])", userCan(req, "posts.compliance_signoff") ? await signoffQueue(req.user!.id) : []);
  if (f.q) add("(p.title ILIKE ? OR p.message ILIKE ?)", `%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
  // One extra row tells the screen whether there are more to show.
  params.push(f.limit + 1, f.offset);
  const rows = await q(
    `SELECT p.id, p.title, p.message, p.status, p.scheduled_at, p.published_at, p.next_attempt_at, p.attempts, p.last_error, p.campaign_id, p.image_url, p.video_url,
            p.hashtags, p.fb_post_id, p.ai_generated, p.created_at, p.updated_at, c.name AS campaign_name, u.name AS created_by_name,
            p.media_id, (SELECT kind FROM media WHERE id = p.media_id) AS media_kind, p.expires_at, p.expired_at, p.blackout_ok, p.deadline_missed_at, ${TARGETS_SQL}
     FROM posts p LEFT JOIN campaigns c ON c.id=p.campaign_id LEFT JOIN users u ON u.id=p.created_by
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY COALESCE(p.scheduled_at, p.published_at, p.updated_at) ${f.sort === "oldest" ? "ASC" : "DESC"}, p.id ${f.sort === "oldest" ? "ASC" : "DESC"} LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  res.json({ posts: rows.slice(0, f.limit), hasMore: rows.length > f.limit, offset: f.offset });
});

/**
 * Import posts from a spreadsheet (the browser reads the Excel/CSV file and sends the rows).
 * Every row becomes a DRAFT: nothing is approved or scheduled by an import. Valid rows are created,
 * invalid ones are reported by row number so they can be fixed and imported again.
 */
postsRouter.post("/import", requirePerm("posts.edit"), async (req, res) => {
  const { rows } = parse(
    z.object({
      rows: z
        .array(
          z.object({
            row: z.number().int().min(1),
            title: z.string().max(500).optional(),
            message: z.string().max(10_000).optional(),
            hashtags: z.string().max(2000).optional(),
            planned_at: z.string().datetime({ offset: true }).nullable().optional(),
            campaign: z.string().max(200).optional(),
            image_url: z.string().max(2000).optional(),
            video_url: z.string().max(2000).optional(),
            link_url: z.string().max(2000).optional(),
          }),
        )
        .min(1, "The file has no posts in it.")
        .max(200, "Import up to 200 posts at a time."),
    }),
    req.body,
  );
  const campaigns = await q<{ id: number; name: string }>("SELECT id, name FROM campaigns WHERE status <> 'archived'");
  const byName = new Map(campaigns.map((c) => [c.name.trim().toLowerCase(), c.id]));
  const created: { row: number; id: number; title: string }[] = [];
  const errors: { row: number; error: string }[] = [];
  const warnings: { row: number; warning: string }[] = [];

  for (const r of rows) {
    const message = (r.message ?? "").trim();
    const title = ((r.title ?? "").trim() || message.split(/[.!?\n]/)[0] || "").slice(0, 200);
    const hashtags = (r.hashtags ?? "")
      .split(/[\s,]+/)
      .map((h) => h.trim())
      .filter(Boolean)
      .map((h) => (h.startsWith("#") ? h : `#${h}`))
      .slice(0, 30);
    const candidate = {
      title,
      message,
      hashtags,
      image_url: r.image_url?.trim() || null,
      video_url: r.video_url?.trim() || null,
      link_url: r.link_url?.trim() || null,
      scheduled_at: r.planned_at ?? null,
    };
    const check = postBody.safeParse(candidate);
    if (!check.success) {
      const i = check.error.issues[0];
      const field = { title: "Title", message: "Post text", hashtags: "Hashtags", image_url: "Image URL", video_url: "Video URL", link_url: "Link" }[String(i?.path[0])] ?? String(i?.path[0] ?? "");
      errors.push({ row: r.row, error: !message ? "Post text is empty." : `${field}: ${i?.message ?? "not valid"}` });
      continue;
    }
    if (candidate.image_url && candidate.video_url) {
      errors.push({ row: r.row, error: BOTH_MEDIA });
      continue;
    }
    let campaignId: number | null = null;
    if (r.campaign?.trim()) {
      campaignId = byName.get(r.campaign.trim().toLowerCase()) ?? null;
      if (!campaignId) warnings.push({ row: r.row, warning: `No campaign called "${r.campaign.trim()}": imported without a campaign.` });
    }
    const post = await one<{ id: number }>(
      `INSERT INTO posts (title, message, hashtags, image_url, video_url, link_url, campaign_id, scheduled_at, source_topic, created_by, last_edited_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'Imported from a spreadsheet',$9,$9) RETURNING id`,
      [candidate.title, candidate.message, candidate.hashtags, candidate.image_url, candidate.video_url, candidate.link_url, campaignId, candidate.scheduled_at, req.user!.id],
    );
    const media = candidate.video_url ? { kind: "video" as const } : candidate.image_url ? { kind: "image" as const } : null;
    const text = [candidate.message, ...candidate.hashtags].join(" ");
    await setPlatforms(post!.id, await defaultPlatformsFor({ text, link: candidate.link_url, media }));
    created.push({ row: r.row, id: post!.id, title: candidate.title });
  }
  await audit(req, "post.imported", "post", null, { created: created.length, failed: errors.length });
  res.status(created.length ? 201 : 200).json({ created, errors, warnings });
});

// Bulk routes come before the /:id ones, so "bulk" is never read as a post id.
/**
 * Moves several posts by a number of days. Planned posts just move; scheduled ones are rescheduled (people who can
 * schedule only). Each post is handled on its own: the ones that can't move are listed with the reason.
 */
postsRouter.post("/bulk/shift", requirePerm("posts.edit"), async (req, res) => {
  const b = parse(z.object({ ids: z.array(z.number().int().positive()).min(1).max(200), days: z.number().int().min(-365).max(365).refine((n) => n !== 0, "Pick a number of days"), override: z.boolean().optional() }), req.body);
  const moved: number[] = [];
  // blackout: a scheduled post would land on a no-post date (moved with override: true, by someone who can approve posts).
  const errors: { id: number; title: string; error: string; blackout?: boolean }[] = [];
  // Planned posts moved onto a no-post date: moved (as one moved on the calendar or in the editor is), and listed so
  // nobody is surprised. They're held on that date when someone schedules them.
  const warnings: { id: number; title: string; warning: string }[] = [];
  // The no-post date check for scheduled posts, worded for moving several at once.
  const dayCheck = async (at: Date) => {
    const off = await blackoutOn(phDayOf(at));
    if (!off) return false;
    if (!b.override) throw new HttpError(409, `It would land on ${dayLabel(phDayOf(at))}, a no-post date (${off.title}).`, { code: "blackout" });
    if (!userCan(req, "posts.approve")) throw forbidden(`It would land on ${dayLabel(phDayOf(at))}, a no-post date (${off.title}). Only someone who can approve posts can move a post onto one.`);
    return true;
  };
  for (const id of [...new Set(b.ids)]) {
    let post: Row | null = null;
    try {
      post = await load(id);
      if (!post.scheduled_at) throw badRequest("It has no date yet.");
      const at = new Date(new Date(post.scheduled_at).getTime() + b.days * 86_400_000);
      if (at.getTime() < Date.now() - 60_000) throw badRequest("The new time would already have passed.");
      if (PLANNABLE.includes(post.status)) {
        const off = await blackoutOn(phDayOf(at));
        const own = await tx(async (c) => {
          // A new day: a hold or a no-post allowance for the old day no longer applies (reminders work for the new one).
          const rows = await q(
            `UPDATE posts SET scheduled_at=$2, deadline_reminded_at=NULL, deadline_missed_at=NULL, ${newPlannedDay("$2")}, updated_at=now()
             WHERE id=$1 AND status = ANY($3::text[]) RETURNING id`,
            [id, at, PLANNABLE],
            c,
          );
          if (!rows.length) throw conflict("It changed in the meantime.");
          await shiftTargetTimes(id, b.days * 86_400_000, c);
          const times = await ownTargetTimes(id, c);
          requireBeforeEnd(post!, [at, ...times]);
          return times;
        });
        if (off)
          warnings.push({ id, title: post.title, warning: `Moved to ${dayLabel(phDayOf(at))}, a no-post date (${off.title}). It won't go out then unless someone allows it when scheduling.` });
        // A platform's own time on another day can land on a no-post date too.
        for (const day of [...new Set(own.map(phDayOf))].filter((d) => d !== phDayOf(at))) {
          const o = await blackoutOn(day);
          if (o) warnings.push({ id, title: post.title, warning: `One platform's own time is now ${dayLabel(day)}, a no-post date (${o.title}). Change that platform's time before it's scheduled.` });
        }
      } else if (post.status === "scheduled") {
        if (!userCan(req, "posts.schedule")) throw forbidden("Only people who can schedule posts can move a scheduled one.");
        await doSchedule(req, post, at, await dayCheck(at), `Moved ${b.days > 0 ? "later" : "earlier"} by ${Math.abs(b.days)} days`);
      } else throw conflict(`A ${String(post.status).replaceAll("_", " ")} post can't be moved.`);
      moved.push(id);
    } catch (err) {
      const blackout = err instanceof HttpError && (err.details as { code?: string } | undefined)?.code === "blackout";
      errors.push({ id, title: post?.title ?? `Post ${id}`, error: (err as Error).message, ...(blackout ? { blackout: true } : {}) });
    }
  }
  await audit(req, "post.bulk_shift", "post", null, { days: b.days, moved: moved.length, failed: errors.length, onNoPostDate: warnings.map((w) => w.id) });
  res.json({ moved, errors, warnings });
});

/** Puts several approved posts in the queue, one open time each, in the order given. */
postsRouter.post("/bulk/queue", requirePerm("posts.schedule"), async (req, res) => {
  const { ids } = parse(z.object({ ids: z.array(z.number().int().positive()).min(1).max(100) }), req.body);
  const queued: { id: number; at: string }[] = [];
  const errors: { id: number; title: string; error: string }[] = [];
  const taken: Date[] = [];
  for (const id of [...new Set(ids)]) {
    let post: Row | null = null;
    try {
      post = await load(id);
      requireStatus(post, ["approved"], "queued");
      if (!post.approved_by) throw conflict("It needs approval first.");
      await requireCompliant(post);
      await requirePlatformsReady(post);
      const at = await nextQueueSlot(new Date(), id, taken);
      if (!at) throw badRequest("No open queue time in the next 12 weeks.");
      await doSchedule(req, post, at, false, "Added to the queue");
      taken.push(at);
      queued.push({ id, at: at.toISOString() });
    } catch (err) {
      errors.push({ id, title: post?.title ?? `Post ${id}`, error: (err as Error).message });
    }
  }
  await audit(req, "post.bulk_queue", "post", null, { queued: queued.length, failed: errors.length });
  res.json({ queued, errors });
});

/**
 * The queue: scheduled posts still to go out (next 90 days), in order. "queued" marks the ones at one of the queue's
 * posting times (Settings → Scheduling), as "Add to queue" places them.
 */
postsRouter.get("/queue", requirePerm("posts.view"), async (_req, res) => {
  const rows = await q(
    `SELECT p.id, p.title, p.scheduled_at, p.campaign_id, c.name AS campaign_name,
            (SELECT array_agg(t.platform ORDER BY t.id) FROM post_targets t WHERE t.post_id = p.id AND t.status <> 'published') AS platforms
     FROM posts p LEFT JOIN campaigns c ON c.id = p.campaign_id
     WHERE p.status='scheduled' AND p.scheduled_at > now() AND p.scheduled_at < now() + interval '90 days'
     ORDER BY p.scheduled_at, p.id LIMIT 200`,
  );
  const { queueSlots } = await getScheduling();
  const atSlot = (at: Date) => {
    const day = phDayOf(at);
    const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
    return queueSlots.some((s) => s.dow === dow && s.time === phTimeOf(at));
  };
  res.json({ posts: rows.map((r) => ({ ...r, queued: atSlot(new Date(r.scheduled_at)) })), slots: queueSlots });
});

/** Two scheduled posts swap times (moving one up or down the queue). Each platform's own time moves with its post. */
postsRouter.post("/queue/swap", requirePerm("posts.schedule"), async (req, res) => {
  const { a, b } = parse(z.object({ a: z.number().int().positive(), b: z.number().int().positive() }), req.body);
  if (a === b) throw badRequest("Pick two different posts.");
  await tx(async (c) => {
    const rows = await q("SELECT * FROM posts WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE", [[a, b]], c);
    const pa = rows.find((r) => r.id === a);
    const pb = rows.find((r) => r.id === b);
    if (!pa || !pb) throw notFound("Post");
    for (const p of [pa, pb])
      if (p.status !== "scheduled" || !p.scheduled_at || new Date(p.scheduled_at).getTime() < Date.now() + 60_000)
        throw conflict(`"${p.title}" isn't waiting in the queue any more. Reload and try again.`);
    for (const [p, at] of [[pa, new Date(pb.scheduled_at)], [pb, new Date(pa.scheduled_at)]] as [Row, Date][]) {
      // Every time the post will go out at after the swap: its own, and each platform's own time moved by as much.
      const delta = at.getTime() - new Date(p.scheduled_at).getTime();
      const own = await q<{ scheduled_at: string }>("SELECT scheduled_at FROM post_targets WHERE post_id=$1 AND scheduled_at IS NOT NULL AND status <> 'published'", [p.id], c);
      const times = [at, ...own.map((t) => new Date(new Date(t.scheduled_at).getTime() + delta))];
      for (const t of times) {
        if (t.getTime() < Date.now() + 60_000) throw conflict(`"${p.title}" has a platform time that would be in the past after the swap. Change its platform times first.`);
        if (p.expires_at && new Date(p.expires_at).getTime() <= t.getTime()) throw conflict(`"${p.title}" ends before ${fmtPh(t)}, so it can't move there.`);
        // An allowance for one no-post date never carries over to another.
        const block = await blackoutOn(phDayOf(t));
        if (block) throw conflict(`${dayLabel(phDayOf(t))} is a no-post date (${block.title}): "${p.title}" can't move there.`);
      }
    }
    for (const [p, other] of [[pa, pb], [pb, pa]] as [Row, Row][]) {
      const at = new Date(other.scheduled_at);
      await q("UPDATE posts SET scheduled_at=$2, next_attempt_at=$2, blackout_ok=false, updated_at=now() WHERE id=$1", [p.id, at], c);
      await shiftTargetTimes(p.id, at.getTime() - new Date(p.scheduled_at).getTime(), c);
      await refreshNextAttempt(p.id, c);
      await review(p.id, req, "scheduled", `Swapped places in the queue with "${String(other.title).slice(0, 120)}"`, c);
    }
  });
  await audit(req, "post.queue_swap", "post", a, { with: b });
  res.json({ ok: true });
});

postsRouter.get("/counts", requirePerm("posts.view"), async (_req, res) => {
  const rows = await q<{ status: string; n: number }>("SELECT status, count(*)::int AS n FROM posts GROUP BY status");
  const late = await one<{ n: number }>("SELECT count(*)::int AS n FROM posts WHERE status = ANY($1::text[]) AND scheduled_at < now()", [PLANNABLE]);
  res.json({ counts: Object.fromEntries(rows.map((r) => [r.status, r.n])), overdue: late?.n ?? 0 });
});

/** What the bots are doing with this post (polled by the post page while they work). */
postsRouter.get("/:id/bots", requirePerm("posts.view"), async (req, res) => {
  const status = await postBotStatus(intParam(req.params.id));
  if (!status) throw notFound("Post");
  res.json({ bots: status });
});

postsRouter.get("/:id", requirePerm("posts.view"), async (req, res) => {
  const id = intParam(req.params.id);
  const post = await load(id);
  const [reviews, logs, stats, check, links, platformStats] = await Promise.all([
    q("SELECT r.*, u.name AS user_name FROM post_reviews r LEFT JOIN users u ON u.id=r.user_id WHERE post_id=$1 ORDER BY created_at DESC", [id]),
    q("SELECT * FROM publish_logs WHERE post_id=$1 ORDER BY created_at DESC LIMIT 50", [id]),
    post.fb_post_id ? one("SELECT * FROM fb_page_posts WHERE fb_post_id=$1", [post.fb_post_id]) : null,
    compliance(post),
    linksForPost(id),
    // Each platform's own numbers (read with the analytics sync), for the platforms other than Facebook too.
    q(
      `SELECT s.platform, s.views, s.reach, s.likes, s.comments, s.shares, s.saves, s.clicks, s.fetched_at
       FROM post_stats s JOIN post_targets t ON t.id = s.target_id WHERE t.post_id=$1 ORDER BY t.id`,
      [id],
    ),
  ]);
  // Whether this person may approve or sign off this post under the two-person rule (the screen shows why not).
  const [approve, signoff] = await Promise.all([mayApprove(post, req.user!.id), maySignOff(post, req.user!)]);
  res.json({
    post,
    reviews,
    logs,
    stats,
    platformStats,
    compliance: check,
    links,
    decide: { approve, signoff },
    preview: toFacebookText(composeMessage(post as { message: string; hashtags: string[] })),
  });
});

postsRouter.post("/", requirePerm("posts.edit"), async (req, res) => {
  const b = parse(postBody, req.body);
  if (mediaCount(b.image_url, b.video_url, b.media_id) > 1) throw badRequest(BOTH_MEDIA);
  await checkMediaExists(b.media_id);
  await checkGallery(b.media_id, b.extra_media_ids);
  const platforms = b.platforms ?? (await getDefaultPlatforms());
  const post = await tx(async (c) => {
    const row = await one<{ id: number }>(
      `INSERT INTO posts (title, message, hashtags, image_url, image_prompt, link_url, campaign_id, scheduled_at, ai_generated, source_topic, created_by, video_url, last_edited_by, media_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$11,$13) RETURNING id`,
      [b.title, b.message, b.hashtags, b.image_url ?? null, b.image_prompt ?? null, b.link_url ?? null, b.campaign_id ?? null, b.scheduled_at ?? null, b.ai_generated ?? false, b.source_topic ?? null, req.user!.id, b.video_url ?? null, b.media_id ?? null],
      c,
    );
    await setPlatforms(row!.id, platforms, c);
    await saveExtras(row!.id, b, c);
    // Someone else may have written a post for the slot meanwhile: this one is still saved, as a post of its own.
    const slotTaken = b.slot_id ? !(await q("UPDATE plan_slots SET post_id=$2 WHERE id=$1 AND post_id IS NULL RETURNING id", [b.slot_id, row!.id], c)).length : false;
    return { ...row!, slotTaken };
  });
  await audit(req, "post.created", "post", post.id, { platforms });
  res.status(201).json({
    post: await load(post.id),
    ...(post.slotTaken ? { slotTaken: true, warning: "Someone already wrote a post for this slot. Yours was saved as a separate post." } : {}),
  });
});

postsRouter.patch("/:id", requirePerm("posts.edit"), async (req, res) => {
  const id = intParam(req.params.id);
  const post = await load(id);
  requireStatus(post, EDITABLE, "edited");
  const b = parse(patchOf(postBody), req.body);
  // The version the editor started from (optional: other callers send only the fields they change). If someone else
  // saved in the meantime, nothing is overwritten: the editor shows their version and keeps what was typed.
  const base = parse(z.object({ updated_at: z.string().datetime({ offset: true }).optional() }), { updated_at: req.body?.updated_at }).updated_at ?? null;
  if (base && Math.abs(new Date(post.updated_at).getTime() - new Date(base).getTime()) > 2)
    throw new HttpError(409, "Someone else changed this post while you were editing it. Your changes weren't saved.", { code: "stale" });
  const nextImage = "image_url" in b ? (b.image_url ?? null) : post.image_url;
  const nextVideo = "video_url" in b ? (b.video_url ?? null) : post.video_url;
  const nextMedia = "media_id" in b ? (b.media_id ?? null) : post.media_id;
  if (("image_url" in b || "video_url" in b || "media_id" in b) && mediaCount(nextImage, nextVideo, nextMedia) > 1) throw badRequest(BOTH_MEDIA);
  if ("media_id" in b) await checkMediaExists(b.media_id);
  // A new main file without a new list keeps the old extras only if it's still an image.
  const nextExtra = b.extra_media_ids ?? (post.extra_media_ids as number[] | undefined) ?? [];
  await checkGallery(nextMedia, "extra_media_ids" in b || "media_id" in b ? nextExtra : undefined);
  const currentPlatforms = ((post.targets ?? []) as { platform: string }[]).map((t) => t.platform).sort();
  const platformsChanged = !!b.platforms && JSON.stringify([...new Set(b.platforms)].sort()) !== JSON.stringify(currentPlatforms);
  // Per-platform captions compare as they're stored (empty ones dropped, in any order), so sending back the same
  // captions isn't a change.
  const sameForm = (k: string, v: unknown) =>
    k === "captions"
      ? Object.entries((v ?? {}) as Record<string, string>).filter(([, t]) => String(t ?? "").trim()).sort(([a], [c]) => a.localeCompare(c))
      : (v ?? null);
  // A planned time after the post's end date would only be cancelled on that date.
  if ("scheduled_at" in b && b.scheduled_at) requireBeforeEnd(post, [b.scheduled_at]);
  const contentChanged =
    platformsChanged || CONTENT_FIELDS.some((k) => k in b && JSON.stringify(sameForm(k, (b as Row)[k])) !== JSON.stringify(sameForm(k, post[k])));
  const resetApproval = contentChanged && ["approved", "scheduled", "in_review", "failed"].includes(post.status);
  if (platformsChanged) {
    const dropped = ((post.targets ?? []) as { platform: PlatformId; uncertain?: boolean }[]).filter((t) => t.uncertain && !b.platforms!.includes(t.platform));
    if (dropped.length)
      throw conflict(`It may already be live on ${dropped.map((t) => PLATFORM_LABEL[t.platform]).join(", ")}. Check that platform and mark what you found before taking it off.`);
  }
  // Applies only if the status is still the one resetApproval was based on, so a post that started
  // publishing in the meantime is never overwritten.
  // All of it in one transaction: an error part-way never leaves the post reset to draft with its old platforms or
  // captions. The uploads it now uses are held meanwhile, so the clean-up of unused uploads can't remove one.
  await tx(async (c) => {
  const using = [...("media_id" in b && b.media_id ? [b.media_id] : []), ...("extra_media_ids" in b ? (b.extra_media_ids ?? []) : [])];
  if (using.length) {
    const held = await q("SELECT id FROM media WHERE id = ANY($1::int[]) FOR SHARE", [using], c);
    if (held.length < new Set(using).size) throw badRequest("That uploaded file wasn't found. Upload it again.");
  }
  const rows = await q(
    `UPDATE posts SET title=COALESCE($2,title), message=COALESCE($3,message), hashtags=COALESCE($4,hashtags),
       image_url=CASE WHEN $11 THEN $5 ELSE image_url END, image_prompt=CASE WHEN $12 THEN $6 ELSE image_prompt END,
       link_url=CASE WHEN $13 THEN $7 ELSE link_url END, campaign_id=CASE WHEN $14 THEN $8 ELSE campaign_id END,
       scheduled_at=CASE WHEN $15 THEN $9 ELSE scheduled_at END,
       video_url=CASE WHEN $16 THEN $17 ELSE video_url END,
       media_id=CASE WHEN $22 THEN $23::int ELSE media_id END,
       last_edited_by=CASE WHEN $19 THEN $20 ELSE last_edited_by END,
       status=CASE WHEN $10 THEN 'draft' ELSE status END,
       approved_by=CASE WHEN $10 THEN NULL ELSE approved_by END, approved_at=CASE WHEN $10 THEN NULL ELSE approved_at END,
       next_attempt_at=CASE WHEN $10 THEN NULL ELSE next_attempt_at END,
       deadline_reminded_at=CASE WHEN $15 AND scheduled_at IS DISTINCT FROM $9::timestamptz THEN NULL ELSE deadline_reminded_at END,
       deadline_missed_at=CASE WHEN $15 AND scheduled_at IS DISTINCT FROM $9::timestamptz THEN NULL ELSE deadline_missed_at END,
       last_error=CASE WHEN $15 AND (scheduled_at AT TIME ZONE 'Asia/Manila')::date IS DISTINCT FROM ($9::timestamptz AT TIME ZONE 'Asia/Manila')::date AND status = ANY($25::text[]) THEN NULL ELSE last_error END,
       blackout_ok=CASE WHEN $15 AND (scheduled_at AT TIME ZONE 'Asia/Manila')::date IS DISTINCT FROM ($9::timestamptz AT TIME ZONE 'Asia/Manila')::date AND status = ANY($25::text[]) THEN false ELSE blackout_ok END,
       blackout_ok_day=CASE WHEN $15 AND (scheduled_at AT TIME ZONE 'Asia/Manila')::date IS DISTINCT FROM ($9::timestamptz AT TIME ZONE 'Asia/Manila')::date AND status = ANY($25::text[]) THEN NULL ELSE blackout_ok_day END,
       updated_at=now()
     WHERE id=$1 AND status=$18 AND status = ANY($21::text[])
       AND ($24::timestamptz IS NULL OR updated_at BETWEEN $24::timestamptz - interval '2 milliseconds' AND $24::timestamptz + interval '2 milliseconds')
     RETURNING id`,
    [
      id,
      b.title ?? null,
      b.message ?? null,
      b.hashtags ?? null,
      b.image_url ?? null,
      b.image_prompt ?? null,
      b.link_url ?? null,
      b.campaign_id ?? null,
      b.scheduled_at ?? null,
      resetApproval,
      "image_url" in b,
      "image_prompt" in b,
      "link_url" in b,
      "campaign_id" in b,
      "scheduled_at" in b && !["scheduled"].includes(post.status),
      "video_url" in b,
      b.video_url ?? null,
      post.status,
      contentChanged,
      req.user!.id,
      EDITABLE,
      "media_id" in b,
      b.media_id ?? null,
      base,
      PLANNABLE,
    ],
    c,
  );
  if (!rows.length)
    throw new HttpError(409, "This post changed while you were editing (it may be publishing now). Your changes weren't saved. Reload to see the latest version.", { code: "stale" });
  // New wording: an Editor Bot suggestion made from other wording would replace it with an old version, so it's
  // set aside (and a fresh one can be suggested for the new text).
  // (Compared trimmed: a suggestion stores the text it was made from trimmed, so spaces, tabs or line breaks at the ends
  // aren't a change. Compared here rather than in SQL, whose btrim takes off only spaces.)
  if (b.message !== undefined && b.message.trim() !== String(post.message ?? "").trim()) {
    const pending = await q<{ id: number; before_text: string | null }>("SELECT id, before_text FROM content_revisions WHERE post_id=$1 AND status='pending'", [id], c);
    const stale = pending.filter((r) => String(r.before_text ?? "").trim() !== b.message!.trim()).map((r) => r.id);
    if (stale.length) await q("UPDATE content_revisions SET status='rejected', decided_at=now() WHERE id = ANY($1::int[]) AND status='pending'", [stale], c);
  }
  if (platformsChanged) await setPlatforms(id, b.platforms!, c);
  await saveExtras(id, b, c);
  if (resetApproval) await review(id, req, "comment", "Edited after review: needs approval again.", c);
  });
  await audit(req, "post.updated", "post", id, { resetApproval, ...(platformsChanged ? { platforms: b.platforms } : {}) });
  res.json({ post: await load(id), resetApproval });
});

postsRouter.delete("/:id", requirePerm("posts.edit"), async (req, res) => {
  const id = intParam(req.params.id);
  const post = await load(id);
  const allowed = ["draft", "changes_requested", "cancelled", "failed"];
  requireStatus(post, allowed, "deleted");
  // A post that's live (or may be live) on a platform keeps its record: without it the app loses the link to the live
  // post, so it could never be checked, counted or taken down.
  const live = ((post.targets ?? []) as { platform: PlatformId; status: string; uncertain?: boolean }[]).filter((t) => t.status === "published" || t.uncertain);
  if (live.length)
    throw conflict(`It's live (or may be live) on ${live.map((t) => PLATFORM_LABEL[t.platform]).join(", ")}, so it's kept as a record. Cancel it instead, and take it down on the platform if needed.`);
  const rows = await q(
    "DELETE FROM posts WHERE id=$1 AND status = ANY($2::text[]) AND NOT EXISTS (SELECT 1 FROM post_targets t WHERE t.post_id=$1 AND (t.status='published' OR t.uncertain)) RETURNING id",
    [id, allowed],
  );
  if (!rows.length) throw conflict("This post changed in the meantime, so it couldn't be deleted. Reload and try again.");
  await audit(req, "post.deleted", "post", id, { title: post.title });
  res.json({ ok: true });
});

postsRouter.post("/:id/submit", requirePerm("posts.edit"), async (req, res) => {
  const id = intParam(req.params.id);
  const post = await load(id);
  const allowed = ["draft", "changes_requested"];
  requireStatus(post, allowed, "sent for review");
  const ruleProblems = await platformProblems(post, true);
  if (ruleProblems.length) throw badRequest(`Fix this before sending it for review: ${ruleProblems.join(" ")}`);
  const note = parse(z.object({ comment: z.string().max(1000).optional() }), req.body ?? {}).comment ?? null;
  await guarded("UPDATE posts SET status='in_review', updated_at=now()", id, allowed, [], "sent for review");
  await review(id, req, "submitted", note);
  await audit(req, "post.submitted", "post", id);
  // Approvers, except the people who can't approve this one (its author and last editor, unless they're admins).
  const approvers = (await usersWithPerm("posts.approve", [req.user!.id])).filter((u) => u !== post.created_by && u !== post.last_edited_by);
  await notify(approvers, { kind: "post.review", title: "A post is waiting for your approval", body: `"${post.title}" from ${req.user!.name}`, link: `/posts/${id}` });
  // Wording the compliance check blocks: the pharmaceutical team is asked to look at it straight away.
  // Only problems nobody has signed off yet (subtitles still being written aren't theirs to sign off).
  const check = await compliance(post);
  if (check.open > 0) {
    const team = (await usersWithPerm("posts.compliance_signoff", [req.user!.id])).filter((u) => !approvers.includes(u));
    await notify(team, {
      kind: "post.compliance",
      level: "warn",
      title: "A post needs your compliance sign-off",
      body: `"${post.title}" from ${req.user!.name}: ${check.issues.filter((i) => i.level === "block" && !i.signedOff).map((i) => i.text).slice(0, 2).join(" ")}`,
      link: `/posts/${id}`,
    });
  }
  res.json({ post: await load(id) });
});

/**
 * The pharmaceutical team signs off wording the compliance check blocks. Covers this exact title, text, hashtags and
 * link: any later edit needs a new sign-off. Doesn't approve the post: a manager still does that.
 */
postsRouter.post("/:id/compliance-signoff", requirePerm("posts.compliance_signoff"), async (req, res) => {
  const id = intParam(req.params.id);
  const { note, seen } = parse(z.object({ note: z.string().trim().min(5, "Say why this wording is acceptable").max(1000), seen: SEEN }), req.body);
  const post = await load(id);
  requireSeen(post, seen);
  requireStatus(post, ["draft", "changes_requested", "in_review", "approved", "scheduled", "failed"], "signed off");
  const check = await compliance(post);
  if (!check.blocking) throw badRequest("The compliance check doesn't block this post, so it doesn't need a sign-off.");
  if (!check.open) throw badRequest("Every problem the compliance check finds is already signed off.");
  // Nobody signs off their own wording (unless there's no one else on the pharmaceutical side).
  const four = await maySignOff(post, req.user!);
  if (!four.ok) throw forbidden(four.reason!);
  const signoff = {
    by: req.user!.id,
    byName: req.user!.name,
    at: new Date().toISOString(),
    note,
    sig: await signatureOf(post),
    issues: check.issues.filter((i) => i.level === "block").map((i) => i.text),
    // What it covers: these problems only. A new one later (a platform added, a new brand rule) needs its own sign-off.
    // (Each with the platforms it applies to and, for disclaimer rules, the disclaimer wording required.)
    blocks: check.covers,
  };
  // Only if the post is still the version that was checked.
  const rows = await q(
    "UPDATE posts SET compliance_signoff=$2 WHERE id=$1 AND updated_at BETWEEN $3::timestamptz - interval '2 milliseconds' AND $3::timestamptz + interval '2 milliseconds' RETURNING id",
    [id, JSON.stringify(signoff), post.updated_at],
  );
  if (!rows.length) throw conflict("This post changed in the meantime. Reload and check the new wording.");
  await review(id, req, "comment", `Compliance sign-off: ${note}`);
  await audit(req, "post.compliance_signoff", "post", id, { issues: signoff.issues });
  await notify(
    [post.created_by, post.last_edited_by].filter((u) => u && u !== req.user!.id),
    { kind: "post.compliance", level: "good", title: "Compliance sign-off", body: `${req.user!.name} signed off the wording of "${post.title}": ${note}`, link: `/posts/${id}` },
  );
  res.json({ post: await load(id) });
});

postsRouter.post("/:id/approve", requirePerm("posts.approve"), async (req, res) => {
  const id = intParam(req.params.id);
  const b = parse(
    z.object({ comment: z.string().max(1000).optional(), scheduleAt: z.string().datetime({ offset: true }).optional(), override: z.boolean().optional(), seen: SEEN }),
    req.body ?? {},
  );
  const post = await load(id);
  requireSeen(post, b.seen);
  requireStatus(post, ["in_review"], "approved");
  // The two-person rule applies to everyone, administrators included (unless nobody else could approve it).
  const four = await mayApprove(post, req.user!.id);
  if (!four.ok) throw forbidden(four.reason!);
  if (b.scheduleAt && !userCan(req, "posts.schedule")) throw forbidden("You can approve but not schedule.");
  if (b.scheduleAt && new Date(b.scheduleAt).getTime() < Date.now() - 60_000) throw badRequest("Pick a time in the future.");
  await requireCompliant(post);
  if (b.scheduleAt) await requirePlatformsReady(post);
  const blackoutOk = b.scheduleAt ? await blackoutGate(req, new Date(b.scheduleAt), b.override) : false;
  await tx(async (c) => {
    // Also require the version checked above, so an edit can't slip in between the check and the approval.
    // (JS Dates hold milliseconds and Postgres microseconds, hence the small window.)
    const rows = await q(
      `UPDATE posts SET status='approved', approved_by=$3, approved_at=now(), updated_at=now()
       WHERE id=$1 AND status = ANY($2::text[]) AND updated_at BETWEEN $4::timestamptz - interval '2 milliseconds' AND $4::timestamptz + interval '2 milliseconds'
       RETURNING id`,
      [id, ["in_review"], req.user!.id, post.updated_at],
      c,
    );
    if (!rows.length) throw conflict("This post changed in the meantime, so it couldn't be approved. Reload and check it again.");
    await review(id, req, "approved", b.comment ?? null, c);
    if (b.scheduleAt) await doSchedule(req, post, new Date(b.scheduleAt), blackoutOk, null, c);
  });
  // Approved without a time, with the queue on: it takes the next open queue time (if it can go out).
  let queuedAt: string | null = null;
  let queueNote: string | null = null;
  if (!b.scheduleAt && userCan(req, "posts.schedule") && (await getScheduling()).autoQueue) {
    try {
      await requirePlatformsReady(post);
      const at = await nextQueueSlot(new Date(), id);
      if (!at) throw badRequest("No open queue time in the next 12 weeks.");
      await doSchedule(req, await load(id), at, false, "Added to the queue");
      queuedAt = at.toISOString();
    } catch (err) {
      queueNote = `Approved, but not queued: ${(err as Error).message}`;
    }
  }
  await audit(req, "post.approved", "post", id, { scheduledAt: b.scheduleAt ?? queuedAt });
  if (post.created_by !== req.user!.id)
    await notify([post.created_by], {
      kind: "post.approved",
      level: "good",
      title: "Your post was approved",
      body: `${req.user!.name} approved "${post.title}"${b.scheduleAt || queuedAt ? `. It goes out ${fmtPh(new Date((b.scheduleAt ?? queuedAt)!))} (Philippine time).` : "."}`,
      link: `/posts/${id}`,
    });
  res.json({ post: await load(id), queuedAt, queueNote });
});

postsRouter.post("/:id/request-changes", requirePerm("posts.approve"), async (req, res) => {
  const id = intParam(req.params.id);
  const { comment } = parse(z.object({ comment: z.string().min(3, "Say what needs to change").max(1000) }), req.body);
  const post = await load(id);
  requireStatus(post, ["in_review"], "sent back");
  await guarded("UPDATE posts SET status='changes_requested', updated_at=now()", id, ["in_review"], [], "sent back");
  await review(id, req, "changes_requested", comment);
  await audit(req, "post.changes_requested", "post", id);
  await notify([post.created_by], { kind: "post.changes", level: "warn", title: "Changes requested on your post", body: `${req.user!.name} on "${post.title}": ${comment}`, link: `/posts/${id}` });
  res.json({ post: await load(id) });
});

postsRouter.post("/:id/comment", requirePerm("posts.view"), async (req, res) => {
  const id = intParam(req.params.id);
  const { comment } = parse(z.object({ comment: z.string().min(1).max(1000) }), req.body);
  await load(id);
  await review(id, req, "comment", comment);
  res.json({ ok: true });
});

postsRouter.post("/:id/schedule", requirePerm("posts.schedule"), async (req, res) => {
  const id = intParam(req.params.id);
  const { scheduledAt, override } = parse(z.object({ scheduledAt: z.string().datetime({ offset: true }), override: z.boolean().optional() }), req.body);
  const post = await load(id);
  const allowed = ["approved", "scheduled"];
  requireStatus(post, allowed, "scheduled");
  if (!post.approved_by) throw conflict("This post needs approval before it can be scheduled.");
  if (new Date(scheduledAt).getTime() < Date.now() - 60_000) throw badRequest("Pick a time in the future.");
  await requireCompliant(post);
  await requirePlatformsReady(post);
  const blackoutOk = await blackoutGate(req, new Date(scheduledAt), override);
  await doSchedule(req, post, new Date(scheduledAt), blackoutOk, null);
  await audit(req, "post.scheduled", "post", id, { scheduledAt, blackoutOk });
  res.json({ post: await load(id) });
});

postsRouter.post("/:id/publish-now", requirePerm("posts.schedule"), async (req, res) => {
  const id = intParam(req.params.id);
  const post = await load(id);
  const allowed = ["approved", "scheduled"];
  requireStatus(post, allowed, "published now");
  if (!post.approved_by) throw conflict("This post needs approval first.");
  // Past its end date nothing more goes out (the publisher skips it), so it would sit in "scheduled" for ever.
  if (post.expires_at && new Date(post.expires_at).getTime() <= Date.now())
    throw conflict("This post's end date has passed, so it can't go out any more. Change or remove the end date first.");
  const { override } = parse(z.object({ override: z.boolean().optional() }), req.body ?? {});
  await requireCompliant(post);
  await requirePlatformsReady(post);
  const blackoutOk = await blackoutGate(req, new Date(), override);
  await tx(async (c) => {
    // The status check first: if the post changed meanwhile, nothing else is touched.
    await guarded(
      "UPDATE posts SET status='scheduled', scheduled_at=now(), next_attempt_at=now(), attempts=0, last_error=NULL, blackout_ok=$3, blackout_ok_day=(CASE WHEN $3 THEN (now() AT TIME ZONE 'Asia/Manila')::date END), deadline_reminded_at=NULL, deadline_missed_at=NULL, updated_at=now()",
      id,
      allowed,
      [blackoutOk],
      "published now",
      c,
    );
    await resetFailedTargets(id, c);
    // Now means every platform now, whatever its own time was.
    await q("UPDATE post_targets SET scheduled_at=NULL WHERE post_id=$1 AND status <> 'published'", [id], c);
    await review(id, req, "scheduled", "Publish now", c);
  });
  await audit(req, "post.publish_now", "post", id);
  res.json({ post: await load(id) });
});

postsRouter.post("/:id/unschedule", requirePerm("posts.schedule"), async (req, res) => {
  const id = intParam(req.params.id);
  const post = await load(id);
  requireStatus(post, ["scheduled"], "unscheduled");
  // Back to a planned post: its approval-deadline reminders start afresh.
  await guarded("UPDATE posts SET status='approved', next_attempt_at=NULL, deadline_reminded_at=NULL, deadline_missed_at=NULL, updated_at=now()", id, ["scheduled"], [], "unscheduled");
  await review(id, req, "unscheduled");
  await audit(req, "post.unscheduled", "post", id);
  res.json({ post: await load(id) });
});

postsRouter.post("/:id/retry", requirePerm("posts.schedule"), async (req, res) => {
  const id = intParam(req.params.id);
  const post = await load(id);
  requireStatus(post, ["failed"], "retried");
  if (!post.approved_by) throw conflict("This post needs approval again before it can be retried.");
  // Past its end date nothing more goes out (the publisher skips it), so it would sit in "scheduled" forever.
  if (post.expires_at && new Date(post.expires_at).getTime() <= Date.now())
    throw conflict("This post's end date has passed, so it can't go out any more. Change or remove the end date first.");
  // Something must be left to send: platforms that may already be live are skipped until someone checks them.
  const tg = (post.targets ?? []) as { platform: PlatformId; status: string; uncertain?: boolean }[];
  const unsure = tg.filter((t) => t.status === "failed" && t.uncertain);
  if (tg.length && !tg.some((t) => t.status === "pending" || (t.status === "failed" && !t.uncertain)))
    throw conflict(
      unsure.length
        ? `It may already be live on ${unsure.map((t) => PLATFORM_LABEL[t.platform]).join(", ")}. Check there and mark what you found before trying again.`
        : "There's nothing left to send.",
    );
  // The same checks as scheduling: the wording must still pass the compliance check.
  await requireCompliant(post);
  await requirePlatformsReady(post);
  const { override } = parse(z.object({ override: z.boolean().optional() }), req.body ?? {});
  // Checked afresh: an allowance given for one no-post date never carries over to another.
  const blackoutOk = await blackoutGate(req, new Date(), override);
  await tx(async (c) => {
    // The status change first (it fails if someone else got there), then only the platforms that failed are tried
    // again; ones it's already on are never posted twice. Together, so a refused retry changes nothing.
    await guarded(
      "UPDATE posts SET status='scheduled', next_attempt_at=now(), attempts=0, last_error=NULL, blackout_ok=$3, blackout_ok_day=(CASE WHEN $3 THEN (now() AT TIME ZONE 'Asia/Manila')::date END), expired_at=NULL, updated_at=now()",
      id,
      ["failed"],
      [blackoutOk],
      "retried",
      c,
    );
    await resetFailedTargets(id, c);
    await review(id, req, "scheduled", "Retry after failure", c);
  });
  await audit(req, "post.retry", "post", id);
  res.json({ post: await load(id) });
});

postsRouter.post("/:id/cancel", requirePerm("posts.schedule"), async (req, res) => {
  const id = intParam(req.params.id);
  const post = await load(id);
  const allowed = ["approved", "scheduled", "failed"];
  requireStatus(post, allowed, "cancelled");
  await guarded("UPDATE posts SET status='cancelled', next_attempt_at=NULL, updated_at=now()", id, allowed, [], "cancelled");
  await review(id, req, "cancelled");
  await audit(req, "post.cancelled", "post", id);
  res.json({ post: await load(id) });
});

/**
 * A platform whose post may already be live: a person checks the platform and says what they found.
 * "posted": it's there, so mark it published (it is never sent again). "retry": it isn't, so it can be sent again.
 */
postsRouter.post("/:id/targets/:platform", requirePerm("posts.schedule"), async (req, res) => {
  const id = intParam(req.params.id);
  const { action } = parse(z.object({ action: z.enum(["posted", "retry"]) }), req.body);
  const platform = parse(z.enum(PLATFORM_IDS), req.params.platform);
  const post = await load(id);
  requireStatus(post, ["failed", "approved", "scheduled", "cancelled"], "changed");
  // "It's not there" on a post still going out (scheduled after a partial send) or waiting to be scheduled again: the
  // platform goes back in line and is sent with the post's next run. On a failed post, Try again sends it.
  const requeue = action === "retry" && ["scheduled", "approved"].includes(post.status);
  const rows = await q(
    action === "posted"
      // Only a platform that may be live is checked like this: one that really failed is never marked as posted.
      ? "UPDATE post_targets SET status='published', uncertain=false, last_error=NULL, published_at=COALESCE(published_at, now()), updated_at=now() WHERE post_id=$1 AND platform=$2 AND status='failed' AND uncertain RETURNING id"
      : `UPDATE post_targets SET uncertain=false, ${requeue ? "status='pending', last_error=NULL, " : ""}updated_at=now()
         WHERE post_id=$1 AND platform=$2 AND status='failed' AND uncertain RETURNING id`,
    [id, platform],
  );
  if (!rows.length) throw conflict("That platform isn't waiting for a check any more. Reload to see the latest.");
  // Everything is out now: the post counts as published.
  if (action === "posted") {
    const left = await one<{ n: number }>("SELECT count(*)::int AS n FROM post_targets WHERE post_id=$1 AND status <> 'published'", [id]);
    if (!left?.n)
      await q(
        // From any of the states this check is offered in (failed, or approved/scheduled after a partial send).
        // A post past its end date stays as it is (it ended); those who handle it are told it's live and needs taking down.
        "UPDATE posts SET status='published', published_at=COALESCE(published_at, now()), last_error=NULL, next_attempt_at=NULL, updated_at=now() WHERE id=$1 AND status IN ('failed','approved','scheduled','cancelled') AND expired_at IS NULL AND (expires_at IS NULL OR expires_at > now())",
        [id],
      );
    if (post.expired_at || (post.expires_at && new Date(post.expires_at).getTime() <= Date.now()))
      await notify([post.created_by, post.approved_by, req.user!.id].filter(Boolean), {
        kind: "post.failed",
        level: "warn",
        title: "A post is live after its end date",
        body: `"${post.title}" is on ${PLATFORM_LABEL[platform]} although it ended ${fmtPh(new Date(post.expires_at ?? post.expired_at))}. Take it down there.`,
        link: `/posts/${id}`,
      });
  }
  const name = PLATFORM_LABEL[platform];
  if (requeue && post.status === "scheduled") await refreshNextAttempt(id);
  await review(
    id,
    req,
    "comment",
    action === "posted"
      ? `Checked ${name}: the post is there.`
      : requeue
        ? `Checked ${name}: the post isn't there, so it goes out again with the post.`
        : `Checked ${name}: the post isn't there, so it can be sent again.`,
  );
  await audit(req, "post.target_checked", "post", id, { platform, action });
  // next: what happens to it now, for the screen to say ("sent" with the post's next run, "retry" on Try again).
  res.json({ post: await load(id), next: action === "posted" ? null : requeue ? (post.status === "scheduled" ? "scheduled" : "approved") : post.status === "failed" ? "retry" : "none" });
});

// ---------------------------------------------------------------- scheduling tools

/**
 * Moves a post to another day (drag and drop on the calendar), keeping its time of day unless a time is given.
 * A planned post just moves; a scheduled one is rescheduled (no-post dates are checked again).
 */
postsRouter.post("/:id/move", requirePerm("posts.edit"), async (req, res) => {
  const id = intParam(req.params.id);
  const b = parse(
    z.object({ day: z.string().date(), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 09:30").optional(), override: z.boolean().optional() }),
    req.body,
  );
  const post = await load(id);
  const at = phAt(b.day, b.time ?? (post.scheduled_at ? phTimeOf(post.scheduled_at) : "09:00"));
  if (at.getTime() < Date.now() - 60_000) throw badRequest("That time has already passed. Pick a later day.");
  if (PLANNABLE.includes(post.status)) {
    await tx(async (c) => {
      const rows = await q(
        `UPDATE posts SET scheduled_at=$2, deadline_reminded_at=NULL, deadline_missed_at=NULL, ${newPlannedDay("$2")}, updated_at=now()
         WHERE id=$1 AND status = ANY($3::text[]) RETURNING id`,
        [id, at, PLANNABLE],
        c,
      );
      if (!rows.length) throw conflict("This post changed in the meantime. Reload and try again.");
      if (post.scheduled_at) await shiftTargetTimes(id, at.getTime() - new Date(post.scheduled_at).getTime(), c);
      requireBeforeEnd(post, [at, ...(await ownTargetTimes(id, c))]);
    });
  } else if (post.status === "scheduled") {
    if (!userCan(req, "posts.schedule")) throw forbidden("Only people who can schedule posts can move a scheduled one.");
    const blackoutOk = await blackoutGate(req, at, b.override);
    await doSchedule(req, post, at, blackoutOk, `Moved to ${at.toISOString()}`);
  } else {
    throw conflict(`A ${String(post.status).replaceAll("_", " ")} post can't be moved.`);
  }
  await audit(req, "post.moved", "post", id, { from: post.scheduled_at, to: at.toISOString() });
  const moved = await load(id);
  const platforms = ((moved.targets ?? []) as { platform: string }[]).map((t) => t.platform);
  res.json({ post: moved, check: await checkSchedule({ postId: id, at, platforms, text: postText(moved) }) });
});

/** Puts an approved post in the next open queue time (Settings → Scheduling). */
postsRouter.post("/:id/queue", requirePerm("posts.schedule"), async (req, res) => {
  const id = intParam(req.params.id);
  const post = await load(id);
  requireStatus(post, ["approved", "scheduled"], "queued");
  if (!post.approved_by) throw conflict("This post needs approval before it can be queued.");
  await requireCompliant(post);
  await requirePlatformsReady(post);
  const at = await nextQueueSlot(new Date(), id);
  if (!at) throw badRequest("There's no open queue time in the next 12 weeks. Add posting times in Settings → Scheduling.");
  await doSchedule(req, post, at, false, "Added to the queue");
  await audit(req, "post.queued", "post", id, { at: at.toISOString() });
  res.json({ post: await load(id), at: at.toISOString() });
});

/**
 * A platform's own time (Facebook at 1 PM, LinkedIn at 8 AM). null: the post's time. Not a content change, so it
 * doesn't need approval again; on a scheduled post it needs someone who can schedule.
 */
postsRouter.patch("/:id/target-times", requirePerm("posts.edit"), async (req, res) => {
  const id = intParam(req.params.id);
  const b = parse(
    z.object({ times: z.partialRecord(z.enum(PLATFORM_IDS), z.string().datetime({ offset: true }).nullable()), override: z.boolean().optional() }),
    req.body,
  );
  const post = await load(id);
  requireStatus(post, [...PLANNABLE, "scheduled", "failed"], "changed");
  if (post.status === "scheduled" && !userCan(req, "posts.schedule")) throw forbidden("Only people who can schedule posts can change a scheduled post's times.");
  const targets = (post.targets ?? []) as { platform: string; status: string }[];
  let blackoutOk = !!post.blackout_ok;
  for (const [platform, iso] of Object.entries(b.times)) {
    const t = targets.find((x) => x.platform === platform);
    if (!t) throw badRequest(`This post doesn't go to ${PLATFORM_LABEL[platform as PlatformId]}.`);
    if (t.status === "published") throw badRequest(`It's already on ${PLATFORM_LABEL[platform as PlatformId]}.`);
    if (!iso) continue;
    if (new Date(iso).getTime() < Date.now() - 60_000) throw badRequest(`The ${PLATFORM_LABEL[platform as PlatformId]} time has already passed.`);
    // The same rule as scheduling: a platform's own time on another no-post day than the post's own isn't allowed
    // (an allowance covers the post's own day only).
    const own = phDayOf(new Date(iso));
    if (!post.scheduled_at || own !== phDayOf(post.scheduled_at)) {
      const off = await blackoutOn(own);
      if (off) throw conflict(`${dayLabel(own)} is a no-post date (${off.title}). Pick another time for ${PLATFORM_LABEL[platform as PlatformId]}.`);
    } else if (post.status === "scheduled") blackoutOk = (await blackoutGate(req, new Date(iso), b.override)) || blackoutOk;
  }
  requireBeforeEnd(post, Object.values(b.times));
  await tx(async (c) => {
    for (const [platform, iso] of Object.entries(b.times))
      await q("UPDATE post_targets SET scheduled_at=$3, updated_at=now() WHERE post_id=$1 AND platform=$2 AND status <> 'published'", [id, platform, iso], c);
    if (post.status === "scheduled") {
      await q("UPDATE posts SET blackout_ok=$2, blackout_ok_day=(CASE WHEN $2 THEN (scheduled_at AT TIME ZONE 'Asia/Manila')::date END), updated_at=now() WHERE id=$1", [id, blackoutOk], c);
      await refreshNextAttempt(id, c);
    }
  });
  await audit(req, "post.target_times", "post", id, { times: b.times });
  res.json({ post: await load(id) });
});

/** Evergreen: post it again every N days (a fresh copy comes back as a draft). Not a content change. */
postsRouter.patch("/:id/evergreen", requirePerm("posts.edit"), async (req, res) => {
  const id = intParam(req.params.id);
  const b = parse(z.object({ evergreen: z.boolean(), evergreen_days: z.number().int().min(14).max(365).optional() }), req.body);
  const post = await load(id);
  if (post.status === "cancelled") throw conflict("A cancelled post can't be evergreen.");
  await q("UPDATE posts SET evergreen=$2, evergreen_days=COALESCE($3, evergreen_days) WHERE id=$1", [id, b.evergreen, b.evergreen_days ?? null]);
  await audit(req, "post.evergreen", "post", id, b);
  res.json({ post: await load(id) });
});

/** When a promotion ends: the post is cancelled if it hasn't gone out, or taken down once it has. null: no end. */
postsRouter.patch("/:id/expiry", requirePerm("posts.edit"), async (req, res) => {
  const id = intParam(req.params.id);
  const { expires_at } = parse(z.object({ expires_at: z.string().datetime({ offset: true }).nullable() }), req.body);
  const post = await load(id);
  if (post.status === "cancelled" || post.expired_at) throw conflict("This post has already ended.");
  if (post.status === "publishing") throw conflict("This post is being published right now. Try again in a minute.");
  // An end date on an approved, scheduled or live post cancels it or takes it down: that's for people who schedule.
  if (!["draft", "changes_requested", "in_review"].includes(post.status) && !userCan(req, "posts.schedule"))
    throw forbidden("Only people who can schedule posts can set an end date once a post is approved: it cancels the post or takes it down.");
  if (expires_at) {
    const t = new Date(expires_at).getTime();
    if (t < Date.now() + 5 * 60_000) throw badRequest("Pick an end time in the future.");
    const times = [post.scheduled_at, ...((post.targets ?? []) as { scheduled_at?: string | null }[]).map((x) => x.scheduled_at)].filter(Boolean).map((x) => new Date(x as string).getTime());
    if (times.length && t <= Math.max(...times)) throw badRequest("The end has to be after the post goes out on every platform.");
  }
  await q("UPDATE posts SET expires_at=$2 WHERE id=$1", [id, expires_at]);
  await audit(req, "post.expiry", "post", id, { expires_at });
  res.json({ post: await load(id) });
});

