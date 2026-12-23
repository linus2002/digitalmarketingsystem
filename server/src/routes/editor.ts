import { Router } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { one, q, tx } from "../lib/db.js";
import { badRequest, conflict, HttpError, intParam, notFound, parse } from "../lib/http.js";
import { audit } from "../lib/audit.js";
import { getBrand } from "../lib/settings.js";
import { requirePerm } from "../middleware/auth.js";
import { abortOnDisconnect, aiRateLimit, oneAtATime } from "../middleware/aiLimit.js";
import { aiStatus, cancelledError } from "../services/ai.js";
import { activity, addedContacts, assertNotRunning, closePendingRevisions, keptPersonContacts, revisionWarnings, runningIn } from "../services/bots.js";
import { DEFAULT_STANDARDS, evaluate, getStandards, revise, saveStandards } from "../services/editor.js";

// The Editor Bot: the creator's standards, checking a caption against them, and revisions (before/after)
// that wait for a person to accept or reject them.

export const editorRouter = Router();
const view = requirePerm("content.generate");

editorRouter.get("/standards", view, async (_req, res) => {
  res.json({ standards: await getStandards(), defaults: DEFAULT_STANDARDS });
});

const list = (max: number) => z.array(z.string().trim().min(1).max(200)).max(max);

editorRouter.put("/standards", requirePerm("settings.brand"), async (req, res) => {
  const s = parse(
    z
      .object({
        minWords: z.number().int().min(5).max(1000),
        maxWords: z.number().int().min(10).max(1000),
        maxEmojis: z.number().int().min(0).max(30),
        requireHook: z.boolean(),
        requireCta: z.boolean(),
        mustInclude: list(20),
        mustAvoid: list(50),
        language: z.enum(["", "English", "Filipino", "Taglish"]),
        tone: z.string().trim().max(300),
        customRules: list(15),
        autoRevise: z.boolean(),
        maxTries: z.number().int().min(1).max(3),
      })
      .refine((v) => v.maxWords >= v.minWords, { message: "The maximum length must be at least the minimum.", path: ["maxWords"] }),
    req.body,
  );
  await saveStandards(s, req.user!.id);
  await activity("editor", `Standards updated: ${s.minWords}–${s.maxWords} words, up to ${s.maxEmojis} emojis${s.requireHook ? ", hook" : ""}${s.requireCta ? ", call to action" : ""}${s.autoRevise ? ", auto-revise on" : ""}.`, { userId: req.user!.id });
  await audit(req, "bots.standards_updated", "settings", "bots.standards");
  res.json({ standards: s });
});

/** How a caption scores against the standards (no AI, instant), and which AI would revise it (for how long it takes). */
editorRouter.post("/check", view, async (req, res) => {
  const { text } = parse(z.object({ text: z.string().max(10_000) }), req.body);
  const [s, brand] = await Promise.all([getStandards(), getBrand()]);
  // The provider comes from the settings, not a live probe: asking the AI host (up to 4 seconds when it's down) would
  // hold back the instant score. Whether the AI is actually up is checked when someone asks for a revision.
  res.json({ results: evaluate(text, s, brand), provider: env.AI_PROVIDER });
});

/** Revisions being written right now, per person, so the revision window's Cancel can stop one. */
const writing = new Map<number, AbortController>();

/** Stops the revision this person is waiting for (nothing is saved). */
editorRouter.post("/revise/cancel", view, async (req, res) => {
  const ac = writing.get(req.user!.id);
  if (ac) ac.abort();
  res.json({ cancelled: !!ac });
});

const STALE = "The text changed since this suggestion was made. Ask the Editor Bot again.";

/** Revises a caption and saves the suggestion (pending) for a person to accept or reject. */
editorRouter.post("/revise", view, aiRateLimit(20, 15), oneAtATime("editor"), async (req, res) => {
  const b = parse(
    z.object({
      text: z.string().trim().min(1, "There's no text to revise yet.").max(10_000),
      feedback: z.string().trim().max(600).nullable().optional(),
      post_id: z.number().int().positive().nullable().optional(),
      item_id: z.number().int().positive().nullable().optional(),
    }),
    req.body,
  );
  const ai = await aiStatus();
  if (!ai.ready) throw new HttpError(503, req.user!.role === "admin" ? `${ai.label} isn't ready: ${ai.problem ?? ""}`.trim() : "The AI isn't running, so the Editor Bot can't revise. Ask your administrator to start the AI.");
  if (b.post_id && !(await one("SELECT id FROM posts WHERE id=$1", [b.post_id]))) throw notFound("Post");
  const norm = (t: unknown) => String(t ?? "").trim();
  const HANDED_OFF = "This post was already handed off. Revise it in Post approvals.";
  const CAPTION_CHANGED = "The caption changed while the Editor Bot was writing, so its suggestion wasn't saved. Ask it again.";
  const ONE_PENDING = "There's already a suggestion waiting for this caption. Accept or reject it first.";
  if (b.item_id) {
    const item = await one("SELECT batch_id, caption, post_id, handed_off_at FROM bot_items WHERE id=$1", [b.item_id]);
    if (!item) throw notFound("Post in this batch");
    if (item.post_id || item.handed_off_at) throw conflict(HANDED_OFF);
    // The suggestion is for this post's caption, so it must be made from the caption as it is now.
    if (norm(b.text) !== norm(item.caption)) throw conflict("This caption was changed since you opened it. Reload the batch and ask again.");
    // The bots may be changing this caption right now, and one suggestion at a time per caption.
    await assertNotRunning(item.batch_id);
    if (await one("SELECT id FROM content_revisions WHERE bot_item_id=$1 AND status='pending'", [b.item_id]))
      throw conflict(ONE_PENDING);
  }
  // Stops the AI when the person presses Cancel (POST /revise/cancel) or leaves the page.
  const ac = new AbortController();
  const gone = abortOnDisconnect(res);
  gone.addEventListener("abort", () => ac.abort());
  writing.set(req.user!.id, ac);
  res.on("close", () => {
    if (writing.get(req.user!.id) === ac) writing.delete(req.user!.id);
  });
  // A second pass only happens if the first one still misses a rule, or it added a link, email or phone number the
  // text and the brand settings don't have (any still there come back as warnings with the suggestion).
  const brand = await getBrand();
  const r = await revise(b.text, { feedback: b.feedback, signal: ac.signal, tries: 2, newContacts: (t) => addedContacts(t, b.text, brand) });
  if (ac.signal.aborted) throw cancelledError();
  // Writing takes a while: for a batch post, save the suggestion only if nothing changed meanwhile (the caption, a
  // hand-off, a run of the bots, or another suggestion made at the same time). The post's row is locked, so two people
  // asking at once get one suggestion, not two.
  const rev = await tx(async (c) => {
    if (b.item_id) {
      const item = await one("SELECT batch_id, caption, post_id, handed_off_at FROM bot_items WHERE id=$1 FOR UPDATE", [b.item_id], c);
      if (!item) throw notFound("Post in this batch");
      if (item.post_id || item.handed_off_at) throw conflict(HANDED_OFF);
      if (norm(item.caption) !== norm(b.text)) throw conflict(CAPTION_CHANGED);
      if (await runningIn(item.batch_id, c)) throw conflict("The bots started working on this batch while the Editor Bot was writing, so its suggestion wasn't saved. Ask again when they finish.");
      if (await one("SELECT id FROM content_revisions WHERE bot_item_id=$1 AND status='pending'", [b.item_id], c)) throw conflict(ONE_PENDING);
    }
    return one(
      `INSERT INTO content_revisions (post_id, bot_item_id, before_text, after_text, feedback, results_before, results_after, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, before_text, after_text, results_before, results_after, status, created_at`,
      [b.post_id ?? null, b.item_id ?? null, b.text, r.text, b.feedback ?? null, JSON.stringify(r.before), JSON.stringify(r.after), req.user!.id],
      c,
    );
  });
  res.status(201).json({ revision: rev && { ...rev, warnings: revisionWarnings(rev.after_text, rev.before_text, brand) } });
});

/**
 * Accept or reject a suggestion. Accepting one for a bot batch item applies it here (the caption hasn't been approved
 * yet); for a real post the editor puts the text in the form, so saving goes through the normal approval rules.
 */
editorRouter.post("/revisions/:id/decide", view, async (req, res) => {
  const id = intParam(req.params.id);
  // currentText: the text the person has now (the post editor's form). Accepting puts the suggestion in its place, so it
  // must still be the text the suggestion was made from.
  const { accepted, currentText } = parse(z.object({ accepted: z.boolean(), currentText: z.string().max(10_000).optional() }), req.body);
  const rev = await one("SELECT * FROM content_revisions WHERE id=$1", [id]);
  if (!rev) throw notFound("Revision");
  if (rev.status !== "pending") throw conflict("This revision was already decided.");
  if (accepted && !rev.bot_item_id) {
    const norm = (t: unknown) => String(t ?? "").trim();
    // With the form's text given, that is what counts (it may hold unsaved changes the suggestion was made from).
    // Without it (older pages), the post's saved text has to be the one the suggestion was made from.
    const stale =
      currentText !== undefined
        ? norm(currentText) !== norm(rev.before_text)
        : rev.post_id
          ? norm((await one("SELECT message FROM posts WHERE id=$1", [rev.post_id]))?.message) !== norm(rev.before_text)
          : false;
    // Not marked decided: the person can still reject it, or ask again.
    if (stale) throw conflict(STALE);
  }
  if (accepted && rev.bot_item_id) {
    const item = await one("SELECT batch_id, caption, post_id, handed_off_at FROM bot_items WHERE id=$1", [rev.bot_item_id]);
    if (!item) throw notFound("Post in this batch");
    if (item.post_id || item.handed_off_at) throw conflict("This post was already handed off.");
    await assertNotRunning(item.batch_id);
    // Claim the revision first and apply it in the same transaction, only if the caption is still the one it was
    // made from: a reject (or another accept) at the same moment can't leave its text in the caption.
    const row = await tx(async (c) => {
      const claimed = await one(
        "UPDATE content_revisions SET status='accepted', decided_by=$2, decided_at=now() WHERE id=$1 AND status='pending' RETURNING id, status, after_text",
        [id, req.user!.id],
        c,
      );
      if (!claimed) throw conflict("This revision was already decided.");
      // Choosing this wording makes the person one of its authors, so they can't also approve it (the two-person rule).
      // The text is the AI's, though: links or emails it brought in block the check like any AI caption's; only the
      // ones a person had typed and the Editor Bot kept stay theirs.
      const now = await one("SELECT caption, caption_by_person, person_contacts FROM bot_items WHERE id=$1 FOR UPDATE", [rev.bot_item_id], c);
      const changed = await q(
        `UPDATE bot_items SET caption=$2, caption_error=NULL, caption_by_person=false, person_contacts=$5, last_edited_by=$4, prev_saved_at=NULL, issues='[]'::jsonb, updated_at=now()
         WHERE id=$1 AND btrim(COALESCE(caption, ''), E' \\t\\r\\n') = btrim($3, E' \\t\\r\\n') AND post_id IS NULL AND handed_off_at IS NULL RETURNING id`,
        [rev.bot_item_id, rev.after_text, rev.before_text, req.user!.id, JSON.stringify(now ? keptPersonContacts(rev.after_text, now) : [])],
        c,
      );
      if (!changed.length) throw conflict("The caption changed since this revision was made. Ask the Editor Bot to revise it again.");
      // Any other suggestion still waiting for this caption was made from the old text: close it.
      await closePendingRevisions([rev.bot_item_id], c);
      await q("UPDATE bot_batches SET checked_at=NULL, updated_at=now() WHERE id=$1", [item.batch_id], c);
      return claimed;
    });
    return void res.json({ revision: row });
  }
  const row = await one(
    "UPDATE content_revisions SET status=$2, decided_by=$3, decided_at=now() WHERE id=$1 AND status='pending' RETURNING id, status, after_text",
    [id, accepted ? "accepted" : "rejected", req.user!.id],
  );
  if (!row) throw conflict("This revision was already decided.");
  res.json({ revision: row });
});

/** Revision history for a post or a bot batch item (newest first). */
editorRouter.get("/revisions", view, async (req, res) => {
  const f = parse(z.object({ post_id: z.coerce.number().int().positive().optional(), item_id: z.coerce.number().int().positive().optional() }), req.query);
  if (!f.post_id && !f.item_id) throw badRequest("Say which post.");
  const rows = await q(
    `SELECT r.id, r.before_text, r.after_text, r.feedback, r.results_before, r.results_after, r.status, r.created_at, r.decided_at, u.name AS created_by_name
     FROM content_revisions r LEFT JOIN users u ON u.id = r.created_by
     WHERE ${f.post_id ? "r.post_id=$1" : "r.bot_item_id=$1"} ORDER BY r.id DESC LIMIT 30`,
    [f.post_id ?? f.item_id],
  );
  // Links, emails and phone numbers the Editor Bot brought in (worked out again each time, so older suggestions and the
  // ones made for watched posts in the background get them too).
  const brand = await getBrand();
  res.json({ revisions: rows.map((r) => ({ ...r, warnings: revisionWarnings(String(r.after_text ?? ""), String(r.before_text ?? ""), brand) })) });
});
