import { createHash } from "node:crypto";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { env } from "../config/env.js";
import { errMsg, log } from "../lib/logger.js";
import { one, q } from "../lib/db.js";
import { encrypt, safeDecrypt } from "../lib/crypto.js";
import { getMetaPage } from "../lib/settings.js";
import { verifyWebhookSignature } from "../services/meta.js";
import { handleInbound, type ChatChannel, type InboundEvent } from "../services/bot.js";
import { ingestComment, instagramPermalink, markCommentHidden, markCommentRemoved, markCommentUnhidden } from "../services/comments.js";
import { getCreds } from "../services/platforms/core.js";

// Meta webhook: Messenger and Instagram direct messages, and comments on the Page's and Instagram account's posts.
// Mounted with express.raw() so the signature can be checked against the exact bytes.
export const metaWebhookRouter = Router();

metaWebhookRouter.get("/", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && env.META_VERIFY_TOKEN && token === env.META_VERIFY_TOKEN) {
    res.status(200).type("text/plain").send(String(challenge ?? ""));
    return;
  }
  res.sendStatus(403);
});

interface MessagingEvent {
  sender?: { id: string };
  recipient?: { id: string };
  timestamp?: number;
  message?: { mid?: string; text?: string; is_echo?: boolean; quick_reply?: { payload: string }; attachments?: unknown[] };
  postback?: { mid?: string; title?: string; payload?: string };
}

/**
 * Postbacks don't always carry a message id. Meta retries a webhook delivery with the same sender, timestamp and
 * payload, so a hash of those gives a stable id that deduplicates retries.
 */
function eventId(ev: MessagingEvent, psid: string): string | null {
  const mid = ev.message?.mid ?? ev.postback?.mid;
  if (mid) return mid;
  if (!ev.postback) return null;
  const h = createHash("sha256")
    .update(`${psid}|${ev.timestamp ?? ""}|${ev.postback.payload ?? ""}|${ev.postback.title ?? ""}`)
    .digest("hex")
    .slice(0, 32);
  return `pb_${h}`;
}

// Meta sends at most a few hundred deliveries a minute for one Page; anything above that per address is noise.
const webhookLimiter = rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: false, legacyHeaders: false });
// Bad signatures are logged once a minute with a count, so junk requests can't flood the log.
let badSigs = 0;
let badSigLoggedAt = 0;

metaWebhookRouter.post("/", webhookLimiter, (req, res) => {
  const raw = req.body as Buffer;
  if (!Buffer.isBuffer(raw) || !verifyWebhookSignature(raw, req.header("x-hub-signature-256"))) {
    badSigs++;
    if (Date.now() - badSigLoggedAt > 60_000) {
      log.warn("Rejected webhook deliveries with a bad or missing signature", { count: badSigs });
      badSigs = 0;
      badSigLoggedAt = Date.now();
    }
    res.sendStatus(401);
    return;
  }
  // Saved first, then answered quickly (Meta retries if we take too long), then handled. If the server stops before it's
  // handled, the background job picks it up again (processWebhookInbox), so no message is lost.
  const text = raw.toString("utf8");
  const receivedAt = new Date();
  void (async () => {
    let inboxId: number | null = null;
    try {
      // Encrypted like every other message body: it can hold what a patient wrote.
      inboxId = (await one<{ id: number }>("INSERT INTO webhook_inbox (body) VALUES ($1) RETURNING id", [encrypt(text)]))?.id ?? null;
    } catch (err) {
      log.error("Couldn't save a webhook delivery; handling it straight away", { error: errMsg(err) });
    }
    res.sendStatus(200);
    await handleDelivery(text, inboxId, receivedAt);
  })();
});

/** How long a failed delivery waits before its next try (after 1, 2, 3… failures): 2 min, then 5, 15, 30, 60, 120, 240. */
const RETRY_MINUTES = [2, 5, 15, 30, 60, 120, 240];
const MAX_TRIES = RETRY_MINUTES.length + 1;

/** Handles one saved delivery and marks it done (or records why it failed, and when to try again). */
async function handleDelivery(text: string, inboxId: number | null, receivedAt: Date) {
  try {
    // While this runs, the retry job leaves it alone (a slow Graph call or a long queue mustn't mean two copies).
    if (inboxId) await q("UPDATE webhook_inbox SET attempts=attempts+1, next_try_at=now() + interval '15 minutes' WHERE id=$1", [inboxId]);
    await processWebhook(text, receivedAt);
    // Handled: the copy isn't needed any more (the message itself is kept, encrypted, with the inquiry).
    if (inboxId) await q("DELETE FROM webhook_inbox WHERE id=$1", [inboxId]);
  } catch (err) {
    log.error("Webhook processing failed", { error: errMsg(err) });
    if (inboxId)
      await q(
        `UPDATE webhook_inbox SET error=$2,
           next_try_at = now() + (($3::int[])[LEAST(attempts, array_length($3::int[], 1))] || ' minutes')::interval WHERE id=$1`,
        [inboxId, errMsg(err).slice(0, 500), RETRY_MINUTES],
      ).catch(() => undefined);
  }
}

/** Background job: deliveries not handled yet (the server restarted, or it failed) are tried again, with growing waits. */
/** One run at a time: a slow run must not overlap the next one (it would take the same deliveries again). */
let inboxRunning = false;

export async function processWebhookInbox() {
  if (inboxRunning) return;
  inboxRunning = true;
  try {
    await processInboxOnce();
  } finally {
    inboxRunning = false;
  }
}

async function processInboxOnce() {
  // Gave up (about 8 hours of tries) or left from before: not kept, so a message never lingers outside its inquiry.
  const dropped = await q("DELETE FROM webhook_inbox WHERE attempts >= $1 OR processed_at IS NOT NULL OR received_at < now() - interval '1 day' RETURNING id", [MAX_TRIES]);
  if (dropped.length) log.warn("Webhook deliveries dropped after failing repeatedly", { count: dropped.length });
  // Claimed as they're picked (next try pushed back), so two servers or two runs never take the same one.
  const rows = await q<{ id: number; body: string; received_at: Date }>(
    `UPDATE webhook_inbox SET next_try_at = now() + interval '15 minutes'
     WHERE id IN (SELECT id FROM webhook_inbox WHERE processed_at IS NULL AND attempts < $1 AND next_try_at <= now() ORDER BY id LIMIT 20 FOR UPDATE SKIP LOCKED)
     RETURNING id, body, received_at`,
    [MAX_TRIES],
  );
  for (const r of rows.sort((a, b) => Number(a.id) - Number(b.id))) {
    const text = safeDecrypt(r.body) ?? (r.body.startsWith("{") ? r.body : null);
    if (text === null) {
      await q("DELETE FROM webhook_inbox WHERE id=$1", [r.id]);
      continue;
    }
    await handleDelivery(text, r.id, new Date(r.received_at));
  }
}

async function processWebhook(text: string, receivedAt: Date) {
  let body: { object?: string; entry?: { id?: string; time?: number; messaging?: MessagingEvent[]; changes?: Change[] }[] };
  try {
    body = JSON.parse(text);
  } catch {
    return;
  }
  // "page": Messenger and Page comments. "instagram": Instagram direct messages and comments (the linked account).
  if (body.object !== "page" && body.object !== "instagram") return;
  const channel: ChatChannel = body.object === "instagram" ? "instagram" : "messenger";
  await (async () => {
    const page = await getMetaPage();
    if (!page.pageId && !env.MESSENGER_DRY_RUN) {
      log.warn("Ignored webhook: no Facebook Page is connected");
      return;
    }
    // Only events for our own Page or Instagram account (the app may be subscribed to others).
    const ownId = channel === "instagram" ? ((await getCreds("instagram")).igUserId ?? "") : page.pageId;
    const events: InboundEvent[] = [];
    let commentFailed: unknown = null;
    for (const entry of body.entry ?? []) {
      if (ownId && entry.id !== ownId) {
        log.warn("Ignored webhook entry for another account", { object: body.object, entryId: entry.id });
        continue;
      }
      if (!ownId && channel === "instagram") {
        log.warn("Ignored Instagram webhook: no Instagram account is connected (Settings → Social accounts)");
        continue;
      }
      for (const ev of entry.messaging ?? []) {
        if (!ev.sender?.id || ev.message?.is_echo) continue;
        if (ownId && ev.recipient?.id && ev.recipient.id !== ownId) continue;
        if (ev.sender.id === ownId) continue;
        const text = ev.message?.text ?? ev.postback?.title ?? "";
        const payload = ev.message?.quick_reply?.payload ?? ev.postback?.payload ?? null;
        if (!text && !payload && !ev.message?.attachments) continue;
        events.push({ channel, psid: ev.sender.id, mid: eventId(ev, ev.sender.id), text, payload, timestamp: ev.timestamp ?? Date.now() });
      }
      // When the change happened (the entry's time, in seconds or milliseconds), else when the delivery came in:
      // a retried hide/unhide older than the last one applied is ignored.
      const t = typeof entry.time === "number" && entry.time > 0 ? new Date(entry.time < 1e12 ? entry.time * 1000 : entry.time) : receivedAt;
      for (const ch of entry.changes ?? []) {
        // A comment that couldn't be saved fails the delivery, so it's kept and tried again (saving is idempotent:
        // comments already saved are just updated).
        await handleCommentChange(channel, ch, t).catch((err) => {
          log.error("Couldn't save a comment from the webhook", { object: body.object, error: errMsg(err) });
          commentFailed ??= err;
        });
      }
    }
    // In order: handleInbound also queues per person, so one person's messages are never handled in parallel.
    events.sort((a, b) => a.timestamp - b.timestamp);
    // Every event is tried; if any couldn't be stored, the delivery fails so it's kept and tried again (the ones
    // already stored are skipped as duplicates then).
    let failed: unknown = null;
    for (const e of events) await handleInbound(e).catch((err) => (failed ??= err));
    if (failed) throw failed;
    if (commentFailed) throw commentFailed;
  })();
}

interface Change {
  field?: string;
  value?: {
    // Facebook Page "feed"
    item?: string;
    verb?: string;
    comment_id?: string;
    post_id?: string;
    parent_id?: string;
    message?: string;
    /** Sent with some hide/unhide changes instead of (or as well as) the verb. */
    is_hidden?: boolean;
    hidden?: boolean;
    created_time?: number | string;
    from?: { id?: string; name?: string; username?: string };
    // Instagram "comments"
    id?: string;
    text?: string;
    media?: { id?: string };
    timestamp?: number | string;
  };
}

/**
 * When a comment was written: its own time from the payload (Unix seconds or milliseconds, or an ISO string) when
 * Meta sends one, else the webhook entry's time.
 */
function commentTime(raw: number | string | undefined, fallback: Date): Date {
  if (raw == null || raw === "") return fallback;
  const n = typeof raw === "number" ? raw : /^\d+$/.test(raw) ? Number(raw) : NaN;
  const d = Number.isFinite(n) ? new Date(n < 1e12 ? n * 1000 : n) : new Date(raw);
  return Number.isNaN(d.getTime()) ? fallback : d;
}

/**
 * A new or edited comment on one of our posts: into the comments inbox. A deleted one has its text and author removed
 * here too; one hidden on Facebook leaves the open inbox. Likes and shares are ignored.
 */
async function handleCommentChange(channel: ChatChannel, ch: Change, at: Date) {
  const v = ch.value;
  if (!v) return;
  if (channel === "messenger" && ch.field === "feed" && v.item === "comment" && v.comment_id && (v.verb === "remove" || v.verb === "delete")) {
    await markCommentRemoved("facebook", v.comment_id);
  } else if (channel === "messenger" && ch.field === "feed" && v.item === "comment" && v.comment_id && (v.verb === "hide" || (!v.verb && (v.is_hidden === true || v.hidden === true)))) {
    await markCommentHidden("facebook", v.comment_id, at);
  } else if (channel === "messenger" && ch.field === "feed" && v.item === "comment" && v.comment_id && (v.verb === "unhide" || (!v.verb && (v.is_hidden === false || v.hidden === false)))) {
    // Unhidden in Meta Business Suite: back in the open inbox.
    await markCommentUnhidden("facebook", v.comment_id, at);
  } else if (channel === "instagram" && ch.field === "comments" && v.id && (v.verb === "remove" || v.verb === "delete")) {
    // Instagram doesn't usually send deletions, but if it does they're handled the same way.
    await markCommentRemoved("instagram", v.id);
  } else if (channel === "messenger" && ch.field === "feed" && v.item === "comment" && (v.verb === "add" || v.verb === "edited") && v.comment_id) {
    const t = commentTime(v.created_time, at);
    // The parent is the post itself for a top-level comment.
    const parent = v.parent_id && v.parent_id !== v.post_id ? v.parent_id : null;
    await ingestComment(
      {
        platform: "facebook",
        externalId: v.comment_id,
        postId: v.post_id ?? null,
        postUrl: v.post_id ? `https://www.facebook.com/${v.post_id}` : null,
        parentId: parent,
        authorId: v.from?.id ?? null,
        authorName: v.from?.name ?? null,
        text: v.message ?? "",
        at: t,
      },
      { notifyIfInquiry: true },
    );
  } else if (channel === "instagram" && ch.field === "comments" && v.id) {
    await ingestComment(
      {
        platform: "instagram",
        externalId: v.id,
        postId: v.media?.id ?? null,
        postUrl: v.media?.id ? await instagramPermalink(v.media.id) : null,
        parentId: v.parent_id ?? null,
        authorId: v.from?.id ?? null,
        authorName: v.from?.username ?? null,
        text: v.text ?? "",
        // Instagram's comment change usually has no time of its own: the entry's time, not when this (possibly
        // retried, hours-late) delivery is processed, so the 7-day private-reply window starts at the right moment.
        at: commentTime(v.created_time ?? v.timestamp, at),
      },
      { notifyIfInquiry: true },
    );
  }
}
