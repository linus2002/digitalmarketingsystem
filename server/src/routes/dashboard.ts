import { Router } from "express";
import { one, q } from "../lib/db.js";
import { userCan } from "../middleware/auth.js";
import { notOwnWorkSql } from "../services/fourEyes.js";
import { signoffQueue } from "../services/signoff.js";

// One call for the home screen; each block is included only if the user may see it.
export const dashboardRouter = Router();

dashboardRouter.get("/", async (req, res) => {
  const out: Record<string, unknown> = {};
  const uid = req.user!.id;

  if (userCan(req, "posts.view")) {
    out.posts = await one(
      `SELECT count(*) FILTER (WHERE status='scheduled' AND scheduled_at < now() + interval '7 days')::int AS scheduled_week,
              count(*) FILTER (WHERE status='published' AND published_at >= (date_trunc('month', now() AT TIME ZONE 'Asia/Manila') AT TIME ZONE 'Asia/Manila'))::int AS published_month,
              count(*) FILTER (WHERE status='in_review')::int AS in_review,
              count(*) FILTER (WHERE status='failed')::int AS failed,
              count(*) FILTER (WHERE status IN ('draft','changes_requested') AND created_by=$1)::int AS my_drafts
       FROM posts`,
      [uid],
    );
    out.upcoming = await q(
      "SELECT id, title, scheduled_at, status FROM posts WHERE status='scheduled' AND scheduled_at >= now() - interval '1 hour' ORDER BY scheduled_at LIMIT 5",
    );
    // What this person can act on: failed posts only for those who can retry them; posts in review only for approvers,
    // and not their own work (the two-person rule applies to administrators too, unless nobody else could approve).
    const attention = `FROM posts p
       WHERE (p.status='failed' AND $3) OR (p.status='in_review' AND $1 AND ${notOwnWorkSql("$2", "posts.approve")}) OR (p.status='changes_requested' AND p.created_by=$2)`;
    const attParams = [userCan(req, "posts.approve"), uid, userCan(req, "posts.schedule")];
    out.attentionPosts = await q(`SELECT p.id, p.title, p.status, p.last_error, p.updated_at ${attention} ORDER BY p.updated_at DESC LIMIT 6`, attParams);
    out.attentionPostsTotal = (await one<{ n: number }>(`SELECT count(*)::int AS n ${attention}`, attParams))?.n ?? 0;
    // The pharmaceutical team: wording waiting on their sign-off (posts already listed above aren't repeated).
    if (userCan(req, "posts.compliance_signoff")) {
      const ids = await signoffQueue(uid);
      // Every post already counted above (not just the six shown) is left out, so nothing counts twice.
      const shown = new Set((await q<{ id: number }>(`SELECT p.id ${attention}`, attParams)).map((p) => p.id));
      const fresh = ids.filter((id) => !shown.has(id));
      out.signoffPosts = fresh.length ? await q("SELECT id, title, updated_at FROM posts WHERE id = ANY($1::int[]) ORDER BY updated_at DESC LIMIT 6", [fresh]) : [];
      out.signoffTotal = fresh.length;
      // Everything in the sign-off list (/posts?for=signoff), for "See all N" links that open it.
      out.signoffAll = ids.length;
    }
  }
  if (userCan(req, "analytics.view")) {
    out.engagement = await one(
      `SELECT COALESCE(sum(reach),0)::int AS reach, COALESCE(sum(reactions + comments + shares),0)::int AS engagement, count(*)::int AS posts
       FROM fb_page_posts WHERE created_time >= now() - interval '28 days'`,
    );
  }
  if (userCan(req, "trends.view")) {
    const t = await one("SELECT topics, created_at FROM trend_snapshots ORDER BY created_at DESC LIMIT 1");
    out.trends = t ? { at: t.created_at, topics: (t.topics as unknown[]).slice(0, 5) } : null;
  }
  if (userCan(req, "leads.view")) {
    const all = userCan(req, "leads.view_all");
    // An agent's scope: inquiries assigned to them, plus unassigned ones they could claim
    // (consented, and not waiting on pharmaceutical review). Counts and the attention list use the same scope.
    const scope = `($1 OR assigned_to=$2 OR (assigned_to IS NULL AND consent_given AND NOT needs_review))`;
    out.leads = await one(
      `SELECT count(*) FILTER (WHERE status IN ('new','in_progress','waiting_customer'))::int AS open,
              count(*) FILTER (WHERE needs_review AND status NOT IN ('closed','opted_out') AND anonymized_at IS NULL
                                 -- same rule as the Inquiries list: not before consent, except deletion requests
                                 AND (status NOT IN ('awaiting_consent','collecting') OR ($1 AND category='privacy_request')))::int AS needs_review,
              count(*) FILTER (WHERE follow_up_at < now() AND status IN ('new','in_progress','waiting_customer'))::int AS overdue,
              count(*) FILTER (WHERE status='new')::int AS new
       FROM leads WHERE ${scope}`,
      [all, uid],
    );
    // "Waiting on you" is the person's own inquiries (everything, for people who see all of them): not the unassigned
    // ones an agent could claim, so the count matches the list Home links to (Inquiries, "Mine").
    const leadWhere = `WHERE ($1 OR assigned_to=$2) AND status IN ('new','in_progress','waiting_customer')
         AND (needs_review OR follow_up_at < now() + interval '4 hours')`;
    out.attentionLeads = await q(
      `SELECT id, medicine_name, destination_country, category, needs_review, follow_up_at, status FROM leads
       ${leadWhere}
       ORDER BY needs_review DESC, follow_up_at NULLS LAST LIMIT 6`,
      [all, uid],
    );
    out.attentionLeadsTotal = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM leads ${leadWhere}`, [all, uid]))?.n ?? 0;
  }
  // Questions waiting in the comments, for the people who answer them: the same count (and list) as the sidebar badge,
  // so Home never says "all caught up" while the badge says otherwise.
  if (userCan(req, "leads.reply")) {
    const review = userCan(req, "leads.review");
    const c = await one<{ n: number; oldest: string | null }>(
      `SELECT count(*)::int AS n, min(commented_at) AS oldest FROM social_comments WHERE status='open' AND ${review ? "needs_review" : "is_inquiry"}`,
    );
    out.attentionComments = { total: c?.n ?? 0, oldest: c?.oldest ?? null, review };
  }
  res.json(out);
});
