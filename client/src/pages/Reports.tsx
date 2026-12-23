import { useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { api, useLoad } from "../lib/api";
import { bizToday, BUSINESS_TZ_LABEL, CAMPAIGN_STATUS, fmtCompact, fmtNum, SOURCE_LABEL } from "../lib/format";
import { BarChart } from "../components/Chart";
import { Alert, Empty, KpiCard, LoadError, PageHead, Seg, Skeleton, StatusTag, TextField } from "../components/ui";
import { ReportsNav } from "../components/ReportsNav";
import { Icon } from "../components/Icons";

interface Summary {
  from: string;
  to: string;
  totals: { published: number; failed: number; partly?: number; reach: number; impressions: number; engagement: number; shares: number; comments: number };
  attempts: { ok: number; retried: number; errors: number };
  weekly: { week: string; posts: number; reach: number; engagement: number }[];
  campaigns: { id: number; name: string; status: string; published: number; failed: number; reach: number; impressions: number; reactions: number; comments: number; shares: number; clicks: number; link_clicks: number; inquiries: number }[];
  leads: { source: string; n: number; reviewed: number }[];
}

interface LinkReport {
  totals: { clicks: number; visitors: number; links: number; inquiries: number };
  platforms: { platform: string; clicks: number; visitors: number }[];
  daily: { day: string; clicks: number }[];
  posts: { id: number; title: string; campaign_name: string | null; reach: number | null; clicks: number; visitors: number; inquiries: number }[];
  trackingProblem: string | null;
}
const PLATFORM_NAME: Record<string, string> = { facebook: "Facebook", instagram: "Instagram", twitter: "X", youtube: "YouTube", tiktok: "TikTok", linkedin: "LinkedIn" };

/** A Philippine calendar day n days from today. */
const phDay = (n: number) => {
  const d = new Date(`${bizToday()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);
/** A date worth asking for: while a year is being typed the box briefly holds years like 0002 or 0202. */
const usable = (v: string) => isDay(v) && v >= "2000-01-01" && v <= "2100-12-31";
const shortDay = (x: string) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" }).format(new Date(`${x}T00:00:00Z`));
/** The day n days after a YYYY-MM-DD day. */
const addDays = (x: string, n: number) => new Date(Date.parse(`${x}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export function ReportsPage() {
  // Starts on the same period as Analytics (the last 28 days, today included). The dates live in the address
  // (?from=…&to=…), so going back from a post or campaign returns to the same period.
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  // A missing, cleared or invalid date means the default period (the last 28 days), and that's what the boxes show.
  const rawFrom = params.get("from") ?? "";
  const rawTo = params.get("to") ?? "";
  const from = isDay(rawFrom) ? rawFrom : phDay(-27);
  const to = isDay(rawTo) ? rawTo : bizToday();
  const setRange = (f: string, t: string) =>
    setParams(
      (cur) => {
        const next = new URLSearchParams(cur);
        // A cleared box goes back to the default: nothing empty is left in the address.
        if (isDay(f)) next.set("from", f);
        else next.delete("from");
        if (isDay(t)) next.set("to", t);
        else next.delete("to");
        return next;
      },
      { replace: true },
    );
  const setFrom = (f: string) => setRange(f, isDay(rawTo) ? to : "");
  const setTo = (t: string) => setRange(isDay(rawFrom) ? from : "", t);
  // What each box holds while it's being typed in or cleared (null: the address's date). Only a whole, usable date
  // goes to the address; leaving the box with anything else shows the address's date (or the default) again.
  const [draftFrom, setDraftFrom] = useState<string | null>(null);
  const [draftTo, setDraftTo] = useState<string | null>(null);
  const rangeErr = from > to ? "The start date can't be after the end date." : null;
  // Always the dates shown, so the figures match the boxes whatever the server's own default is.
  const query = { from, to };
  const { data, error, loading, reload } = useLoad(
    () => (rangeErr ? Promise.resolve(null) : api<Summary>("/reports/summary", { query })),
    [query.from, query.to, rangeErr],
  );
  const links = useLoad(() => (rangeErr ? Promise.resolve(null) : api<LinkReport>("/reports/links", { query })), [query.from, query.to, rangeErr]);
  // The same period buttons as Analytics; picking dates by hand shows "Custom".
  const preset = to === bizToday() ? (["7", "28", "90"] as const).find((n) => from === phDay(-(Number(n) - 1))) : undefined;
  const pickPreset = (n: string) => {
    if (n === "custom") return;
    setDraftFrom(null);
    setDraftTo(null);
    setRange(phDay(-(Number(n) - 1)), bizToday());
  };
  const csvQs = new URLSearchParams(Object.entries(query).filter((e): e is [string, string] => !!e[1])).toString();

  const total = (data?.attempts.ok ?? 0) + (data?.attempts.errors ?? 0);
  // No attempts: nothing to rate (not "100%").
  const successRate = total ? (data!.attempts.ok / total) * 100 : null;
  // Weeks start on Monday; the first and last bars may only hold part of a week (the days inside the period).
  const weekly = data?.weekly ?? [];
  const partFirst = !!weekly.length && weekly[0].week < (data?.from ?? "");
  const partLast = !!weekly.length && addDays(weekly[weekly.length - 1].week, 6) > (data?.to ?? "");

  return (
    <>
      <PageHead
        title="Reports"
        sub={
          <>
            Published posts, reach and engagement by campaign, plus how reliably scheduled posts went out. Dates are {BUSINESS_TZ_LABEL}; both days are included. For
            the Page's day-by-day numbers and each platform, see <Link to="/analytics">Analytics</Link>.
          </>
        }
      />
      <ReportsNav />
      {/* Lined up on the boxes' top edge (a date box has its readout below it): the buttons sit under the labels' height. */}
      <div className="row" style={{ alignItems: "flex-start", marginBottom: 16 }}>
            <div className="ctl-offset">
            <Seg
              label="Period"
              value={preset ?? "custom"}
              onChange={pickPreset}
              options={[
                { value: "7", label: "7 days" },
                { value: "28", label: "28 days" },
                { value: "90", label: "90 days" },
                { value: "custom", label: "Custom" },
              ]}
            />
            </div>
            <TextField
              label="From"
              type="date"
              value={draftFrom ?? from}
              max={to || undefined}
              onChange={(e) => {
                setDraftFrom(e.target.value);
                if (usable(e.target.value)) setFrom(e.target.value);
              }}
              onBlur={() => setDraftFrom(null)}
              error={rangeErr}
            />
            <TextField
              label="To (included)"
              type="date"
              value={draftTo ?? to}
              min={from || undefined}
              onChange={(e) => {
                setDraftTo(e.target.value);
                if (usable(e.target.value)) setTo(e.target.value);
              }}
              onBlur={() => setDraftTo(null)}
            />
            {rangeErr ? (
              <span className="btn btn-soft ctl-offset" style={{ opacity: 0.5, cursor: "not-allowed" }} aria-disabled="true">
                <Icon name="download" />
                Export spreadsheet
              </span>
            ) : (
              <a className="btn btn-soft ctl-offset" href={`/api/reports/campaigns.csv${csvQs ? `?${csvQs}` : ""}`} title="A CSV file: opens in Excel or Google Sheets">
                <Icon name="download" />
                Export spreadsheet
              </a>
            )}
      </div>
      {error && !rangeErr && <LoadError error={error} retry={reload} />}
      {loading && !data && !rangeErr && <Skeleton rows={4} />}
      {data && (
        <>
          <div className="grid g4">
            <KpiCard
              strong
              title="Posts published"
              sub="On at least one platform, in this period"
              value={data.totals.published}
              note={
                data.totals.failed
                  ? `${data.totals.failed} failed${data.totals.partly ? ` (${data.totals.partly} of them went out on some platforms)` : ""}`
                  : "None failed"
              }
            />
            <KpiCard title="Reach" sub="Added up across posts" value={fmtCompact(data.totals.reach)} />
            <KpiCard title="Engagement" sub="Reactions, comments, shares" value={fmtCompact(data.totals.engagement)} note={data.totals.reach ? `${((data.totals.engagement / data.totals.reach) * 100).toFixed(1)}% of reach` : undefined} />
            {successRate == null ? (
              <KpiCard title="Publishing success" sub="Nothing was published in this period" value="—" />
            ) : (
              <KpiCard
                title="Publishing success"
                sub={`${data.attempts.retried} retries needed`}
                value={`${Math.round(successRate)}%`}
                ring={successRate}
                note={`${data.attempts.ok} attempts worked · ${data.attempts.errors} attempts failed (a later retry may have worked)`}
              />
            )}
          </div>
          <div className="grid g2 mt24">
            <div className="board">
              <h2 className="section" style={{ marginBottom: 12 }}>Reach by week</h2>
              <BarChart data={weekly.map((w) => ({ x: w.week, y: w.reach }))} label="Reach by week" xLabel="Week" xName={(x) => `Week of ${shortDay(x)}`} />
              {weekly.length > 0 && (
                <p className="note mb0">
                  Each bar is a week starting on Monday, labelled by that Monday.
                  {partFirst || partLast
                    ? ` The ${partFirst && partLast ? "first and last weeks are" : partFirst ? "first week is" : "last week is"} only partly in this period, so ${partFirst && partLast ? "they count" : "it counts"} fewer days.`
                    : ""}
                </p>
              )}
            </div>
            <div className="board">
              <h2 className="section" style={{ marginBottom: 12 }}>Inquiries received</h2>
              {data.leads.length ? (
                <dl className="kv">
                  {data.leads.map((l) => (
                    <div key={l.source} style={{ display: "contents" }}>
                      <dt>{SOURCE_LABEL[l.source] ?? l.source}</dt>
                      <dd>
                        <b>{l.n}</b> <span className="sub">· {l.reviewed} needed pharmaceutical review</span>
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="muted small">No inquiries in this period. (Only people who agreed to be contacted are counted.)</p>
              )}
            </div>
          </div>
          {links.data && <LinkClicks r={links.data} back={`/reports${location.search}`} />}
          {/* The link-click section failed on its own: say so instead of the section just being missing. */}
          {!links.data && links.error && !rangeErr && (
            <div className="mt24">
              <LoadError error={links.error} retry={links.reload} />
            </div>
          )}
          <div className="table-wrap mt24">
            {data.campaigns.length ? (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Campaign</th>
                      <th>Status</th>
                      <th className="num">Published</th>
                      <th className="num">Reach</th>
                      <th className="num">Views</th>
                      <th className="num">Reactions</th>
                      <th className="num">Comments</th>
                      <th className="num">Shares</th>
                      <th className="num" title="Clicks Facebook reports on the post">Facebook clicks</th>
                      <th className="num" title="Clicks on the tracked links in the campaign's posts">Link clicks</th>
                      <th className="num" title="Website inquiries from those links">Inquiries</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.campaigns.map((c) => (
                      <tr key={c.id}>
                        <td>
                          <Link className="name" to={`/campaigns/${c.id}`} state={{ from: { to: location.pathname + location.search, label: "Reports" } }}>
                            {c.name}
                          </Link>
                        </td>
                        <td>
                          <StatusTag map={CAMPAIGN_STATUS} value={c.status} />
                        </td>
                        <td className="num">{c.published}</td>
                        <td className="num">{fmtNum(c.reach)}</td>
                        <td className="num">{fmtNum(c.impressions)}</td>
                        <td className="num">{fmtNum(c.reactions)}</td>
                        <td className="num">{fmtNum(c.comments)}</td>
                        <td className="num">{fmtNum(c.shares)}</td>
                        <td className="num">{fmtNum(c.clicks)}</td>
                        <td className="num">{fmtNum(c.link_clicks)}</td>
                        <td className="num">{fmtNum(c.inquiries)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty title="No campaigns yet" />
            )}
          </div>
        </>
      )}
    </>
  );
}

/** Clicks on the tracked links in published posts, and the website inquiries they brought in. */
function LinkClicks({ r, back }: { r: LinkReport; back: string }) {
  const t = r.totals;
  return (
    <>
      <div className="spread mt24" style={{ marginBottom: 12 }}>
        <h2 className="section">Link clicks</h2>
        <span className="sub">Tracked links in published posts</span>
      </div>
      {r.trackingProblem && (
        <div style={{ marginBottom: 16 }}>
          <Alert tone="info" title="Links aren't being tracked yet">
            {r.trackingProblem}
          </Alert>
        </div>
      )}
      <div className="grid g4">
        <KpiCard strong title="Clicks" sub="People who opened a link" value={fmtCompact(t.clicks)} />
        <KpiCard title="Visitors" sub="Counted once per day: someone who clicks on 3 days counts 3 times" value={fmtCompact(t.visitors)} />
        <KpiCard title="Inquiries" sub="From the website form" value={fmtNum(t.inquiries)} note={t.clicks ? `${((t.inquiries / t.clicks) * 100).toFixed(1)}% of clicks` : undefined} />
        <KpiCard title="Links clicked" sub="Different tracked links" value={fmtNum(t.links)} />
      </div>
      <div className="grid g2 mt24">
        <div className="board">
          <h2 className="section" style={{ marginBottom: 12 }}>Clicks by day</h2>
          {r.daily.length ? <BarChart data={r.daily.map((d) => ({ x: d.day, y: d.clicks }))} label="Link clicks by day" /> : <p className="muted small">No clicks in this period.</p>}
        </div>
        <div className="board">
          <h2 className="section" style={{ marginBottom: 12 }}>By platform</h2>
          {r.platforms.length ? (
            <dl className="kv">
              {r.platforms.map((p) => (
                <div key={p.platform} style={{ display: "contents" }}>
                  <dt>{PLATFORM_NAME[p.platform] ?? p.platform}</dt>
                  <dd>
                    <b>{fmtNum(p.clicks)}</b> <span className="sub">· {fmtNum(p.visitors)} visitors (once per day)</span>
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="muted small">No clicks in this period.</p>
          )}
        </div>
      </div>
      {r.posts.length > 0 && (
        <div className="table-wrap mt24">
          <div className="toolbar">
            <h2 className="section">Posts that brought clicks</h2>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Post</th>
                  <th className="num">Clicks</th>
                  <th className="num" title="Counted once per day: someone who clicks on 3 days counts 3 times">Visitors</th>
                  <th className="num" title="Clicks per person reached on Facebook">Click rate</th>
                  <th className="num">Inquiries</th>
                </tr>
              </thead>
              <tbody>
                {r.posts.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <Link className="name" to={`/posts/${p.id}`} state={{ from: { to: back, label: "Reports" } }}>
                        {p.title}
                      </Link>
                      {p.campaign_name && <span className="sub">{p.campaign_name}</span>}
                    </td>
                    <td className="num">{fmtNum(p.clicks)}</td>
                    <td className="num">{fmtNum(p.visitors)}</td>
                    <td className="num">{p.reach ? `${((p.clicks / p.reach) * 100).toFixed(1)}%` : "—"}</td>
                    <td className="num">{fmtNum(p.inquiries)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}
