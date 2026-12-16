import { Router } from "express";
import { z } from "zod";
import { one, q } from "../lib/db.js";
import { audit } from "../lib/audit.js";
import { forbidden, intParam, notFound, parse } from "../lib/http.js";
import { errMsg, log } from "../lib/logger.js";
import { requirePerm, userCan } from "../middleware/auth.js";
import { aiRateLimit } from "../middleware/aiLimit.js";
import { approveIdeas, briefFailure, createBrief, decideAction, phToday, writingDaysAll } from "../services/brief.js";

// The morning brief: read by everyone who sees reports; post ideas are approved by people who can run the AI bots.

export const briefsRouter = Router();
const view = requirePerm("reports.view");
const approve = requirePerm("reports.view", "content.generate", "posts.edit");

briefsRouter.get("/", view, async (_req, res) => {
  const rows = await q(
    `SELECT id, to_char(day, 'YYYY-MM-DD') AS day, summary->>'headline' AS headline, updated_at, summary->>'writtenAt' AS written_at,
            (SELECT count(*) FROM jsonb_array_elements(actions) a WHERE a->>'status' = 'pending')::int AS pending
     FROM briefs ORDER BY day DESC LIMIT 60`,
  );
  // failed: the last time writing today's brief failed (on this server copy), so the page can say so instead of waiting.
  // Not while any copy is writing it again: that run decides.
  const today = phToday();
  const writing = await writingDaysAll();
  res.json({ briefs: rows, writing, today, failed: writing.includes(today) ? null : briefFailure(today) });
});

briefsRouter.get("/:id", view, async (req, res) => {
  const row = await one(
    "SELECT id, to_char(day, 'YYYY-MM-DD') AS day, stats, summary, actions, written_by, ai_error, batch_id, created_at, updated_at FROM briefs WHERE id=$1",
    [intParam(req.params.id)],
  );
  if (!row) throw notFound("Morning brief");
  res.json({ brief: row, writing: await writingDaysAll() });
});

/** Writes (or rewrites) today's brief now, in the background. */
briefsRouter.post("/", requirePerm("analytics.sync"), aiRateLimit(6, 60), async (req, res) => {
  const day = phToday();
  // since: this server's clock when the request came in, so the page compares a failure's time with the server's own
  // (a computer clock that's off would otherwise hide a failure, or show an older one).
  const since = new Date().toISOString();
  if ((await writingDaysAll()).includes(day)) return void res.status(202).json({ day, started: false, since });
  void createBrief(day, req.user!.id, { notifyTeam: false }).catch((err) => log.error("Morning brief failed", { day, error: errMsg(err) }));
  await audit(req, "report.brief_written", "brief", day);
  res.status(202).json({ day, started: true, since });
});

/** Approves post ideas: they go to the AI bots, which write, check and schedule them. */
briefsRouter.post("/:id/approve", approve, async (req, res) => {
  const id = intParam(req.params.id);
  const { ids } = parse(z.object({ ids: z.array(z.string().max(40)).min(1).max(20) }), req.body);
  const r = await approveIdeas(id, ids, req.user!);
  await audit(req, "report.brief_approved", "brief", String(id), { ideas: ids, batch: r.batchId });
  res.json(r);
});

/** A task done, or an idea or task "not now" (pending puts it back). */
briefsRouter.post("/:id/actions/:actionId", view, async (req, res) => {
  // Marking a task done or "not now" is for people who do the work: viewers only read the brief.
  if (!userCan(req, "posts.edit") && !userCan(req, "posts.approve") && !userCan(req, "leads.manage")) throw forbidden("Viewers can read the brief but not mark its steps.");
  const id = intParam(req.params.id);
  const { status } = parse(z.object({ status: z.enum(["done", "skipped", "pending"]) }), req.body);
  const actions = await decideAction(id, String(req.params.actionId).slice(0, 40), status, req.user!);
  res.json({ actions });
});
