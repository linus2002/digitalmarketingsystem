import { Router } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { one, q, tx } from "../lib/db.js";
import { badRequest, conflict, forbidden, HttpError, intParam, notFound, parse, patchOf } from "../lib/http.js";
import { audit } from "../lib/audit.js";
import { setSetting } from "../lib/settings.js";
import { requirePerm } from "../middleware/auth.js";
import { abortOnDisconnect, aiRateLimit, oneAtATime } from "../middleware/aiLimit.js";
import { mayDecide } from "../services/fourEyes.js";
import { aiStatus, cancelledError } from "../services/ai.js";
import {
  activity,
  aiRunOf,
  anyRuns,
  assertNotRunning,
  cancelRun,
  checkBatch,
  clearStaleRuns,
  closePendingRevisions,
  DEFAULT_SCHEDULE,
  getRules,
  getStyle,
  handOff,
  loadBatch,
  personContactsAfterEdit,
  plannedItems,
  postOutcomes,
  runState,
  scheduleBatch,
  scheduleOf,
  startRun,
  STYLE_MAX_CHARS,
  STYLE_MAX_SAMPLES,
  trainStyle,
  withRun,
  writeCaption,
} from "../services/bots.js";
import { listenStatus } from "../services/transcribe.js";
import { IDEAS_MAX, suggestIdeas } from "../services/ideas.js";
import { isTimeZone } from "../services/bots.js";
import { teamOverview } from "../services/teamReview.js";
import { batchPlatforms, PLATFORM_IDS } from "../services/platforms/index.js";

export const botsRouter = Router();

const view = requirePerm("content.generate");
const edit = requirePerm("content.generate", "posts.edit");
// Team rules and the trained style apply to everyone's captions, so only brand owners change them.
const brand = requirePerm("settings.brand");

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour time, like 09:00");

/** Limits for adding posts (well under the 1 MB request limit). */
const BRIEF_MAX = 3000;
const ITEMS_MAX = 100;

// ---------------------------------------------------------------- overview (the office)

const BATCH_LIST_SQL = `SELECT b.id, b.name, b.created_at, b.updated_at, b.checked_at, b.handed_off_at, b.run_state, b.run_cancel,
              count(i.id)::int AS items,
              count(i.id) FILTER (WHERE coalesce(i.caption,'') <> '')::int AS captioned,
              count(i.id) FILTER (WHERE i.scheduled_at IS NOT NULL)::int AS timed,
              count(i.id) FILTER (WHERE i.post_id IS NOT NULL OR i.handed_off_at IS NOT NULL)::int AS handed,
              count(i.id) FILTER (WHERE i.post_id IS NULL AND i.handed_off_at IS NULL AND i.issues @> '[{"level":"bad"}]')::int AS blocked
       FROM bot_batches b LEFT JOIN bot_items i ON i.batch_id=b.id`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const batchRow = ({ run_state, run_cancel, ...b }: any) => ({
  ...b,
  run: run_state ? { step: run_state.step, message: run_state.message, done: run_state.done, total: run_state.total, startedAt: run_state.startedAt, ...(run_cancel ? { cancelling: true } : {}) } : null,
});

botsRouter.get("/overview", view, async (req, res) => {
  await clearStaleRuns();
  const [ai, rules, style, batches, recent, outcomes, running] = await Promise.all([
    aiStatus(),
    getRules(),
    getStyle(),
    q(`${BATCH_LIST_SQL} GROUP BY b.id ORDER BY b.updated_at DESC LIMIT 50`),
    q(
      `SELECT a.id, a.bot, a.batch_id, a.level, a.message, a.created_at, COALESCE(b.name, a.batch_name) AS batch_name
       FROM bot_activity a LEFT JOIN bot_batches b ON b.id=a.batch_id ORDER BY a.created_at DESC LIMIT 40`,
    ),
    postOutcomes(),
    anyRuns(),
  ]);
  const admin = req.user!.role === "admin";
  // "Approve and schedule now" is only offered when the hand-off would allow it: an administrator, and nobody else
  // who could approve their posts (the two-person rule applies to administrators too).
  const canScheduleDirectly = admin && (await mayDecide({ created_by: req.user!.id }, req.user!.id, "posts.approve")).ok;
  res.json({
    // Fix instructions (.env, commands) are for administrators only.
    ai: admin ? ai : { ...ai, problem: ai.ready ? undefined : "The AI isn't running.", fix: ai.ready ? undefined : "Ask your administrator to start the AI." },
    rules,
    // The Caption Bot's ears (speech to text on this computer). Setup instructions are for administrators only.
    listen: admin ? listenStatus() : { ready: listenStatus().ready },
    style: { trained: !!style.profile, profile: style.profile, sampleCount: style.samples.length, trainedAt: style.trainedAt },
    batches: batches.map(batchRow),
    running,
    activity: recent,
    outcomes,
    dryRun: env.PUBLISH_DRY_RUN,
    canScheduleDirectly,
  });
});

/** The team's posts the bots are watching, and what they're doing right now (polled by the bots page). */
botsRouter.get("/team", requirePerm("posts.view"), async (_req, res) => {
  res.json(await teamOverview());
});

/** Planned by bots: items with a time that haven't been handed off yet (shown on the calendar). */
botsRouter.get("/planned", requirePerm("posts.view"), async (req, res) => {
  const { from, to } = parse(z.object({ from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }) }), req.query);
  const f = new Date(from);
  const t = new Date(to);
  if (t <= f) throw badRequest("to must be after from.");
  if (t.getTime() - f.getTime() > 400 * 86_400_000) throw badRequest("Ask for at most 400 days at a time.");
  res.json({ items: await plannedItems(f, t) });
});

// ---------------------------------------------------------------- Caption Bot rules ("Team rules")

botsRouter.put("/rules", brand, async (req, res) => {
  const rules = parse(
    z.object({
      keywordCount: z.number().int().min(1).max(20),
      hashtags: z.boolean(),
      language: z.enum(["English", "Filipino", "Taglish"]),
      words: z.number().int().min(30).max(400),
      addDisclaimer: z.boolean(),
      listen: z.boolean().default(true),
    }),
    req.body,
  );
  await setSetting("bots.rules", rules, req.user!.id);
  await activity("caption", `Team rules updated: ${rules.keywordCount} keywords, ${rules.hashtags ? "with" : "no"} hashtags, ${rules.language}, about ${rules.words} words${rules.addDisclaimer ? "" : ", no automatic disclaimer"}${rules.listen ? ", listens to videos" : ", doesn't listen to videos"}.`, { userId: req.user!.id });
  await audit(req, "bots.rules_updated", "settings", "bots.rules", rules);
  res.json({ rules });
});

// ---------------------------------------------------------------- Style Bot

botsRouter.post("/style/train", brand, async (req, res) => {
  const { samples } = parse(
    z.object({
      samples: z
        .array(z.string().max(STYLE_MAX_CHARS, `Each caption can be up to ${STYLE_MAX_CHARS} characters.`))
        .min(1)
        .max(STYLE_MAX_SAMPLES, `Send up to ${STYLE_MAX_SAMPLES} captions at a time.`),
    }),
    req.body,
  );
  const style = await trainStyle(samples, req.user!.id);
  await audit(req, "bots.style_trained", "settings", "bots.style", { samples: style.samples.length });
  res.json({ style: { trained: true, profile: style.profile, sampleCount: style.samples.length, trainedAt: style.trainedAt } });
});

botsRouter.delete("/style", brand, async (req, res) => {
  await setSetting("bots.style", { profile: "", samples: [], trainedAt: null }, req.user!.id);
  await activity("style", "Forgot the trained style. Captions follow the brand voice only.", { userId: req.user!.id });
  await audit(req, "bots.style_forgotten", "settings", "bots.style");
  res.json({ ok: true });
});

// ---------------------------------------------------------------- batches

/** Every batch (the overview only lists the newest 50), optionally filtered by name. */
botsRouter.get("/batches", view, async (req, res) => {
  const { search } = parse(z.object({ search: z.string().trim().max(120).optional() }), req.query);
  const rows = await q(`${BATCH_LIST_SQL} WHERE ($1::text IS NULL OR b.name ILIKE '%' || $1 || '%') GROUP BY b.id ORDER BY b.updated_at DESC LIMIT 500`, [search || null]);
  res.json({ batches: rows.map(batchRow) });
});

botsRouter.post("/batches", edit, async (req, res) => {
  const b = parse(z.object({ name: z.string().trim().min(1).max(120), campaign_id: z.number().int().nullable().optional() }), req.body);
  const row = await one<{ id: number }>("INSERT INTO bot_batches (name, campaign_id, schedule, created_by) VALUES ($1,$2,$3,$4) RETURNING id", [
    b.name,
    b.campaign_id ?? null,
    JSON.stringify(DEFAULT_SCHEDULE),
    req.user!.id,
  ]);
  await audit(req, "bots.batch_created", "bot_batch", row!.id);
  res.status(201).json(await loadBatch(row!.id));
});

botsRouter.get("/batches/:id", view, async (req, res) => {
  const id = intParam(req.params.id);
  const data = await loadBatch(id);
  res.json({ ...data, schedule: scheduleOf(data.batch), run: await runState(id), ...(await batchPlatforms(data.batch)) });
});

const scheduleBody = z.object({
  days: z.enum(["daily", "weekdays", "mwf", "custom"]),
  customDays: z.array(z.number().int().min(0).max(6)).max(7),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  mode: z.enum(["smart", "auto", "times"]),
  times: z.array(hhmm).min(1).max(20),
  windowStart: hhmm,
  windowEnd: hhmm,
  perDay: z.number().int().min(1).max(100),
  minGapMinutes: z.number().int().min(0).max(24 * 60),
  /** Clock the days and times are read in (an IANA name like Asia/Manila). Older batches don't have it. */
  timeZone: z
    .string()
    .max(64)
    .refine((tz) => isTimeZone(tz), "Pick a time zone from the list.")
    .optional(),
});

botsRouter.patch("/batches/:id", edit, async (req, res) => {
  const id = intParam(req.params.id);
  const b = parse(
    z.object({
      name: z.string().trim().min(1).max(120).optional(),
      campaign_id: z.number().int().nullable().optional(),
      schedule: scheduleBody.optional(),
      // The platforms this batch's posts go to; null goes back to the default platforms.
      platforms: z.array(z.enum(PLATFORM_IDS)).min(1, "Pick at least one platform.").max(PLATFORM_IDS.length).nullable().optional(),
    }),
    req.body,
  );
  if (b.schedule?.days === "custom" && !b.schedule.customDays.length) throw badRequest("Pick at least one day.");
  if (b.schedule && b.schedule.windowEnd < b.schedule.windowStart) throw badRequest("The posting window has to end after it starts.");
  await loadBatch(id);
  if (b.schedule || "platforms" in b) await assertNotRunning(id);
  // New platforms make the last check out of date (which posts skip which platform changes).
  await q(
    `UPDATE bot_batches SET name=COALESCE($2,name), campaign_id=CASE WHEN $3 THEN $4 ELSE campaign_id END, schedule=COALESCE($5,schedule),
       platforms=CASE WHEN $6 THEN $7::text[] ELSE platforms END, checked_at=CASE WHEN $6 THEN NULL ELSE checked_at END, updated_at=now() WHERE id=$1`,
    [id, b.name ?? null, "campaign_id" in b, b.campaign_id ?? null, b.schedule ? JSON.stringify(b.schedule) : null, "platforms" in b, b.platforms ?? null],
  );
  if ("platforms" in b) await audit(req, "bots.batch_platforms", "bot_batch", id, { platforms: b.platforms ?? "defaults" });
  const data = await loadBatch(id);
  res.json({ ...data, schedule: scheduleOf(data.batch), run: await runState(id), ...(await batchPlatforms(data.batch)) });
});

botsRouter.delete("/batches/:id", edit, async (req, res) => {
  const id = intParam(req.params.id);
  const { batch } = await loadBatch(id);
  await assertNotRunning(id);
  // Posts already handed off stay in Posts and approvals; only the batch goes (its activity history stays).
  // The run check is repeated in the DELETE itself so a run that starts meanwhile isn't pulled from under the bots.
  const gone = await one(
    `DELETE FROM bot_batches WHERE id=$1 AND (run_state IS NULL OR run_heartbeat_at IS NULL OR run_heartbeat_at < now() - interval '3 minutes') RETURNING id`,
    [id],
  );
  if (!gone) throw conflict("The bots are working on this batch. Wait for them to finish, or cancel the run.");
  await audit(req, "bots.batch_deleted", "bot_batch", id, { name: batch.name });
  res.json({ ok: true });
});

// ---------------------------------------------------------------- items

const itemBody = z.object({
  title: z.string().max(200).optional(),
  brief: z.string().max(BRIEF_MAX, `Keep what it's about under ${BRIEF_MAX.toLocaleString("en")} characters.`),
  media_type: z.enum(["none", "image", "video"]).default("none"),
  media_url: z.string().trim().max(1000).nullable().optional(),
  /** An uploaded image or video (POST /api/media). Takes the place of media_url. */
  media_id: z.number().int().positive().nullable().optional(),
});

/** The kind of an uploaded file, or 400 if it doesn't exist. */
async function uploadedKind(id: number): Promise<"image" | "video"> {
  const m = await one<{ kind: "image" | "video" }>("SELECT kind FROM media WHERE id=$1", [id]);
  if (!m) throw badRequest("That uploaded file wasn't found. Upload it again.");
  return m.kind;
}

botsRouter.post("/batches/:id/items", edit, async (req, res) => {
  const id = intParam(req.params.id);
  await assertNotRunning(id);
  const { items } = parse(z.object({ items: z.array(itemBody).min(1).max(ITEMS_MAX, `Add up to ${ITEMS_MAX} posts at a time.`) }), req.body);
  await loadBatch(id);
  const start = (await one<{ n: number }>("SELECT coalesce(max(position), 0)::int AS n FROM bot_items WHERE batch_id=$1", [id]))!.n;
  const count = (await one<{ n: number }>("SELECT count(*)::int AS n FROM bot_items WHERE batch_id=$1", [id]))!.n;
  if (count + items.length > 200) throw badRequest("A batch can hold up to 200 posts. Start a new batch for the rest.");
  await tx(async (c) => {
    for (const [i, it] of items.entries()) {
      if (!it.brief.trim() && !it.media_url && !it.media_id) throw badRequest(`Post ${i + 1}: say what it's about.`);
      const uploaded = it.media_id ? await uploadedKind(it.media_id) : null;
      await q("INSERT INTO bot_items (batch_id, position, title, brief, media_type, media_url, media_id) VALUES ($1,$2,$3,$4,$5,$6,$7)", [
        id,
        start + i + 1,
        it.title?.trim() ?? "",
        it.brief.trim(),
        uploaded ?? (it.media_url ? it.media_type : "none"),
        uploaded ? null : it.media_url || null,
        it.media_id ?? null,
      ], c);
    }
    // New posts haven't been checked yet.
    await q("UPDATE bot_batches SET checked_at=NULL, updated_at=now() WHERE id=$1", [id], c);
  });
  res.status(201).json(await loadBatch(id));
});

async function loadItem(id: number) {
  const item = await one("SELECT * FROM bot_items WHERE id=$1", [id]);
  if (!item) throw notFound("Post in this batch");
  return item;
}

const handedOffMsg = "This post was already handed off. Edit it in Posts and approvals.";

botsRouter.patch("/items/:id", edit, async (req, res) => {
  const id = intParam(req.params.id);
  const item = await loadItem(id);
  await assertNotRunning(item.batch_id);
  if (item.post_id || item.handed_off_at) throw conflict(handedOffMsg);
  const b = parse(
    patchOf(itemBody).extend({
      caption: z.string().max(5000).nullable().optional(),
      keywords: z.array(z.string().max(80)).max(30).optional(),
      hashtags: z.array(z.string().max(60)).max(30).optional(),
      scheduled_at: z.string().datetime({ offset: true }).nullable().optional(),
      time_locked: z.boolean().optional(),
      // Undo and similar: only change the post if its caption is still this one (else someone changed it meanwhile).
      expect_caption: z.string().max(5000).nullable().optional(),
      // Undo of a Rewrite (with expect_caption = the rewritten caption, and caption = the one it replaced): who wrote
      // it before (a person or the Caption Bot), the links a person had typed into it and who last changed its wording
      // come back from what the server saved at the Rewrite, never from the request.
      undo_rewrite: z.boolean().optional(),
    }),
    req.body,
  );
  // An uploaded file replaces any link, and sets the media type from the file itself (before the fields to save are
  // taken from the body).
  if (b.media_id) {
    b.media_type = await uploadedKind(b.media_id);
    b.media_url = null;
  }
  const { expect_caption: expect, undo_rewrite: undo, ...rest } = b;
  const norm = (t: unknown) => String(t ?? "").trim();
  const changedMsg = "Someone changed this caption since, so nothing was changed. Check the post and edit it by hand if you still need to.";
  if (expect !== undefined && norm(expect) !== norm(item.caption)) throw conflict(changedMsg);
  if (undo) {
    // Only straight after a Rewrite, and only back to the caption it replaced.
    if (expect === undefined || b.caption === undefined) throw badRequest("Undo needs the caption to put back and the caption it replaces.");
    if (!item.prev_saved_at || norm(b.caption) !== norm(item.prev_caption))
      throw conflict("This caption can't be put back any more: it was changed since the Rewrite. Edit it by hand if you still need to.");
  }
  const set: string[] = [];
  const params: unknown[] = [id];
  for (const [k, v] of Object.entries(rest)) {
    if (v === undefined) continue;
    params.push(k === "media_url" ? v || null : v);
    set.push(`${k}=$${params.length}`);
  }
  // A person setting the time keeps it; clearing the time lets the Scheduler Bot pick again.
  if ("scheduled_at" in b && !("time_locked" in b)) set.push(b.scheduled_at ? "time_locked=true" : "time_locked=false");
  // A change to the wording makes this person one of its authors (the two-person rule, once it's a post). Only a real
  // change counts: sending the same title or caption back (with a new time, say) doesn't.
  const same = (k: string, v: unknown) => JSON.stringify(v ?? null) === JSON.stringify(item[k] ?? (k === "keywords" || k === "hashtags" ? [] : k === "title" ? "" : null));
  // Undo puts back whoever had last changed the wording before the Rewrite, so the real writer stays in the rule.
  if (undo) set.push("last_edited_by=prev_last_edited_by");
  else if (["title", "caption", "hashtags", "keywords"].some((k) => (b as Record<string, unknown>)[k] !== undefined && !same(k, (b as Record<string, unknown>)[k]))) {
    params.push(req.user!.id);
    set.push(`last_edited_by=$${params.length}`);
  }
  // A new caption: an old "couldn't write it" message no longer applies, and Editor Bot suggestions made from the old
  // caption are closed (below), so the Editor step checks this one afresh.
  const captionChanged = b.caption !== undefined && (b.caption ?? "").trim() !== String(item.caption ?? "").trim();
  // A caption a person typed: the batch check warns about the links and emails they added instead of blocking them
  // (they're on purpose). Ones the AI wrote and the person left in still block. Which ones a person typed is worked
  // out here from the change, never taken from the request. Undo puts back what the server saved at the Rewrite.
  if (undo) {
    set.push(
      "caption_error=NULL",
      "caption_by_person=COALESCE(prev_by_person, false)",
      "person_contacts=prev_person_contacts",
      "prev_saved_at=NULL",
    );
  } else if (captionChanged) {
    // Any other change to the caption ends the chance to undo the Rewrite.
    set.push("prev_saved_at=NULL");
    if (b.caption?.trim()) {
      params.push(JSON.stringify(personContactsAfterEdit(b.caption, item)));
      set.push("caption_error=NULL", "caption_by_person=true", `person_contacts=$${params.length}::jsonb`);
    }
  }
  if (set.length) {
    await tx(async (c) => {
      let guard = "";
      if (expect !== undefined) {
        params.push(expect ?? "");
        guard = ` AND btrim(COALESCE(caption, ''), E' \\t\\r\\n') = btrim($${params.length}, E' \\t\\r\\n')`;
      }
      if (undo) guard += " AND prev_saved_at IS NOT NULL";
      // The last check no longer applies to the edited post: clear its findings and the batch's "checked" mark.
      const row = await one(
        `UPDATE bot_items SET ${set.join(", ")}, issues='[]'::jsonb, updated_at=now() WHERE id=$1 AND post_id IS NULL AND handed_off_at IS NULL${guard} RETURNING id`,
        params,
        c,
      );
      if (!row) {
        const now = await one("SELECT post_id, handed_off_at FROM bot_items WHERE id=$1", [id], c);
        throw conflict(!now || now.post_id || now.handed_off_at ? handedOffMsg : changedMsg);
      }
      if (captionChanged) await closePendingRevisions([id], c);
      await q("UPDATE bot_batches SET checked_at=NULL, updated_at=now() WHERE id=$1", [item.batch_id], c);
    });
  }
  res.json({ item: await loadItem(id) });
});

botsRouter.delete("/items/:id", edit, async (req, res) => {
  const id = intParam(req.params.id);
  const item = await loadItem(id);
  await assertNotRunning(item.batch_id);
  await q("DELETE FROM bot_items WHERE id=$1", [id]);
  res.json({ ok: true });
});

botsRouter.post("/batches/:id/reorder", edit, async (req, res) => {
  const id = intParam(req.params.id);
  await assertNotRunning(id);
  const { ids } = parse(z.object({ ids: z.array(z.number().int()).max(200) }), req.body);
  await tx(async (c) => {
    for (const [i, itemId] of ids.entries()) await q("UPDATE bot_items SET position=$3 WHERE id=$1 AND batch_id=$2", [itemId, id, i + 1], c);
  });
  res.json(await loadBatch(id));
});

/** Rewrites one caption straight away (used from the post's edit window). */
botsRouter.post("/items/:id/caption", edit, aiRateLimit(20, 15), oneAtATime("bots-caption"), async (req, res) => {
  const id = intParam(req.params.id);
  const item = await loadItem(id);
  await assertNotRunning(item.batch_id);
  if (item.post_id || item.handed_off_at) throw conflict("This post was already handed off.");
  // The caption the edit window shows: a colleague may have saved a newer one since it was opened.
  const { expect_caption: expect } = parse(z.object({ expect_caption: z.string().max(5000).nullable().optional() }), req.body ?? {});
  const REWRITE_STALE = "Someone saved a different caption since you opened this post, so nothing was rewritten. The window now shows their caption: check it, then rewrite again if you still want to.";
  if (expect !== undefined && String(expect ?? "").trim() !== String(item.caption ?? "").trim()) throw conflict(REWRITE_STALE);
  await assertAiReady(req.user!.role);
  // Closing the window stops the AI too, so the one-at-a-time slot isn't freed while it keeps writing.
  const signal = abortOnDisconnect(res);
  const c = await writeCaption(item, { signal });
  if (signal.aborted) throw cancelledError();
  // Writing takes a while: only replace the caption if it's still the one the Caption Bot started from, the post
  // hasn't been handed off and no run has started meanwhile.
  await assertNotRunning(item.batch_id);
  const saved = await tx(async (db) => {
    const row = await one(
      // What it replaces is kept for Undo (the right-hand sides are the row's values before this update).
      `UPDATE bot_items SET caption=$2, keywords=$3, hashtags=$4, title=CASE WHEN title='' THEN $5 ELSE title END, caption_error=NULL, caption_by_person=false, person_contacts='[]'::jsonb,
              prev_caption=caption, prev_by_person=caption_by_person, prev_person_contacts=person_contacts, prev_last_edited_by=last_edited_by, prev_saved_at=now(),
              issues='[]'::jsonb, last_edited_by=$6, updated_at=now()
       WHERE id=$1 AND post_id IS NULL AND handed_off_at IS NULL AND caption IS NOT DISTINCT FROM $7 RETURNING id`,
      [id, c.caption, c.keywords, c.hashtags, c.title, req.user!.id, item.caption ?? null],
      db,
    );
    if (!row) return false;
    await closePendingRevisions([id], db);
    await q("UPDATE bot_batches SET checked_at=NULL, updated_at=now() WHERE id=$1", [item.batch_id], db);
    return true;
  });
  if (!saved) {
    const now = await one("SELECT post_id, handed_off_at FROM bot_items WHERE id=$1", [id]);
    if (!now) throw notFound("Post in this batch");
    throw conflict(
      now.post_id || now.handed_off_at
        ? "This post was handed off while the Caption Bot was writing, so nothing was changed."
        : "Someone changed this caption while the Caption Bot was writing, so nothing was changed. Rewrite again if you still want a new one.",
    );
  }
  await activity("caption", `Rewrote the caption for "${(item.title || c.title).slice(0, 60)}".`, { batchId: item.batch_id, level: "good", userId: req.user!.id });
  res.json({ item: await loadItem(id) });
});

// ---------------------------------------------------------------- the bots at work

async function assertAiReady(role: string) {
  const ai = await aiStatus();
  if (ai.ready) return;
  // Only administrators can fix it, so only they see the technical details.
  if (role === "admin") throw new HttpError(503, `${ai.label} isn't ready: ${ai.problem} ${ai.fix ?? ""}`.trim());
  throw new HttpError(503, "The AI isn't running, so the Caption Bot can't write. Ask your administrator to start the AI.");
}

// ---------------------------------------------------------------- suggested posts

// "Suggest posts": the AI proposes ideas (nothing is saved); the ones the person picks become a batch the bots write.
botsRouter.post("/ideas", edit, aiRateLimit(20, 15), oneAtATime("bots-ideas"), async (req, res) => {
  const b = parse(
    z.object({
      count: z.number().int().min(1).max(IDEAS_MAX).default(10),
      focus: z.string().trim().max(300, "Keep the focus under 300 characters.").optional(),
    }),
    req.body ?? {},
  );
  await assertAiReady(req.user!.role);
  const signal = abortOnDisconnect(res);
  const ideas = await suggestIdeas({ count: b.count, focus: b.focus, signal });
  if (signal.aborted) throw cancelledError();
  if (!ideas.length) throw new HttpError(502, "The AI didn't come up with usable ideas this time. Press Suggest again.");
  res.json({ ideas });
});

botsRouter.post("/ideas/use", edit, async (req, res) => {
  const b = parse(
    z.object({
      ideas: z
        .array(z.object({ title: z.string().trim().min(1).max(200), brief: z.string().trim().min(1).max(BRIEF_MAX) }))
        .min(1, "Pick at least one idea.")
        .max(IDEAS_MAX, `Pick up to ${IDEAS_MAX} ideas.`),
      name: z.string().trim().max(120).optional(),
      /** Start the bots right away (write, edit, schedule, check). */
      run: z.boolean().default(true),
    }),
    req.body,
  );
  const day = new Date().toLocaleDateString("en-PH", { timeZone: "Asia/Manila", month: "short", day: "numeric" });
  const batchId = await tx(async (c) => {
    const nb = await one<{ id: number }>("INSERT INTO bot_batches (name, schedule, created_by) VALUES ($1,$2,$3) RETURNING id", [
      b.name || `Suggested posts · ${day}`,
      JSON.stringify(DEFAULT_SCHEDULE),
      req.user!.id,
    ], c);
    for (const [i, idea] of b.ideas.entries())
      await q("INSERT INTO bot_items (batch_id, position, title, brief, media_type) VALUES ($1,$2,$3,$4,'none')", [nb!.id, i + 1, idea.title, idea.brief], c);
    return nb!.id;
  });
  await audit(req, "bots.ideas_used", "bot_batch", batchId, { count: b.ideas.length });

  let started = false;
  let note: string | null = null;
  if (b.run) {
    const ai = await aiStatus();
    if (!ai.ready) note = "The AI isn't running, so the bots haven't started. Press Run in the batch when it is.";
    else
      try {
        await startRun(batchId, req.user!.id, { steps: ["caption", "edit", "schedule", "check"] });
        started = true;
      } catch (err) {
        note = `The bots couldn't start: ${err instanceof Error ? err.message : String(err)}`;
      }
  }
  await activity("posting", `${b.ideas.length === 1 ? "1 suggested post" : `${b.ideas.length} suggested posts`} picked by ${req.user!.name}${started ? "; the bots are writing them now" : ""}.`, {
    batchId,
    userId: req.user!.id,
  });
  res.status(201).json({ batchId, count: b.ideas.length, started, note });
});

// Runs that use the AI (writing or revising captions) count toward the same per-person limit as other AI work.
const runLimit = aiRateLimit(20, 15);
const usesAi = (body: unknown) => {
  const steps = (body as { steps?: unknown } | null)?.steps;
  return !Array.isArray(steps) || steps.includes("caption") || steps.includes("edit");
};

botsRouter.post("/batches/:id/run", edit, (req, res, next) => (usesAi(req.body) ? runLimit(req, res, next) : next()), async (req, res) => {
  const id = intParam(req.params.id);
  const b = parse(
    z.object({ steps: z.array(z.enum(["caption", "edit", "schedule", "check"])).min(1).default(["caption", "edit", "schedule", "check"]), recaption: z.boolean().default(false) }),
    req.body ?? {},
  );
  const { items } = await loadBatch(id);
  if (!items.some((i) => !i.post_id && !i.handed_off_at)) throw badRequest("Add some posts to the batch first.");
  if (b.steps.includes("caption") || b.steps.includes("edit")) {
    await assertAiReady(req.user!.role);
    // One AI run at a time per person, as elsewhere: a second one would only queue behind the first.
    if (await aiRunOf(req.user!.id, id)) throw conflict("You already have the bots writing in another batch. Wait for that run to finish or cancel it first.");
  }
  const order = (["caption", "edit", "schedule", "check"] as const).filter((s) => b.steps.includes(s));
  const run = await startRun(id, req.user!.id, { steps: [...order], recaption: b.recaption });
  res.status(202).json({ run });
});

botsRouter.post("/batches/:id/cancel", edit, async (req, res) => {
  const id = intParam(req.params.id);
  await loadBatch(id);
  const cancelled = await cancelRun(id, req.user!.id);
  res.json({ cancelled, run: await runState(id) });
});

botsRouter.post("/batches/:id/schedule", edit, async (req, res) => {
  const id = intParam(req.params.id);
  const r = await withRun(id, "schedule", req.user!.id, "Picking dates and times", async () => {
    const s = await scheduleBatch(id, req.user!.id);
    await checkBatch(id, req.user!.id);
    return s;
  });
  res.json({ ...r, ...(await loadBatch(id)) });
});

botsRouter.post("/batches/:id/check", edit, async (req, res) => {
  const id = intParam(req.params.id);
  const r = await withRun(id, "check", req.user!.id, "Checking every post", () => checkBatch(id, req.user!.id));
  res.json({ ...r, ...(await loadBatch(id)) });
});

botsRouter.post("/batches/:id/handoff", edit, async (req, res) => {
  const id = intParam(req.params.id);
  const { mode } = parse(z.object({ mode: z.enum(["review", "schedule"]).default("review") }), req.body ?? {});
  // Posts normally need someone other than the author to approve them; only an administrator may skip that.
  if (mode === "schedule" && req.user!.role !== "admin") throw forbidden("Only an administrator can schedule posts without a review.");
  // The two-person rule applies to administrators too: the posts are written in their name, so someone else approves
  // them, unless nobody else could.
  if (mode === "schedule") {
    const d = await mayDecide({ created_by: req.user!.id }, req.user!.id, "posts.approve");
    if (!d.ok) throw forbidden("Another manager needs to approve these posts. Use Send for review instead.");
  }
  // The whole hand-off holds the batch's run slot: no edits, runs, deletes or second hand-off meanwhile.
  const r = await withRun(id, "handoff", req.user!.id, "Handing posts over", (ctl) => handOff(id, req.user!, mode, ctl));
  await audit(req, "bots.handoff", "bot_batch", id, { mode, created: r.created, skipped: r.skipped.length });
  res.json({ ...r, ...(await loadBatch(id)) });
});
