import { Router } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { audit } from "../lib/audit.js";
import { safeDecrypt } from "../lib/crypto.js";
import { one, q, tx } from "../lib/db.js";
import { badRequest, conflict, forbidden, intParam, parse } from "../lib/http.js";
import { getBrand } from "../lib/settings.js";
import { checkCompliance, classifyInquiry } from "../services/guardrails.js";
import { requirePerm, userCan } from "../middleware/auth.js";
import { notify, usersWithPerm } from "../services/notifications.js";
import { systemText } from "../services/leads.js";
import { getComment, hideComment, privateReply, publicReply, setCommentStatus, syncComments } from "../services/comments.js";
import { createRule, decideAutoAnswer, deleteRule, listRulesChecked, RULE_PLATFORMS, updateRule } from "../services/commentRules.js";

// Comments inbox: comments on the Facebook Page's and Instagram account's posts.
// Seen by the inquiry team (leads.view); answered by people who can reply to inquiries (leads.reply).
// Comments the keyword rules flag for the pharmaceutical team can only be answered in public by them (leads.review).

export const commentsRouter = Router();

const listSchema = z.object({
  show: z.enum(["inquiries", "open", "review", "done", "all"]).default("inquiries"),
  platform: z.enum(["facebook", "instagram", "youtube", "all"]).default("all"),
  /** "oldest" puts the longest-waiting comments first, so overdue ones aren't hidden behind new ones. */
  sort: z.enum(["newest", "oldest"]).default("newest"),
  /** "Show more" asks for the next page by raising the limit. */
  limit: z.coerce.number().int().min(1).max(2000).default(200),
});

commentsRouter.get("/", requirePerm("comments.view"), async (req, res) => {
  const f = parse(listSchema, req.query);
  const where: string[] = [];
  if (f.show === "inquiries") where.push("c.status='open' AND c.is_inquiry");
  if (f.show === "open") where.push("c.status='open'");
  if (f.show === "review") where.push("c.status='open' AND c.needs_review");
  if (f.show === "done") where.push("c.status<>'open'");
  const params: unknown[] = [];
  if (f.platform !== "all") {
    params.push(f.platform);
    where.push(`c.platform=$${params.length}`);
  }
  const platformParams = [...params];
  params.push(f.limit);
  const rows = await q(
    `SELECT c.*, u.name AS handled_by_name, count(*) OVER ()::int AS total_rows FROM social_comments c LEFT JOIN users u ON u.id=c.handled_by
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY c.commented_at ${f.sort === "oldest" ? "ASC" : "DESC"} LIMIT $${params.length}`,
    params,
  );
  const total: number = rows[0]?.total_rows ?? 0;
  // The tab counts follow the platform being shown, like the list.
  const counts = await one<{ inquiries: number; open: number; review: number }>(
    `SELECT count(*) FILTER (WHERE status='open' AND is_inquiry)::int AS inquiries, count(*) FILTER (WHERE status='open')::int AS open,
       count(*) FILTER (WHERE status='open' AND needs_review)::int AS review FROM social_comments
     ${f.platform !== "all" ? "WHERE platform=$1" : ""}`,
    platformParams,
  );
  const last = await one<{ at: Date | null }>("SELECT max(created_at) AS at FROM social_comments");
  res.json({
    total,
    more: total > rows.length,
    comments: rows.map(({ body_enc, author_name_enc, author_id: _a, total_rows: _t, ...c }) => ({
      ...c,
      text: safeDecrypt(body_enc) ?? "",
      author: safeDecrypt(author_name_enc),
    })),
    counts,
    lastReceivedAt: last?.at ?? null,
    testMode: env.MESSENGER_DRY_RUN,
    canReply: userCan(req, "leads.reply"),
    canReview: userCan(req, "leads.review"),
  });
});

// ---------------------------------------------------------------- auto-replies
// The wording goes out with nobody checking each answer, so rules are managed by people who approve wording.

const ruleSchema = z.object({
  name: z.string().trim().min(1).max(80),
  keywords: z.array(z.string().trim().max(60)).min(1).max(40),
  platforms: z.array(z.enum(RULE_PLATFORMS)).min(1),
  public_reply: z.string().max(1000).nullable(),
  private_reply: z.boolean(),
  enabled: z.boolean().default(true),
});

commentsRouter.get("/rules", requirePerm("comments.view"), async (req, res) => {
  res.json({ rules: await listRulesChecked(), canManage: userCan(req, "templates.approve") });
});

commentsRouter.post("/rules", requirePerm("templates.approve"), async (req, res) => {
  const rule = await createRule(parse(ruleSchema, req.body), req.user!.id);
  await audit(req, "comment_rule.created", "comment_rule", rule!.id, { name: rule!.name });
  res.status(201).json({ rule });
});

commentsRouter.put("/rules/:id", requirePerm("templates.approve"), async (req, res) => {
  const id = intParam(req.params.id);
  const rule = await updateRule(id, parse(ruleSchema, req.body));
  await audit(req, "comment_rule.updated", "comment_rule", id, { name: rule.name, enabled: rule.enabled });
  res.json({ rule });
});

commentsRouter.delete("/rules/:id", requirePerm("templates.approve"), async (req, res) => {
  const id = intParam(req.params.id);
  await deleteRule(id);
  await audit(req, "comment_rule.deleted", "comment_rule", id);
  res.json({ ok: true });
});

/**
 * Tries the rules on a sample comment, without answering anything. The same decision as a real comment: the review
 * flag, restricted medicines and today's compliance check all count.
 */
commentsRouter.post("/rules/test", requirePerm("leads.view"), async (req, res) => {
  const { text, platform } = parse(z.object({ text: z.string().max(2000), platform: z.enum(RULE_PLATFORMS).default("facebook") }), req.body);
  const d = await decideAutoAnswer({ platform, text, needsReview: classifyInquiry(text).needsReview, at: new Date() }, { ignoreAge: true });
  const skipped = d.skipped.map((x) => ({ id: x.rule.id, name: x.rule.name, issue: x.issue }));
  if (!d.answer) return void res.json({ rule: null, reason: d.reason, skipped });
  res.json({ rule: { id: d.rule.id, name: d.rule.name }, word: d.word, publicText: d.publicText, sendPrivate: d.sendPrivate, skipped });
});

commentsRouter.post("/sync", requirePerm("leads.view"), async (_req, res) => {
  res.json(await syncComments());
});

/** Comments flagged for the pharmaceutical team: only they answer those in public. */
async function assertCanAnswerPublicly(req: Parameters<typeof userCan>[0], id: number) {
  const c = await getComment(id);
  if (c.needs_review && !userCan(req, "leads.review"))
    throw forbidden("This comment mentions prescriptions, medical, regulatory or availability topics, so the pharmaceutical team answers it. You can still reply privately.");
}

/** The exact private message that would be sent (shown before sending). */
commentsRouter.get("/private-reply-text", requirePerm("leads.reply"), async (_req, res) => {
  res.json({ text: (await systemText("comment.private_reply", null)).text });
});

/** A flagged question nobody else can answer: the pharmaceutical team is reminded (it's already in their tab). */
commentsRouter.post("/:id/ask-pharma", requirePerm("leads.reply"), async (req, res) => {
  const id = intParam(req.params.id);
  const c = await getComment(id);
  if (c.status !== "open") throw badRequest("This comment is already handled.");
  const team = await usersWithPerm("leads.review", [req.user!.id]);
  if (!team.length) throw conflict("There's nobody on the pharmaceutical team to ask. An administrator can add one on the Users page.");
  // Once an hour at most per comment, checked and recorded together (a double click asks once).
  await tx(async (db) => {
    await q("SELECT pg_advisory_xact_lock(727402313, $1)", [id], db);
    const recent = await one(
      "SELECT 1 FROM audit_logs WHERE action='comment.ask_pharma' AND entity='comment' AND entity_id=$1 AND created_at > now() - interval '1 hour' LIMIT 1",
      [String(id)],
      db,
    );
    if (recent) throw conflict("The pharmaceutical team was already asked about this comment in the last hour.");
    await audit(req, "comment.ask_pharma", "comment", id, {}, db);
  });
  // No personal details in the notification: just where to look.
  await notify(team, {
    kind: "comment.inquiry",
    level: "warn",
    title: `${req.user!.name} asks you to answer a ${c.platform === "instagram" ? "Instagram" : c.platform === "youtube" ? "YouTube" : "Facebook"} comment`,
    body: "It's a question for the pharmaceutical team, and only you can answer it in public.",
    link: "/comments?show=review",
  });
  res.json({ ok: true, told: team.length });
});

commentsRouter.post("/:id/private-reply", requirePerm("leads.reply"), async (req, res) => {
  const id = intParam(req.params.id);
  const r = await privateReply(id, req.user!.id);
  await audit(req, "comment.private_reply", "comment", id, { dryRun: r.dryRun });
  res.json(r);
});

commentsRouter.post("/:id/reply", requirePerm("leads.reply"), async (req, res) => {
  const id = intParam(req.params.id);
  const { text } = parse(z.object({ text: z.string().trim().min(1, "Write a reply first.").max(2000) }), req.body);
  await assertCanAnswerPublicly(req, id);
  // A public reply goes out as the Page: the same compliance rules as posts (and auto-replies) apply.
  const blocking = checkCompliance(text, await getBrand(), { brandDisclaimer: false }).filter((i) => i.level === "block");
  if (blocking.length)
    throw badRequest(`This reply can't go out in public: ${blocking.map((i) => i.text).join(" ")} Reword it, or reply privately so the assistant can take the question.`);
  const r = await publicReply(id, text, req.user!.id);
  await audit(req, "comment.public_reply", "comment", id, { dryRun: r.dryRun });
  res.json(r);
});

commentsRouter.post("/:id/hide", requirePerm("leads.reply"), async (req, res) => {
  const id = intParam(req.params.id);
  const r = await hideComment(id, req.user!.id);
  await audit(req, "comment.hidden", "comment", id, { dryRun: r.dryRun });
  res.json(r);
});

commentsRouter.post("/:id/status", requirePerm("leads.reply"), async (req, res) => {
  const id = intParam(req.params.id);
  const { status } = parse(z.object({ status: z.enum(["open", "dismissed"]) }), req.body);
  await setCommentStatus(id, status, req.user!.id);
  await audit(req, status === "open" ? "comment.reopened" : "comment.dismissed", "comment", id);
  res.json({ ok: true });
});
