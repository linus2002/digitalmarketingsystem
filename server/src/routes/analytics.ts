import { Router } from "express";
import { z } from "zod";
import { q } from "../lib/db.js";
import { HttpError, parse } from "../lib/http.js";
import { audit } from "../lib/audit.js";
import { getMetaPage, getSetting } from "../lib/settings.js";
import { requirePerm } from "../middleware/auth.js";
import { exclusiveSync, isSyncing, syncAnalytics } from "../services/analyticsSync.js";
import { syncPlatformStats } from "../services/platformStats.js";
import { connectedPlatforms, PLATFORM_IDS, PLATFORM_LABEL } from "../services/platforms/index.js";
import { bestTimes } from "../services/bestTimes.js";
import { checkConnection } from "../services/meta.js";

export const analyticsRouter = Router();

// Several names per figure: Meta has renamed metrics across API versions, so we take the first one present.
const SERIES = {
  reach: ["page_total_media_view_unique", "page_impressions_unique"],
  impressions: ["page_media_view", "page_impressions"],
  engagement: ["page_post_engagements"],
  follows: ["page_follows", "page_daily_follows_unique"],
  views: ["page_views_total"],
};

analyticsRouter.get("/overview", requirePerm("analytics.view"), async (req, res) => {
  const { days } = parse(z.object({ days: z.coerce.number().int().min(7).max(90).default(28) }), req.query);
  const page = await getMetaPage();
  const lastSync = await getSetting("meta.lastSync", null);

  // Meta's daily end_time is the END of the day (midnight Pacific time, e.g. 08:00 UTC the next day),
  // so the day a value belongs to is the Pacific date just before end_time.
  const rows = await q<{ metric: string; day: string; value: number }>(
    `SELECT metric, to_char((end_time - interval '1 second') AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD') AS day, value FROM page_metrics
     WHERE period='day' AND end_time >= now() - ($1 || ' days')::interval ORDER BY end_time`,
    [String(days)],
  );
  const byMetric = new Map<string, { day: string; value: number }[]>();
  for (const r of rows) byMetric.set(r.metric, [...(byMetric.get(r.metric) ?? []), { day: r.day, value: r.value }]);

  const series: Record<string, { metric: string; points: { day: string; value: number }[]; total: number } | null> = {};
  for (const [key, names] of Object.entries(SERIES)) {
    const metric = names.find((n) => byMetric.has(n));
    const points = metric ? byMetric.get(metric)! : [];
    series[key] = metric ? { metric, points, total: points.reduce((s, p) => s + p.value, 0) } : null;
  }

  const postTotals = (
    await q(
      `SELECT count(*)::int AS posts, COALESCE(sum(reactions),0)::int AS reactions, COALESCE(sum(comments),0)::int AS comments,
              COALESCE(sum(shares),0)::int AS shares, COALESCE(sum(impressions),0)::int AS impressions, COALESCE(sum(reach),0)::int AS reach,
              COALESCE(sum(clicks),0)::int AS clicks
       FROM fb_page_posts WHERE created_time >= now() - ($1 || ' days')::interval`,
      [String(days)],
    )
  )[0];

  const topPosts = await q(
    `SELECT f.*, (f.reactions + f.comments + f.shares + COALESCE(f.clicks,0)) AS engagement,
            CASE WHEN COALESCE(f.reach,0) > 0 THEN round(100.0 * (f.reactions + f.comments + f.shares) / f.reach, 2) END AS engagement_rate,
            p.id AS post_id, p.title AS post_title, c.name AS campaign_name
     FROM fb_page_posts f LEFT JOIN posts p ON p.fb_post_id = f.fb_post_id LEFT JOIN campaigns c ON c.id = p.campaign_id
     WHERE f.created_time >= now() - ($1 || ' days')::interval
     ORDER BY engagement DESC LIMIT 10`,
    [String(days)],
  );

  res.json({ connected: page.source !== "none", pageId: page.pageId, pageName: page.pageName, lastSync, days, series, postTotals, topPosts });
});

/** Best days and times to post, from the Page's own results (Philippine time). The post editor uses it too. */
analyticsRouter.get("/best-times", requirePerm("posts.view"), async (_req, res) => {
  res.json(await bestTimes());
});

analyticsRouter.get("/posts", requirePerm("analytics.view"), async (_req, res) => {
  const posts = await q(
    `SELECT f.*, (f.reactions + f.comments + f.shares + COALESCE(f.clicks,0)) AS engagement, p.id AS post_id, p.title AS post_title
     FROM fb_page_posts f LEFT JOIN posts p ON p.fb_post_id = f.fb_post_id ORDER BY f.created_time DESC LIMIT 100`,
  );
  res.json({ posts });
});

/**
 * Every platform side by side: totals per platform for posts published in the period, and the best posts across
 * all of them. Numbers come from each platform (post_stats), refreshed by the sync.
 */
analyticsRouter.get("/platforms", requirePerm("analytics.view"), async (req, res) => {
  const { days } = parse(z.object({ days: z.coerce.number().int().min(7).max(90).default(28) }), req.query);
  const since = String(days);
  const totals = await q(
    `SELECT t.platform, count(*)::int AS posts, count(s.target_id)::int AS measured,
            sum(s.views)::bigint AS views, sum(s.reach)::bigint AS reach, sum(s.likes)::bigint AS likes,
            sum(s.comments)::bigint AS comments, sum(s.shares)::bigint AS shares, sum(s.saves)::bigint AS saves,
            sum(s.clicks)::bigint AS clicks
     FROM post_targets t LEFT JOIN post_stats s ON s.target_id = t.id
     WHERE t.status='published' AND COALESCE(t.published_at, t.updated_at) >= now() - ($1 || ' days')::interval
       AND (t.external_id IS NULL OR t.external_id NOT LIKE 'dryrun_%')
     GROUP BY t.platform`,
    [since],
  );
  const top = await q(
    `SELECT t.platform, t.external_url, t.published_at, p.id AS post_id, p.title, s.views, s.reach, s.likes, s.comments,
            s.shares, s.saves, s.clicks,
            (COALESCE(s.likes,0) + COALESCE(s.comments,0) + COALESCE(s.shares,0) + COALESCE(s.saves,0)) AS engagement
     FROM post_stats s JOIN post_targets t ON t.id = s.target_id JOIN posts p ON p.id = t.post_id
     WHERE COALESCE(t.published_at, t.updated_at) >= now() - ($1 || ' days')::interval
     ORDER BY engagement DESC, COALESCE(s.views,0) DESC LIMIT 15`,
    [since],
  );
  const connected = await connectedPlatforms();
  const lastSync = await getSetting("stats.lastSync", null);
  const num = (v: unknown) => (v == null ? null : Number(v));
  res.json({
    days,
    lastSync,
    platforms: PLATFORM_IDS.map((id) => {
      const t = totals.find((r) => r.platform === id);
      return {
        id,
        label: PLATFORM_LABEL[id],
        connected: connected[id],
        posts: t?.posts ?? 0,
        measured: t?.measured ?? 0,
        views: num(t?.views), reach: num(t?.reach), likes: num(t?.likes), comments: num(t?.comments),
        shares: num(t?.shares), saves: num(t?.saves), clicks: num(t?.clicks),
      };
    }),
    top: top.map((r) => ({ ...r, views: num(r.views), reach: num(r.reach), likes: num(r.likes), comments: num(r.comments), shares: num(r.shares), saves: num(r.saves), clicks: num(r.clicks), engagement: Number(r.engagement) })),
  });
});

analyticsRouter.post("/sync", requirePerm("analytics.sync"), async (req, res) => {
  if (isSyncing()) throw new HttpError(409, "A sync is already running. The numbers update when it finishes.");
  // Pressed again within 5 minutes: the numbers can't have changed much, and each sync spends the Page's Graph allowance.
  // (Only after a sync that worked: after a failure, trying again straight away is the point.)
  const last = await getSetting<{ at?: string; ok?: boolean } | null>("meta.lastSync", null);
  const since = last?.at && last.ok !== false ? Date.now() - new Date(last.at).getTime() : Infinity;
  if (since < 5 * 60_000) throw new HttpError(429, `Synced ${Math.max(1, Math.round(since / 60_000))} min ago. Try again in a few minutes.`);
  const both = await exclusiveSync(async () => ({ result: await syncAnalytics(), platforms: await syncPlatformStats() }));
  if (!both) throw new HttpError(409, "A sync is already running. The numbers update when it finishes.");
  const { result, platforms } = both;
  await audit(req, "analytics.synced", undefined, undefined, { ok: result.ok, platforms: platforms.map((p) => ({ p: p.platform, ok: !p.error })) });
  res.json({ result, platforms });
});

analyticsRouter.get("/connection", requirePerm("analytics.view"), async (_req, res) => {
  const page = await getMetaPage();
  if (page.source === "none") return void res.json({ connected: false, reason: "No Page connected yet." });
  try {
    const info = await checkConnection();
    res.json({ connected: true, source: page.source, page: info });
  } catch (err) {
    res.json({ connected: false, source: page.source, reason: (err as Error).message });
  }
});
