import { env } from "../config/env.js";
import { encrypt, safeDecrypt } from "../lib/crypto.js";
import { one, pool, q, type Row } from "../lib/db.js";
import { HttpError, notFound } from "../lib/http.js";
import { errMsg, log } from "../lib/logger.js";
import { getMetaPage } from "../lib/settings.js";
import { autoAnswer } from "./commentRules.js";
import { classifyInquiry } from "./guardrails.js";
import { systemText } from "./leads.js";
import { graph, MetaError } from "./meta.js";
import { notify, usersWithPerm } from "./notifications.js";
import { ctxFor, getCreds } from "./platforms/core.js";
import { youtube, youtubeChannelId, youtubeComments, youtubeHide, youtubeReply } from "./platforms/youtube.js";

// Comments on the Facebook Page's posts and the linked Instagram account's posts, gathered in one inbox.
// Comments arrive by webhook (Page "feed", Instagram "comments") and by a regular check of recent posts, so the inbox
// also fills when the webhook isn't set up. The team can answer in public, answer privately (Meta's "private reply":
// one direct message per comment, within 7 days, which the person can answer to start the inquiry assistant),
// hide the comment, or mark it done.

export type CommentPlatform = "facebook" | "instagram" | "youtube";

export interface IncomingComment {
  platform: CommentPlatform;
  externalId: string;
  postId?: string | null;
  postUrl?: string | null;
  parentId?: string | null;
  authorId?: string | null;
  authorName?: string | null;
  text: string;
  at?: Date;
}

/** Questions and buying words. A hint for the team, not a decision: they see every comment. */
const INQUIRY_HINT =
  /\?|\b(price|prices|cost|how much|hm|magkano|presyo|available|availability|in stock|stock|buy|order|ship|shipping|deliver\w*|send|dm|pm|inbox|contact|interested|need|want|where|do you (have|sell|ship)|can i (get|buy|order))\b/i;

export function looksLikeInquiry(text: string): boolean {
  const c = classifyInquiry(text);
  return INQUIRY_HINT.test(text) || c.matched.length > 0;
}

/** Our own account's id on each platform, so our own comments and replies are never put in the inbox. */
async function ownIds(): Promise<{ pageId: string; igId: string }> {
  const page = await getMetaPage();
  const ig = await getCreds("instagram").catch(() => ({}) as Record<string, string>);
  return { pageId: page.pageId ?? "", igId: ig.igUserId ?? "" };
}

/** Adds a comment (once; an edited comment updates its text). Returns true when it's new. */
export async function ingestComment(c: IncomingComment, opts: { notifyIfInquiry: boolean }): Promise<boolean> {
  const text = c.text.trim();
  if (!text) return false;
  const own = await ownIds();
  if (c.authorId && (c.authorId === own.pageId || c.authorId === own.igId)) return false;
  // Deleted on the platform already (the deletion may arrive before the comment itself): its text is never saved.
  if (await one("SELECT 1 FROM social_comment_removals WHERE platform=$1 AND external_id=$2", [c.platform, c.externalId])) return false;
  const cls = classifyInquiry(text);
  const inquiry = looksLikeInquiry(text);
  const at = c.at && !Number.isNaN(c.at.getTime()) ? c.at : new Date();
  // Already saved with the same text (and its post link): nothing to write. Compared as text, since each encryption
  // of the same words comes out different.
  const have = await one<{ body_enc: string | null; post_url: string | null }>("SELECT body_enc, post_url FROM social_comments WHERE platform=$1 AND external_id=$2", [
    c.platform,
    c.externalId,
  ]);
  if (have && have.post_url && safeDecrypt(have.body_enc) === text.slice(0, 5000)) return false;
  const row = await one<{ id: number; inserted: boolean }>(
    `INSERT INTO social_comments (platform, external_id, post_external_id, post_url, parent_external_id, author_id, author_name_enc, body_enc,
       is_inquiry, needs_review, review_reasons, commented_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (platform, external_id) DO UPDATE SET body_enc=EXCLUDED.body_enc,
       is_inquiry = social_comments.is_inquiry OR EXCLUDED.is_inquiry,
       needs_review = social_comments.needs_review OR EXCLUDED.needs_review,
       review_reasons = ARRAY(SELECT DISTINCT unnest(social_comments.review_reasons || EXCLUDED.review_reasons)),
       post_url = COALESCE(social_comments.post_url, EXCLUDED.post_url)
     WHERE (social_comments.body_enc IS DISTINCT FROM EXCLUDED.body_enc OR social_comments.post_url IS NULL)
       AND social_comments.removed_at IS NULL -- deleted on the platform: a late copy doesn't bring the text back
     RETURNING id, (xmax = 0) AS inserted`,
    [
      c.platform,
      c.externalId,
      c.postId ?? null,
      c.postUrl ?? null,
      c.parentId ?? null,
      c.authorId ?? null,
      c.authorName ? encrypt(c.authorName.slice(0, 200)) : null,
      encrypt(text.slice(0, 5000)),
      inquiry,
      cls.needsReview,
      cls.reviewReasons,
      at,
    ],
  );
  const isNew = !!row?.inserted;
  // Automatic answers (Comments → Auto-replies): a matching rule answers fresh comments straight away.
  if (isNew && row) await autoAnswer({ id: row.id, platform: c.platform, text, authorName: c.authorName, needsReview: cls.needsReview, at }, { publicReply, privateReply });
  // Only fresh ones: the first check of old posts shouldn't flood everyone with notifications.
  if (isNew && inquiry && opts.notifyIfInquiry && Date.now() - at.getTime() < 2 * 86_400_000) {
    const who = await usersWithPerm("leads.reply");
    // No personal details in the notification: just where to look.
    await notify(who, {
      kind: "comment.inquiry",
      title: `A comment on ${c.platform === "instagram" ? "Instagram" : c.platform === "youtube" ? "YouTube" : "Facebook"} looks like a question`,
      body: cls.needsReview ? "It mentions prescriptions, medical, regulatory or availability topics: the pharmaceutical team should answer." : "Answer it from the Comments inbox.",
      // Straight to the tab it's in.
      link: cls.needsReview ? "/comments?show=review" : "/comments",
      level: cls.needsReview ? "warn" : "info",
    });
  }
  return isNew;
}

// ---------------------------------------------------------------- checking recent posts

interface FbComment {
  id: string;
  message?: string;
  created_time?: string;
  from?: { id: string; name?: string };
  parent?: { id: string };
}
interface IgComment {
  id: string;
  text?: string;
  timestamp?: string;
  username?: string;
  from?: { id: string; username?: string };
  replies?: { data?: IgComment[] };
}

let syncing: Promise<{ added: number; errors: string[] }> | null = null;

/** Reads the comments on the latest 25 posts on each platform. Safe to run often: known comments are skipped. */
export function syncComments(): Promise<{ added: number; errors: string[] }> {
  syncing ??= doSync().finally(() => {
    syncing = null;
  });
  return syncing;
}

async function doSync() {
  const page = await getMetaPage();
  const errors: string[] = [];
  let added = 0;
  // Without a Facebook Page, Facebook and Instagram are skipped (YouTube is checked on its own).
  const fbOk = !!(page.pageId && page.token);
  if (fbOk) try {
    const r = await graph<{ data?: { id: string; permalink_url?: string; comments?: { data?: FbComment[] } }[] }>(`${page.pageId}/feed`, {
      token: page.token,
      params: { limit: 25, fields: "id,permalink_url,comments.filter(stream).order(reverse_chronological).limit(50){id,message,created_time,from,parent{id}}" },
    });
    for (const post of r.data ?? []) {
      for (const cm of post.comments?.data ?? []) {
        const isNew = await ingestComment(
          {
            platform: "facebook",
            externalId: cm.id,
            postId: post.id,
            postUrl: post.permalink_url ?? null,
            parentId: cm.parent?.id ?? null,
            authorId: cm.from?.id ?? null,
            authorName: cm.from?.name ?? null,
            text: cm.message ?? "",
            at: cm.created_time ? new Date(cm.created_time) : undefined,
          },
          { notifyIfInquiry: true },
        );
        if (isNew) added++;
      }
    }
  } catch (err) {
    errors.push(`Facebook: ${errMsg(err)}`);
  }

  const ig = await getCreds("instagram").catch(() => ({}) as Record<string, string>);
  if (fbOk && ig.igUserId) {
    try {
      const token = ig.accessToken || page.token;
      const r = await graph<{ data?: { id: string; permalink?: string; comments?: { data?: IgComment[] } }[] }>(`${ig.igUserId}/media`, {
        token,
        params: { limit: 25, fields: "id,permalink,comments.limit(50){id,text,timestamp,username,from,replies{id,text,timestamp,username,from}}" },
      });
      for (const media of r.data ?? []) {
        for (const cm of media.comments?.data ?? []) {
          for (const [c, parent] of [[cm, null] as const, ...(cm.replies?.data ?? []).map((rep) => [rep, cm.id] as const)]) {
            const isNew = await ingestComment(
              {
                platform: "instagram",
                externalId: c.id,
                postId: media.id,
                postUrl: media.permalink ?? null,
                parentId: parent,
                authorId: c.from?.id ?? null,
                authorName: c.from?.username ?? c.username ?? null,
                text: c.text ?? "",
                at: c.timestamp ? new Date(c.timestamp) : undefined,
              },
              { notifyIfInquiry: true },
            );
            if (isNew) added++;
          }
        }
      }
    } catch (err) {
      errors.push(`Instagram: ${errMsg(err)}`);
    }
  }
  // YouTube: comments on the channel's videos (answer in public or hold for review; YouTube has no private replies).
  const yt = await getCreds("youtube").catch(() => ({}) as Record<string, string>);
  if (await youtube.configured(yt)) {
    try {
      const ctx = ctxFor("youtube", yt);
      const own = await youtubeChannelId(ctx);
      for (const cm of await youtubeComments(ctx)) {
        if (own && cm.authorId === own) continue;
        const isNew = await ingestComment(
          {
            platform: "youtube",
            externalId: cm.id,
            postId: cm.videoId,
            postUrl: cm.videoId ? `https://www.youtube.com/watch?v=${cm.videoId}&lc=${cm.id}` : null,
            parentId: cm.parentId,
            authorId: cm.authorId,
            authorName: cm.authorName,
            text: cm.text,
            at: new Date(cm.at),
          },
          { notifyIfInquiry: true },
        );
        if (isNew) added++;
      }
    } catch (err) {
      errors.push(`YouTube: ${errMsg(err)}`);
    }
  }

  if (errors.length) log.warn("Comment check had problems", { errors });
  return { added, errors };
}

/** The Instagram post's address, for comments that came by webhook (which only gives the post's id). */
export async function instagramPermalink(mediaId: string): Promise<string | null> {
  try {
    const page = await getMetaPage();
    const ig = await getCreds("instagram");
    const token = ig.accessToken || page.token;
    if (!token) return null;
    return (await graph<{ permalink?: string }>(mediaId, { token, params: { fields: "permalink" } })).permalink ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- answering

export async function getComment(id: number): Promise<Row> {
  const row = await one("SELECT * FROM social_comments WHERE id=$1", [id]);
  if (!row) throw notFound("Comment");
  return row;
}

async function tokenFor(platform: CommentPlatform): Promise<{ pageId: string; token: string }> {
  const page = await getMetaPage();
  if (!page.pageId || !page.token) throw new HttpError(409, "No Facebook Page is connected. Add it in Settings → Facebook connection.");
  if (platform === "instagram") {
    const ig = await getCreds("instagram");
    return { pageId: page.pageId, token: ig.accessToken || page.token };
  }
  return { pageId: page.pageId, token: page.token };
}

/** Meta's refusal, shown to the person who pressed the button. */
const metaFail = (err: unknown) => (err instanceof MetaError ? new HttpError(502, err.message) : err instanceof Error ? err : new Error(String(err)));

const PRIVATE_REPLY_DAYS = 7;

/**
 * One reply at a time per comment (a database lock, so it holds across server copies too): a double click or two
 * people pressing at once can't post the same reply twice. The second gets a clear "already being answered".
 */
async function oneAtATime<T>(id: number, fn: () => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    const got = (await c.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(727403, $1) AS ok", [id])).rows[0]?.ok;
    if (!got) throw new HttpError(409, "Someone is answering this comment right now. Reload in a moment to see their reply.");
    try {
      return await fn();
    } finally {
      await c.query("SELECT pg_advisory_unlock(727403, $1)", [id]).catch(() => undefined);
    }
  } finally {
    c.release();
  }
}

/**
 * Sends the approved "private reply" message to the commenter's inbox. Meta allows one per comment, within 7 days.
 * When the person answers it, the inquiry assistant takes over (with the usual consent question).
 */
export async function privateReply(id: number, userId: number | null): Promise<{ dryRun: boolean; text: string }> {
  return oneAtATime(id, () => privateReplyNow(id, userId));
}

/** A comment deleted on the platform can't be answered, hidden or put back in the inbox. */
function assertNotRemoved(c: Row) {
  if (c.removed_at) throw new HttpError(409, "This comment was deleted by the person who wrote it, so it can't be answered or reopened.");
}

async function privateReplyNow(id: number, userId: number | null): Promise<{ dryRun: boolean; text: string }> {
  const c = await getComment(id);
  assertNotRemoved(c);
  if (c.platform === "youtube") throw new HttpError(400, "YouTube has no private messages. Answer in public instead.");
  if (c.private_reply_at) throw new HttpError(409, "A private reply was already sent for this comment. Meta allows only one.");
  if (Date.now() - new Date(c.commented_at).getTime() > PRIVATE_REPLY_DAYS * 86_400_000)
    throw new HttpError(409, "This comment is more than 7 days old, so Meta won't allow a private reply. Answer in public instead.");
  const { text } = await systemText("comment.private_reply", null);
  if (!env.MESSENGER_DRY_RUN) {
    const { pageId, token } = await tokenFor(c.platform);
    try {
      await graph(`${pageId}/messages`, { method: "POST", token, body: { recipient: { comment_id: c.external_id }, message: { text: text.slice(0, 1000) } } });
    } catch (err) {
      await q("UPDATE social_comments SET error=$2 WHERE id=$1", [id, errMsg(err)]);
      throw metaFail(err);
    }
  }
  await q(
    "UPDATE social_comments SET private_reply_at=now(), status='replied', handled_by=$2, handled_at=now(), error=NULL WHERE id=$1",
    [id, userId],
  );
  return { dryRun: env.MESSENGER_DRY_RUN, text };
}

/** Answers under the comment, in public. */
export async function publicReply(id: number, text: string, userId: number | null): Promise<{ dryRun: boolean }> {
  return oneAtATime(id, () => publicReplyNow(id, text, userId));
}
async function publicReplyNow(id: number, text: string, userId: number | null): Promise<{ dryRun: boolean }> {
  const c = await getComment(id);
  assertNotRemoved(c);
  const body = text.trim();
  if (!body) throw new HttpError(400, "Write a reply first.");
  // Answered seconds ago (the other click of a double click, or a colleague): not posted twice.
  if (c.public_reply_at && Date.now() - new Date(c.public_reply_at).getTime() < 60_000)
    throw new HttpError(409, "This comment was answered a moment ago. Reload to see the reply.");
  if (!env.MESSENGER_DRY_RUN && c.platform === "youtube") {
    try {
      // Replies go under the thread's top comment.
      await youtubeReply(ctxFor("youtube", await getCreds("youtube")), c.parent_external_id ?? c.external_id, body);
    } catch (err) {
      await q("UPDATE social_comments SET error=$2 WHERE id=$1", [id, errMsg(err)]);
      throw new HttpError(502, errMsg(err));
    }
  } else if (!env.MESSENGER_DRY_RUN) {
    const { token } = await tokenFor(c.platform);
    try {
      // Facebook: a comment under the comment. Instagram: a reply to the comment.
      await graph(c.platform === "instagram" ? `${c.external_id}/replies` : `${c.external_id}/comments`, { method: "POST", token, body: { message: body.slice(0, 2000) } });
    } catch (err) {
      await q("UPDATE social_comments SET error=$2 WHERE id=$1", [id, errMsg(err)]);
      throw metaFail(err);
    }
  }
  await q("UPDATE social_comments SET public_reply_at=now(), status='replied', handled_by=$2, handled_at=now(), error=NULL WHERE id=$1", [id, userId]);
  return { dryRun: env.MESSENGER_DRY_RUN };
}

/** Hides the comment from everyone except the person who wrote it (and their friends, on Facebook). */
export async function hideComment(id: number, userId: number): Promise<{ dryRun: boolean }> {
  const c = await getComment(id);
  assertNotRemoved(c);
  if (!env.MESSENGER_DRY_RUN && c.platform === "youtube") {
    try {
      await youtubeHide(ctxFor("youtube", await getCreds("youtube")), c.external_id);
    } catch (err) {
      await q("UPDATE social_comments SET error=$2 WHERE id=$1", [id, errMsg(err)]);
      throw new HttpError(502, errMsg(err));
    }
  } else if (!env.MESSENGER_DRY_RUN) {
    const { token } = await tokenFor(c.platform);
    try {
      await graph(c.external_id, { method: "POST", token, body: c.platform === "instagram" ? { hide: true } : { is_hidden: true } });
    } catch (err) {
      await q("UPDATE social_comments SET error=$2 WHERE id=$1", [id, errMsg(err)]);
      throw metaFail(err);
    }
  }
  await q("UPDATE social_comments SET status='hidden', handled_by=$2, handled_at=now(), error=NULL, hidden_event_at=now() WHERE id=$1", [id, userId]);
  return { dryRun: env.MESSENGER_DRY_RUN };
}

/**
 * The comment was deleted on Facebook or Instagram: its words and the author's name aren't kept (they may be about
 * someone's health), and it leaves the open inbox. Returns true when a stored comment was changed.
 */
export async function markCommentRemoved(platform: CommentPlatform, externalId: string): Promise<boolean> {
  // Remembered even if the comment isn't stored yet (a retried "add" can arrive after the "remove"). Kept 30 days,
  // well past Meta's retry window.
  await q("INSERT INTO social_comment_removals (platform, external_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [platform, externalId]);
  await q("DELETE FROM social_comment_removals WHERE removed_at < now() - interval '30 days'").catch(() => undefined);
  const r = await q(
    `UPDATE social_comments SET body_enc=NULL, author_name_enc=NULL, author_id=NULL, removed_at=now(),
       status=CASE WHEN status='open' THEN 'dismissed' ELSE status END, auto_note='Deleted on ' || $3 || '; its text was removed from here too.'
     WHERE platform=$1 AND external_id=$2 AND removed_at IS NULL RETURNING id`,
    [platform, externalId, platform === "instagram" ? "Instagram" : "Facebook"],
  );
  return r.length > 0;
}

/**
 * Hidden on Facebook itself (by someone in Meta Business Suite): it leaves the open inbox as hidden. `at` is when it
 * happened: a hide older than the last hide/unhide applied (a retried delivery) is ignored. The time is recorded
 * even when the status doesn't change, so an older event arriving later can't undo it.
 */
export async function markCommentHidden(platform: CommentPlatform, externalId: string, at: Date = new Date()): Promise<void> {
  await q(
    `UPDATE social_comments SET hidden_event_at=$3,
       status=CASE WHEN status='open' THEN 'hidden' ELSE status END,
       handled_at=CASE WHEN status='open' THEN COALESCE(handled_at, now()) ELSE handled_at END
     WHERE platform=$1 AND external_id=$2 AND (hidden_event_at IS NULL OR hidden_event_at <= $3)`,
    [platform, externalId, at],
  );
}

/** Unhidden on Facebook itself: back in the open inbox (unless it was answered or deleted meanwhile, or hidden again later). */
export async function markCommentUnhidden(platform: CommentPlatform, externalId: string, at: Date = new Date()): Promise<void> {
  await q(
    `UPDATE social_comments SET hidden_event_at=$3,
       status=CASE WHEN status='hidden' AND removed_at IS NULL THEN 'open' ELSE status END,
       handled_by=CASE WHEN status='hidden' AND removed_at IS NULL THEN NULL ELSE handled_by END,
       handled_at=CASE WHEN status='hidden' AND removed_at IS NULL THEN NULL ELSE handled_at END
     WHERE platform=$1 AND external_id=$2 AND (hidden_event_at IS NULL OR hidden_event_at <= $3)`,
    [platform, externalId, at],
  );
}

export async function setCommentStatus(id: number, status: "open" | "dismissed", userId: number) {
  const c = await getComment(id);
  if (status === "open") assertNotRemoved(c);
  await q(
    "UPDATE social_comments SET status=$2, handled_by=CASE WHEN $2='open' THEN NULL ELSE $3 END, handled_at=CASE WHEN $2='open' THEN NULL ELSE now() END WHERE id=$1",
    [id, status, userId],
  );
}
