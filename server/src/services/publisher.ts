import fs from "node:fs/promises";
import path from "node:path";
import { env } from "../config/env.js";
import { one, pool, q, type Row } from "../lib/db.js";
import { errMsg, log } from "../lib/logger.js";
import { MetaError } from "./meta.js";
import { BOT_NAMES, notify, usersWithPerm } from "./notifications.js";
import { coverJpeg, instagramImage, readMedia, UPLOAD_DIR } from "./media.js";
import { subtitledVideo } from "./subtitles.js";
import { tiktokVideo } from "./videoConvert.js";
import { toFacebookText } from "../lib/fbText.js";
import { DownloadError, safeDownload } from "../lib/safeFetch.js";
import { captionFor, platformProblem } from "../lib/platformRules.js";
import { trackLinks } from "./links.js";
import { complianceOf } from "./signoff.js";
import { blackoutOn, getPause, phDayOf } from "./schedule.js";
import { CONNECTORS, ctxFor, getCreds, PLATFORM_LABEL, PlatformError, publicMediaUrl, type PlatformId, type PublishMedia } from "./platforms/index.js";

/** Minutes to wait before retry n (1-based): 1, 2, 4, 8, 16 … capped at 60. */
export const backoffMinutes = (attempt: number) => Math.min(60, 2 ** Math.max(0, attempt - 1));

export function composeMessage(post: { message: string; hashtags: string[] }): string {
  const message = (post.message ?? "").trim();
  // Whole-tag match: "#GetMeds" is not already present just because the message contains "#GetMedsPH".
  const present = new Set((message.match(/#[\p{L}\p{N}_]+/gu) ?? []).map((t) => t.toLowerCase()));
  const tags: string[] = [];
  for (const raw of post.hashtags ?? []) {
    const h = raw.trim();
    if (!h) continue;
    const tag = h.startsWith("#") ? h : `#${h}`;
    const key = tag.toLowerCase();
    if (present.has(key)) continue;
    present.add(key);
    tags.push(tag);
  }
  return tags.length ? `${message}\n\n${tags.join(" ")}` : message;
}

async function logAttempt(postId: number, attempt: number, status: string, message: string, response: unknown, platform: PlatformId) {
  try {
    await q("INSERT INTO publish_logs (post_id, attempt, status, message, response, platform) VALUES ($1,$2,$3,$4,$5,$6)", [
      postId,
      attempt,
      status,
      message,
      response === undefined ? null : JSON.stringify(response),
      platform,
    ]);
  } catch (err) {
    log.error("Couldn't write publish log", { postId, error: errMsg(err) });
  }
}

/** Where a post with no platforms goes. The compliance check (complianceOf) uses the same, so its sign-off still covers it. */
export const DEFAULT_TARGETS: PlatformId[] = ["facebook"];

/** Posts made before platforms existed (and by the bots) go to Facebook. */
export async function ensureTargets(postId: number) {
  await q("INSERT INTO post_targets (post_id, platform) SELECT $1, unnest($2::text[]) WHERE NOT EXISTS (SELECT 1 FROM post_targets WHERE post_id=$1)", [postId, DEFAULT_TARGETS]);
}

const MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};
const DOWNLOAD_MAX = 300 * 1024 * 1024;

/** The video's cover (Thumbnail Bot), or null when the cover image is gone. */
async function coverFor(video: Row): Promise<PublishMedia["cover"]> {
  const img = await one("SELECT id, mime, storage_name FROM media WHERE id=$1", [video.cover_media_id]);
  if (!img) return null;
  let cache: Promise<Buffer> | null = null;
  return {
    timeMs: video.cover_time_ms ?? null,
    jpeg: () => (cache ??= coverJpeg(img.id)),
    publicJpegUrl: img.mime === "image/jpeg" ? publicMediaUrl(img.storage_name) : null,
  };
}

/**
 * The carousel's other images (uploaded, in order). One that's missing fails it: what was approved was the whole
 * carousel, so it never goes out with images left out.
 */
export async function galleryFor(post: Row): Promise<PublishMedia[]> {
  const ids: number[] = post.extra_media_ids ?? [];
  if (!ids.length) return [];
  const out: PublishMedia[] = [];
  for (const [n, id] of ids.entries()) {
    const m = await mediaFor({ media_id: id }).catch(() => null);
    if (m?.kind !== "image")
      throw new PlatformError(`Image ${n + 2} of the ${ids.length + 1} in the carousel is missing, so it wasn't posted with images left out. Upload it again or take it off the post, then try again.`);
    out.push(m);
  }
  return out;
}

/** Platforms that post the carousel's other images (an Instagram Story shows the first image only). */
const usesGallery = (platform: PlatformId, post: Row) => platform === "facebook" || (platform === "instagram" && post.ig_format !== "story");

/** The post's image or video, read at most once however many platforms need the bytes. */
export async function mediaFor(post: Row): Promise<PublishMedia | null> {
  let cache: Promise<Buffer> | null = null;
  const once = (load: () => Promise<Buffer>) => () => (cache ??= load());
  if (post.media_id) {
    const row = await one("SELECT * FROM media WHERE id=$1", [post.media_id]);
    if (!row) throw new PlatformError("The uploaded image or video is missing. Upload it again.");
    // A video with subtitles turned on goes out as its subtitled copy. If that copy can't be made, the post still
    // goes out (without subtitles) rather than failing.
    let subbed: string | null = null;
    if (row.kind === "video" && row.subtitles_on) {
      subbed = await subtitledVideo(row.id).catch((err) => {
        log.warn("Posting the video without subtitles", { mediaId: row.id, error: errMsg(err) });
        return null;
      });
    }
    const file = subbed ?? String(row.storage_name);
    return {
      kind: row.kind,
      mime: subbed ? "video/mp4" : row.mime,
      name: row.original_name || row.storage_name,
      uploaded: true,
      publicUrl: publicMediaUrl(file),
      read: once(async () => (subbed ? fs.readFile(path.join(UPLOAD_DIR, subbed)) : (await readMedia(row.id)).data)),
      instagramReady: row.kind === "image" ? () => instagramImage(row.id) : undefined,
      tiktokReady: row.kind === "video" ? () => tiktokVideo(file) : undefined,
      cover: row.kind === "video" && row.cover_media_id ? await coverFor(row) : null,
    };
  }
  const url: string | null = post.video_url || post.image_url || null;
  if (!url) return null;
  const pathname = new URL(url).pathname;
  const m: PublishMedia = {
    kind: post.video_url ? "video" : "image",
    mime: MIME_BY_EXT[path.extname(pathname).toLowerCase()] ?? (post.video_url ? "video/mp4" : "image/jpeg"),
    name: path.basename(pathname) || "media",
    uploaded: false,
    publicUrl: url,
    read: once(async () => {
      // Downloading never posts anything, so a failure here is safe to retry. Only public websites: every redirect and
      // the address a name points to are checked, and the download stops at the size limit.
      try {
        const { data, type } = await safeDownload(url, DOWNLOAD_MAX);
        if (type && (type.startsWith("image/") || type.startsWith("video/"))) m.mime = type;
        return data;
      } catch (err) {
        if (err instanceof DownloadError) throw new PlatformError(`The ${m.kind} from its link: ${err.message}`, err.transient);
        throw err;
      }
    }),
  };
  return m;
}

const classify = (err: unknown) => {
  const known = err instanceof MetaError || err instanceof PlatformError;
  return { transient: known ? err.transient && !err.uncertain : false, uncertain: known ? err.uncertain : false, raw: known ? err.raw : undefined };
};

const names = (ps: string[]) => ps.map((p) => PLATFORM_LABEL[p as PlatformId] ?? p).join(", ");

export async function publishOne(post: Row) {
  const attempt = (post.attempts as number) + 1;
  const fromBots = String(post.source_topic ?? "").startsWith("Bots:");
  // Checked again right before it goes out: the compliance rules may have changed since it was approved (a medicine
  // newly restricted), or its subtitles came in late. Not sent then: it waits, failed, for a sign-off or a fix. Only the
  // platforms still to be sent count: a problem only on a platform it's already on doesn't hold back the rest.
  const comp = await complianceOf(post, { unsentOnly: true });
  if (!comp.cleared) {
    // Only the problems no sign-off covers (a new one since the sign-off, say).
    const why = comp.pending && !comp.open ? comp.pendingText! : comp.issues.filter((i) => i.level === "block" && !i.signedOff).map((i) => i.text).slice(0, 2).join(" ");
    await q(
      "UPDATE posts SET status='failed', next_attempt_at=NULL, last_error=$2, updated_at=now() WHERE id=$1 AND status='publishing'",
      [post.id, `Held back before publishing: the compliance check blocks it now. ${why} Fix the wording or ask the pharmaceutical team to sign it off, then press Try again.`.slice(0, 1000)],
    );
    await notify([post.created_by, post.approved_by].filter(Boolean), {
      kind: "post.failed",
      level: "warn",
      title: "A post was held back by the compliance check",
      body: `"${post.title}" wasn't published: ${why}`.slice(0, 500),
      link: `/posts/${post.id}`,
    });
    // Wording that needs a sign-off: the pharmaceutical team is told too (it's in their queue, as held back).
    if (comp.open > 0)
      await notify(await usersWithPerm("posts.compliance_signoff", [post.created_by]), {
        kind: "post.compliance",
        level: "warn",
        title: "A scheduled post needs your compliance sign-off",
        body: `"${post.title}" was held back before publishing: ${why}`.slice(0, 500),
        link: `/posts/${post.id}`,
      });
    log.warn("Post held back by the compliance check at publish time", { postId: post.id });
    return;
  }
  await ensureTargets(post.id);
  // Only the platforms whose time has come: one with its own later time (LinkedIn at 8 AM, Facebook at 1 PM) waits.
  const targets = await q<{ id: number; platform: PlatformId }>(
    "SELECT id, platform FROM post_targets WHERE post_id=$1 AND status='pending' AND COALESCE(scheduled_at, $2::timestamptz, now()) <= now() + interval '1 minute' ORDER BY id",
    [post.id, post.scheduled_at ?? null],
  );
  const tried = new Set<string>();

  const baseText = toFacebookText(composeMessage(post as { message: string; hashtags: string[] }));
  const link: string | null = post.link_url ?? null;
  let media: PublishMedia | null = null;
  let gallery: PublishMedia[] = [];
  let mediaError: unknown = null;
  let galleryError: unknown = null;
  try {
    media = await mediaFor(post);
  } catch (err) {
    mediaError = err;
  }
  if (media?.kind === "image")
    gallery = await galleryFor(post).catch((err) => {
      galleryError = err;
      return [];
    });

  // 1. Each platform on its own: one failing never stops or repeats the others.
  for (const t of targets) {
    const label = PLATFORM_LABEL[t.platform];
    // Paused while this post was going out (a slow upload on the platform before): the rest wait. They're "waiting"
    // below, so the post goes back to scheduled, and the paused publisher leaves it alone until someone resumes.
    // If the switch can't be read, it may be on: the rest wait rather than risk going out during a pause.
    if ((await getPause().catch(() => ({ paused: true }))).paused) {
      log.warn("Publishing paused mid-post: the remaining platforms wait", { postId: post.id });
      break;
    }
    // The server is stopping: the platform being sent to finished; the rest wait for the next start (nothing is cut off).
    if (stopRequested) {
      log.info("Stopping: the post's remaining platforms go out after the restart", { postId: post.id });
      break;
    }
    try {
      // Still ours? If the stale sweep (or another server) took the post, stop: never post it twice.
      // Long uploads: this also keeps the post fresh so the sweep doesn't take it.
      const still = await q("UPDATE posts SET updated_at=now() WHERE id=$1 AND status='publishing' RETURNING id", [post.id]);
      if (!still.length) {
        log.warn("Post is no longer being published by this run; stopping", { postId: post.id });
        return;
      }
      // Claim the platform only if it's still waiting, so two runs can't both post it.
      const claimed = await q("UPDATE post_targets SET status='publishing', attempts=attempts+1, updated_at=now() WHERE id=$1 AND status='pending' RETURNING id", [t.id]);
      if (!claimed.length) continue;
      tried.add(t.platform);
    } catch (err) {
      log.error("Couldn't mark a platform as publishing", { postId: post.id, platform: t.platform, error: errMsg(err) });
      continue;
    }

    let result: { id: string; url?: string | null; raw?: unknown };
    try {
      if (mediaError) throw mediaError;
      if (galleryError && usesGallery(t.platform, post)) throw galleryError;
      // This platform's own caption, when the post has one (Post editor → "A different caption for each platform").
      const own = (post.captions as Record<string, string> | null)?.[t.platform]?.trim();
      const text = own ? toFacebookText(own) : baseText;
      const problem = platformProblem(t.platform, { text, link, media: media && { kind: media.kind, mime: media.uploaded ? media.mime : null } });
      if (problem) throw new PlatformError(problem);
      // Links become tracked short links (per platform, so clicks show where people came from). Also in Test mode,
      // so the links can be tried before going live.
      const tracked = await trackLinks(post, t.platform, text, link);
      if (env.PUBLISH_DRY_RUN) {
        // Still convert the image in test mode, so a picture Instagram can't take shows up now rather than when live.
        if (t.platform === "instagram" && media?.instagramReady) await media.instagramReady();
        result = { id: `dryrun_${t.platform}_${post.id}_${Date.now()}`, raw: { dryRun: true } };
      } else {
        const conn = CONNECTORS[t.platform];
        const creds = await getCreds(t.platform);
        if (!(await conn.configured(creds))) throw new PlatformError(`${label} isn't connected. Connect it in Settings → Social accounts, or take it off this post.`);
        result = await conn.publish(ctxFor(t.platform, creds), {
          title: post.title,
          text: captionFor(t.platform, tracked.text, tracked.link, !!media),
          link: tracked.link,
          hashtags: post.hashtags ?? [],
          media,
          gallery,
          igFormat: post.ig_format === "story" ? "story" : "feed",
        });
      }
    } catch (err) {
      const { transient, uncertain, raw } = classify(err);
      const msg = errMsg(err);
      const canRetry = transient && attempt < (post.max_attempts as number);
      try {
        // "uncertain": it may be live already, so Try again leaves it alone until a person checks.
        await q("UPDATE post_targets SET status=$2, last_error=$3, uncertain=$4, updated_at=now() WHERE id=$1", [t.id, canRetry ? "pending" : "failed", msg, uncertain]);
      } catch (e) {
        log.error("Couldn't save a platform's failure", { postId: post.id, platform: t.platform, error: errMsg(e) });
      }
      const why = canRetry ? `(retrying in ${backoffMinutes(attempt)} min)` : uncertain ? "(not retried automatically)" : transient ? "(no retries left)" : "(not retryable)";
      await logAttempt(post.id, attempt, canRetry ? "retry_scheduled" : "error", `${label}: ${msg} ${why}`, raw, t.platform);
      log.warn("Publish attempt failed", { postId: post.id, platform: t.platform, attempt, transient, error: msg });
      continue;
    }

    // 2. It's live on this platform. A database error from here on must never lead to posting it again:
    // the target stays 'publishing' and the stale sweep marks it failed with "check before retrying".
    try {
      await q("UPDATE post_targets SET status='published', external_id=$2, external_url=$3, last_error=NULL, uncertain=false, published_at=now(), updated_at=now() WHERE id=$1", [
        t.id,
        result.id,
        result.url ?? null,
      ]);
      if (t.platform === "facebook") await q("UPDATE posts SET fb_post_id=$2 WHERE id=$1", [post.id, result.id]);
    } catch (err) {
      log.error("Posted but saving the result failed", { postId: post.id, platform: t.platform, id: result.id, error: errMsg(err) });
    }
    await logAttempt(post.id, attempt, env.PUBLISH_DRY_RUN ? "dry_run" : "success", env.PUBLISH_DRY_RUN ? `${label}: Test mode, not sent` : `${label}: published as ${result.id}`, result.raw, t.platform);
    log.info("Post published", { postId: post.id, platform: t.platform, id: result.id, attempt });
  }

  // 3. The post's overall status from its platforms.
  const all = await q<{ platform: string; status: string; last_error: string | null; due: Date | null }>(
    "SELECT platform, status, last_error, COALESCE(scheduled_at, $2::timestamptz) AS due FROM post_targets WHERE post_id=$1 ORDER BY id",
    [post.id, post.scheduled_at ?? null],
  );
  const pending = all.filter((t) => t.status === "pending");
  // Pending because this run failed and will try again, or because its own time hasn't come yet.
  const retrying = pending.filter((t) => tried.has(t.platform));
  const waiting = pending.filter((t) => !tried.has(t.platform));
  const failed = all.filter((t) => t.status === "failed" || t.status === "publishing");
  const done = all.filter((t) => t.status === "published");
  const summary = [...retrying, ...failed].map((t) => `${PLATFORM_LABEL[t.platform as PlatformId] ?? t.platform}: ${t.last_error ?? "interrupted"}`).join(" · ") || null;

  try {
    if (pending.length) {
      const times = [
        ...(retrying.length ? [Date.now() + backoffMinutes(attempt) * 60_000] : []),
        ...waiting.map((t) => Math.max(Date.now(), t.due ? new Date(t.due).getTime() : Date.now())),
      ];
      await q(
        `UPDATE posts SET status='scheduled', attempts=$2, last_error=$3, next_attempt_at=$4, updated_at=now()
         WHERE id=$1 AND status='publishing'`,
        [post.id, retrying.length ? attempt : post.attempts, summary, new Date(Math.min(...times))],
      );
      return;
    }
    if (failed.length) {
      await q(`UPDATE posts SET status='failed', attempts=$2, last_error=$3, next_attempt_at=NULL, updated_at=now() WHERE id=$1 AND status='publishing'`, [post.id, attempt, summary]);
    } else {
      await q(
        `UPDATE posts SET status='published', published_at=now(), attempts=$2, last_error=NULL, next_attempt_at=NULL, updated_at=now() WHERE id=$1 AND status='publishing'`,
        [post.id, attempt],
      );
    }
  } catch (err) {
    log.error("Couldn't save the post's publishing result", { postId: post.id, error: errMsg(err) });
    return;
  }

  const where = names(done.map((t) => t.platform));
  if (failed.length) {
    const body = done.length
      ? `"${post.title}" went out on ${where}, but not on ${names(failed.map((t) => t.platform))}: ${summary}`
      : `"${post.title}" couldn't be published: ${summary}`;
    await notify([post.created_by, post.approved_by], {
      kind: "post.failed",
      bot: fromBots ? "posting" : null,
      level: "bad",
      title: fromBots ? BOT_NAMES.posting : done.length ? "A post partly failed" : "A post failed to publish",
      body,
      link: `/posts/${post.id}`,
    });
    await postingActivity("bad", body);
    return;
  }
  const testNote = env.PUBLISH_DRY_RUN ? " (Test mode: nothing was sent)" : "";
  await postingActivity("good", `Posted "${post.title}" on ${where}${testNote}.`);
  await notify([post.created_by, post.approved_by], {
    kind: "post.published",
    bot: fromBots ? "posting" : null,
    level: "good",
    title: fromBots ? BOT_NAMES.posting : "Post published",
    body: env.PUBLISH_DRY_RUN ? `"${post.title}" was marked published on ${where} (Test mode: nothing was sent).` : `"${post.title}" is live on ${where}.`,
    link: `/posts/${post.id}`,
  });
}

/** The Posting Bot's line in the bots' activity feed. Never throws: the post's outcome is already saved. */
async function postingActivity(level: "good" | "bad", message: string) {
  try {
    await q("INSERT INTO bot_activity (bot, level, message) VALUES ('posting',$1,$2)", [level, message.slice(0, 500)]);
  } catch (err) {
    log.warn("Couldn't write the Posting Bot's activity", { error: errMsg(err) });
  }
}

/**
 * Today is a no-post date: posts due now go back to approved (unscheduled) instead of going out, unless someone who can
 * approve allowed that post on this day (an allowance covers the day it was given for only: a retry past midnight, or
 * a platform's own time on another no-post date, is held). Their authors and approvers are told, to pick a new time.
 */
async function holdBlackoutPosts() {
  const blackout = await blackoutOn(phDayOf(Date.now()));
  if (!blackout) return;
  // Its people are told below, so the approval-deadline check doesn't also send "won't go out on time" for it.
  const held = await q<{ id: number; title: string; created_by: number | null; approved_by: number | null }>(
    `UPDATE posts SET status='approved', next_attempt_at=NULL, last_error=$1, deadline_reminded_at=now(), deadline_missed_at=now(), updated_at=now()
     WHERE status='scheduled' AND NOT (blackout_ok AND blackout_ok_day = (now() AT TIME ZONE 'Asia/Manila')::date)
       AND next_attempt_at <= now() RETURNING id, title, created_by, approved_by`,
    [`Held: today is a no-post date (${blackout.title}). Schedule it again for another day.`],
  );
  for (const p of held) {
    await q("INSERT INTO post_reviews (post_id, user_id, decision, comment) VALUES ($1, NULL, 'unscheduled', $2)", [p.id, `Held: no-post date (${blackout.title}).`]);
    await notify([p.created_by, p.approved_by], {
      kind: "post.held",
      level: "warn",
      title: "A post was held",
      body: `"${p.title}" was due today, but today is a no-post date (${blackout.title}). It's approved and waiting for a new time.`,
      link: `/posts/${p.id}`,
    });
  }
  if (held.length) log.info("Posts held for a no-post date", { count: held.length, date: blackout.title });
}

let running = false;
/** Set when the server is stopping: no new post is started; the one in progress finishes. */
let stopRequested = false;

/** Stops starting new posts and waits (up to maxMs) for the one being sent to finish, so it isn't cut off mid-send. */
export async function stopPublisher(maxMs: number): Promise<boolean> {
  stopRequested = true;
  const until = Date.now() + maxMs;
  while (running && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
  return !running;
}
/** Any fixed number: the database lock that lets only one server copy publish at a time. */
const PUBLISHER_LOCK_KEY = 727_402_311;

/**
 * Claims due posts atomically and publishes them. Only one server copy runs this at a time (a database lock), so
 * one copy's stale sweep can never take a long upload another copy is still sending.
 */
export async function publishDuePosts() {
  if (running) return;
  running = true;
  const lock = await pool.connect().catch((err) => {
    log.error("Publisher couldn't reach the database", { error: errMsg(err) });
    return null;
  });
  if (!lock) {
    running = false;
    return;
  }
  let locked = false;
  try {
    locked = (await lock.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [PUBLISHER_LOCK_KEY])).rows[0]?.ok === true;
    if (!locked) return;
    // A post left in 'publishing' means the server stopped mid-request. We can't know if the platform
    // received it, so it's marked failed for a person to check rather than risk a duplicate post.
    // (Long video uploads keep updated_at fresh while they run.)
    const stale = await q(
      `UPDATE posts SET status='failed', last_error='Publishing was interrupted. Check each platform before retrying, to avoid a duplicate.', updated_at=now()
       WHERE status='publishing' AND updated_at < now() - interval '30 minutes' RETURNING id`,
    );
    // The platform that was mid-send may have received it: "uncertain", so Try again skips it until someone checks.
    if (stale.length)
      await q(
        `UPDATE post_targets SET status='failed', last_error='Interrupted while posting. Check this platform before retrying, to avoid a duplicate.', uncertain=true, updated_at=now()
         WHERE status='publishing' AND post_id = ANY($1::int[])`,
        [stale.map((r) => r.id)],
      );
    // Publishing paused (a recall, a crisis): nothing goes out. Due posts stay scheduled until someone resumes.
    if ((await getPause()).paused) return;
    await holdBlackoutPosts();
    // Past their end date: never claimed (the scheduling job cancels or takes them down).
    const due = await q(
      `UPDATE posts SET status='publishing', updated_at=now()
       WHERE id IN (SELECT id FROM posts WHERE status='scheduled' AND approved_by IS NOT NULL AND next_attempt_at <= now()
                      AND (expires_at IS NULL OR expires_at > now())
                    ORDER BY next_attempt_at LIMIT 5 FOR UPDATE SKIP LOCKED)
       RETURNING *`,
    );
    // Posts wait their turn in this batch: keep them all fresh so the stale sweep never takes one that is only queued.
    const ids = due.map((p) => p.id as number);
    const putBack = (from: number) =>
      q("UPDATE posts SET status='scheduled', updated_at=now() WHERE id = ANY($1::int[]) AND status='publishing'", [ids.slice(from)]).catch((err) =>
        log.error("Couldn't put waiting posts back; they'll be checked after 30 minutes", { error: errMsg(err) }),
      );
    for (const [i, post] of due.entries()) {
      // Paused (or the server is stopping) while earlier posts in this batch went out: the rest go back to scheduled.
      // If the pause switch can't be read, nothing more goes out this round (it may be on).
      const paused = stopRequested || (await getPause().then((x) => x.paused).catch(() => true));
      if (paused) {
        await putBack(i);
        log.warn("Publishing paused: posts not started yet were put back", { count: ids.length - i });
        break;
      }
      let started = false;
      try {
        await q("UPDATE posts SET updated_at=now() WHERE id = ANY($1::int[]) AND status='publishing'", [ids.slice(i)]);
        started = true;
        await publishOne(post);
      } catch (err) {
        // One post's trouble (a database blip, say) doesn't hold up the rest of the batch. A post that never started
        // goes back to scheduled; one that did stays for the 30-minute check, since a platform may have it.
        log.error("Publishing a post failed; going on with the rest", { postId: post.id, error: errMsg(err) });
        if (!started) await putBack(i).then(() => undefined);
        if (!started) break;
      }
    }
  } catch (err) {
    log.error("Publisher tick failed", { error: errMsg(err) });
  } finally {
    if (locked) await lock.query("SELECT pg_advisory_unlock($1)", [PUBLISHER_LOCK_KEY]).catch(() => undefined);
    lock.release();
    running = false;
  }
}

export async function nextDue() {
  return one("SELECT min(next_attempt_at) AS at FROM posts WHERE status='scheduled'");
}
