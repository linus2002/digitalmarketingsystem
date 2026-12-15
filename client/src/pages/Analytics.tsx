import { useState } from "react";
import { Link } from "react-router-dom";
import { api, useLoad } from "../lib/api";
import { useAuth } from "../lib/auth";
import { ago, fmtCompact, fmtDate, fmtNum } from "../lib/format";
import { useToast } from "../components/Toast";
import { LineChart } from "../components/Chart";
import { BestTimesBoard } from "../components/BestTimes";
import { PlatformStats } from "../components/PlatformStats";
import { Alert, Button, Empty, KpiCard, LinkButton, LoadError, PageHead, Seg, Skeleton, Tag } from "../components/ui";

interface SeriesData {
  metric: string;
  points: { day: string; value: number }[];
  total: number;
}
interface Overview {
  connected: boolean;
  pageName?: string;
  lastSync: {
    ok: boolean;
    at: string;
    error?: string;
    postsSynced: number;
    /** The sync stopped at its most posts: posts older than postsFrom weren't read. */
    capped?: boolean;
    postsFrom?: string | null;
    skippedMetrics: { metric: string; error: string }[];
  } | null;
  days: number;
  series: Record<"reach" | "impressions" | "engagement" | "follows" | "views", SeriesData | null>;
  postTotals: { posts: number; reactions: number; comments: number; shares: number; impressions: number; reach: number; clicks: number };
  topPosts: {
    fb_post_id: string;
    message: string | null;
    permalink_url: string | null;
    created_time: string;
    reactions: number;
    comments: number;
    shares: number;
    reach: number | null;
    impressions: number | null;
    engagement: number;
    engagement_rate: number | null;
    post_id: number | null;
    post_title: string | null;
    campaign_name: string | null;
  }[];
}

export function AnalyticsPage() {
  const { can, user } = useAuth();
  const isAdmin = user?.role === "admin";
  const toast = useToast();
  // 7, 28 or 90 days, or "Custom": any number of days from 7 to 90 (what's kept of the Page's daily numbers).
  const [days, setDays] = useState("28");
  const [custom, setCustom] = useState(false);
  const [customDays, setCustomDays] = useState("14");
  const { data, error, loading, reload } = useLoad(() => api<Overview>("/analytics/overview", { query: { days } }), [days]);
  const [syncing, setSyncing] = useState(false);
  const [synced, setSynced] = useState(0);

  async function sync() {
    setSyncing(true);
    try {
      const r = await api<{ result: { ok: boolean; postsSynced: number; error?: string }; platforms: { label: string; updated: number; error?: string }[] }>("/analytics/sync", { body: {} });
      const worked = [
        ...(data?.connected && r.result.ok ? [`Facebook ${r.result.postsSynced}`] : []),
        ...r.platforms.filter((p) => p.label !== "Facebook" && !p.error).map((p) => `${p.label} ${p.updated}`),
      ];
      // Every platform that failed is named: a green "Synced" never hides one.
      const failed = [
        ...(data?.connected && !r.result.ok ? [`Facebook: ${r.result.error ?? "failed"}`] : []),
        ...r.platforms.filter((p) => p.label !== "Facebook" && p.error).map((p) => `${p.label}: ${p.error}`),
      ];
      const done = worked.length ? `Posts updated: ${worked.join(" · ")}.` : "";
      if (!failed.length) toast.ok("Synced", done || undefined);
      else if (worked.length) toast.warn("Synced, but some platforms failed", `${done} Failed: ${failed.join(" · ")}`);
      else toast.err("Sync failed", failed.join(" · "));
      setSynced((n) => n + 1);
      await reload();
    } catch (e) {
      toast.err("Sync failed", (e as Error).message);
    } finally {
      setSyncing(false);
    }
  }

  const s = data?.series;
  const t = data?.postTotals;
  const lineSeries = [
    s?.reach && { label: "Reach", points: s.reach.points.map((p) => ({ x: p.day, y: p.value })) },
    s?.engagement && { label: "Post engagement", points: s.engagement.points.map((p) => ({ x: p.day, y: p.value })) },
  ].filter(Boolean) as { label: string; points: { x: string; y: number }[] }[];
  // When the synced history is shorter than the period picked, say from when the numbers count.
  const periodStart = new Date(Date.now() - Number(days) * 86_400_000).toISOString().slice(0, 10);
  const firstDay = s?.reach?.points[0]?.day ?? s?.impressions?.points[0]?.day ?? null;
  const pageShort = firstDay && firstDay > new Date(Date.parse(`${periodStart}T00:00:00Z`) + 2 * 86_400_000).toISOString().slice(0, 10) ? firstDay : null;
  const postsShort = data?.lastSync?.capped && data.lastSync.postsFrom && data.lastSync.postsFrom.slice(0, 10) > periodStart ? data.lastSync.postsFrom : null;

  return (
    <>
      <PageHead
        title="Analytics"
        sub={
          <>
            {data?.pageName ? `How your posts are doing on every platform, plus the Facebook Page ${data.pageName} in detail.` : "How your posts are doing on every platform, plus your Facebook Page in detail."}{" "}
            Results by campaign and publishing reliability are in <Link to="/reports">Reports</Link>.
          </>
        }
        actions={
          <>
            <Seg
              label="Period"
              value={custom ? "custom" : days}
              onChange={(v) => {
                if (v === "custom") {
                  setCustom(true);
                  // Only a valid number of days is asked for (7 to 90); otherwise back to 14.
                  const n = Number(customDays);
                  const ok = Number.isInteger(n) && n >= 7 && n <= 90;
                  if (!ok) setCustomDays("14");
                  setDays(ok ? String(n) : "14");
                } else {
                  setCustom(false);
                  setDays(v);
                }
              }}
              options={[
                { value: "7", label: "7 days" },
                { value: "28", label: "28 days" },
                { value: "90", label: "90 days" },
                { value: "custom", label: "Custom" },
              ]}
            />
            {custom && (
              <label className="row small" style={{ gap: 6, alignSelf: "center" }}>
                Last
                <input
                  className="input"
                  type="number"
                  min={7}
                  max={90}
                  style={{ width: 80 }}
                  value={customDays}
                  aria-label="Number of days (7 to 90)"
                  onChange={(e) => {
                    setCustomDays(e.target.value);
                    const n = Number(e.target.value);
                    if (Number.isInteger(n) && n >= 7 && n <= 90) setDays(String(n));
                  }}
                />
                days
              </label>
            )}
            {can("analytics.sync") && (
              <Button variant="primary" icon="refresh" loading={syncing} onClick={sync}>
                Sync now
              </Button>
            )}
          </>
        }
      />
      {error && <LoadError error={error} retry={reload} />}
      {loading && !data && <Skeleton rows={4} />}
      {data && <PlatformStats days={days} reloadKey={synced} />}
      {data && !data.connected && (
        <div className="board mt24">
          <Empty title="Connect your Facebook Page" action={can("settings.manage") ? <LinkButton to="/settings?tab=facebook" variant="primary" size="sm">Connect the Page</LinkButton> : undefined}>
            {isAdmin
              ? "Add your Page ID and Page access token in Settings. Analytics then sync every few hours."
              : "No Facebook Page is connected yet. Ask your administrator to connect it; analytics then sync every few hours."}
          </Empty>
        </div>
      )}
      {data && data.connected && (
        <>
          <h2 className="section" style={{ marginTop: 40, marginBottom: 6 }}>Facebook Page</h2>
          {data.lastSync && data.lastSync.ok && (
            <p className="note mt0" style={{ marginBottom: 14 }}>
              Last synced {ago(data.lastSync.at)}
            </p>
          )}
          {/* A failed sync means the figures below may be out of date: said as a warning, not a grey caption. */}
          {data.lastSync && !data.lastSync.ok && (
            <div style={{ marginBottom: 16 }}>
              <Alert tone="warn" title={`The last Facebook sync failed (${ago(data.lastSync.at)})`}>
                {data.lastSync.error ?? "Facebook didn't answer."} The figures below may be out of date. Press Sync now to try again.
              </Alert>
            </div>
          )}
          {data.lastSync?.skippedMetrics?.length ? (
            <div style={{ marginBottom: 16 }}>
              <Alert tone="info" title={`${data.lastSync.skippedMetrics.length} metric${data.lastSync.skippedMetrics.length > 1 ? "s" : ""} not available from Facebook`}>
                Meta renames and retires metrics between API versions; these were skipped: {data.lastSync.skippedMetrics.map((m) => m.metric).join(", ")}.{" "}
                {isAdmin ? "Adjust META_PAGE_METRICS / META_POST_METRICS in .env if needed." : "Ask your administrator if a figure you need is missing."}
              </Alert>
            </div>
          ) : null}
          <div className="grid g4">
            <KpiCard
              strong
              title="Reach"
              sub={s?.reach ? `Daily reach added up over ${days} days (someone seen on several days counts each day)` : "Added up across synced posts"}
              value={fmtCompact(s?.reach?.total ?? t?.reach)}
            />
            <KpiCard title="Views" sub={s?.impressions ? `Page, ${days} days` : "Sum of synced posts"} value={fmtCompact(s?.impressions?.total ?? t?.impressions)} />
            <KpiCard
              title="Engagement"
              sub="Reactions, comments, shares"
              value={fmtCompact((t?.reactions ?? 0) + (t?.comments ?? 0) + (t?.shares ?? 0))}
              note={t?.reach ? `${((((t.reactions + t.comments + t.shares) / t.reach) * 100) || 0).toFixed(1)}% of post reach` : undefined}
            />
            <KpiCard title="Posts" sub={`Published in ${days} days`} value={fmtNum(t?.posts)} note={`${fmtCompact(t?.shares)} shares · ${fmtCompact(t?.comments)} comments`} />
          </div>
          {(pageShort || postsShort) && (
            <div className="mt16">
              <Alert tone="info" title="Part of this period hasn't been synced">
                {pageShort ? `The Page's daily numbers start on ${fmtDate(pageShort)}. ` : ""}
                {postsShort ? `Post figures cover posts from ${fmtDate(postsShort)} on: each sync reads the latest 100 posts.` : ""}
              </Alert>
            </div>
          )}
          {/* One name per number, explained once: reach is people, views are times shown. */}
          <p className="note mt0" style={{ marginTop: 8 }}>
            Reach: how many people saw it. Views: how many times it was shown (one person can see it more than once). Posts older than 90 days keep the
            figures from their last sync: they aren't updated any more.
          </p>
          <div className="board mt24">
            <div className="spread" style={{ marginBottom: 12 }}>
              <h2 className="section">Daily trend</h2>
              {s?.follows && <Tag tone="good">{fmtNum(s.follows.total)} new follows</Tag>}
            </div>
            {lineSeries.length ? <LineChart series={lineSeries} /> : <p className="muted small">Daily Page metrics will appear after the first sync.</p>}
          </div>
          <div className="mt24">
            <BestTimesBoard />
          </div>
          <div className="table-wrap mt24">
            <div className="toolbar">
              <h2 className="section">Top posts</h2>
              <span className="sub">By engagement, last {days} days</span>
            </div>
            {data.topPosts.length ? (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Post</th>
                      <th>Published</th>
                      <th className="num">Reach</th>
                      <th className="num">Reactions</th>
                      <th className="num">Comments</th>
                      <th className="num">Shares</th>
                      <th className="num">Rate</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.topPosts.map((p) => (
                      <tr key={p.fb_post_id}>
                        <td>
                          {p.post_id ? (
                            <Link className="name" to={`/posts/${p.post_id}`} state={{ from: { to: "/analytics", label: "Analytics" } }}>
                              {p.post_title}
                            </Link>
                          ) : (
                            <span className="name">Posted on Facebook</span>
                          )}
                          <span className="sub clamp">{p.message}</span>
                          {p.campaign_name && <Tag tone="outline">{p.campaign_name}</Tag>}
                        </td>
                        <td className="nowrap">
                          {fmtDate(p.created_time)}
                          {p.permalink_url && (
                            <div className="sub">
                              <a href={p.permalink_url} target="_blank" rel="noreferrer">
                                Open
                              </a>
                            </div>
                          )}
                        </td>
                        <td className="num">{fmtNum(p.reach)}</td>
                        <td className="num">{fmtNum(p.reactions)}</td>
                        <td className="num">{fmtNum(p.comments)}</td>
                        <td className="num">{fmtNum(p.shares)}</td>
                        <td className="num">{p.engagement_rate != null ? `${p.engagement_rate}%` : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty title="No posts synced for this period">{can("analytics.sync") ? "Press Sync now, or wait for the next automatic sync." : "The numbers update automatically several times a day."}</Empty>
            )}
          </div>
        </>
      )}
    </>
  );
}
