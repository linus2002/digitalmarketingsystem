import { Link } from "react-router-dom";
import { api, useLoad } from "../lib/api";
import { ago, fmtCompact, fmtDate, fmtNum } from "../lib/format";
import { Alert, Empty, LoadError, Tag } from "./ui";

// Every platform side by side (Analytics page): totals for what was posted in the period, and the best posts across
// all platforms. Numbers come from each platform's own API, refreshed by the analytics sync.

type Num = number | null;
interface PlatformRow {
  id: string;
  label: string;
  connected: boolean;
  posts: number;
  measured: number;
  views: Num;
  reach: Num;
  likes: Num;
  comments: Num;
  shares: Num;
  saves: Num;
  clicks: Num;
}
interface TopRow {
  platform: string;
  external_url: string | null;
  published_at: string | null;
  post_id: number;
  title: string;
  views: Num;
  likes: Num;
  comments: Num;
  shares: Num;
  saves: Num;
  engagement: number;
}
interface Data {
  days: number;
  lastSync: { at: string; results: { platform: string; label: string; error?: string }[] } | null;
  platforms: PlatformRow[];
  top: TopRow[];
}

const LABEL: Record<string, string> = { facebook: "Facebook", instagram: "Instagram", twitter: "X", youtube: "YouTube", tiktok: "TikTok", linkedin: "LinkedIn" };
const cell = (v: Num) => (v == null ? "—" : fmtNum(v));

export function PlatformStats({ days, reloadKey }: { days: string; reloadKey: number }) {
  const { data, error, reload } = useLoad(() => api<Data>("/analytics/platforms", { query: { days } }), [days, reloadKey]);
  // Say so when it couldn't be loaded, rather than the section quietly not being there.
  if (!data && error)
    return (
      <div className="mt24">
        <LoadError error={error} retry={reload} />
      </div>
    );
  if (!data) return null;
  const rows = data.platforms.filter((p) => p.connected || p.posts);
  const problems = data.lastSync?.results.filter((r) => r.error) ?? [];

  return (
    <>
      <div className="table-wrap mt24">
        <div className="toolbar">
          <h2 className="section">Every platform</h2>
          <span className="sub">
            Posts published in the last {days} days{data.lastSync ? ` · numbers from ${ago(data.lastSync.at)}` : ""}
          </span>
        </div>
        {problems.length > 0 && (
          <div style={{ padding: "0 16px 12px" }}>
            <Alert tone="warn" title="Some platforms didn't share their numbers">
              {problems.map((p) => (
                <div key={p.platform}>
                  <b>{p.label}:</b> {p.error}
                </div>
              ))}
            </Alert>
          </div>
        )}
        {rows.length ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Platform</th>
                  <th className="num">Posts</th>
                  <th className="num">Views</th>
                  <th className="num">Likes</th>
                  <th className="num">Comments</th>
                  <th className="num">Shares</th>
                  <th className="num">Saves</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <span className="name">{p.label}</span>
                      {!p.connected && <Tag tone="mute">Not connected</Tag>}
                      {p.posts > 0 && p.measured < p.posts && (
                        <span className="sub">
                          Numbers for {p.measured} of {p.posts} posts
                        </span>
                      )}
                    </td>
                    <td className="num">{fmtNum(p.posts)}</td>
                    <td className="num">{cell(p.views)}</td>
                    <td className="num">{cell(p.likes)}</td>
                    <td className="num">{cell(p.comments)}</td>
                    <td className="num">{cell(p.shares)}</td>
                    <td className="num">{cell(p.saves)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="No platforms connected yet">Connect your accounts in Settings → Social accounts.</Empty>
        )}
      </div>

      {data.top.length > 0 && (
        <div className="table-wrap mt24">
          <div className="toolbar">
            <h2 className="section">Best posts on every platform</h2>
            <span className="sub">Ranked by likes, comments, shares and saves added up, last {days} days</span>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Post</th>
                  <th>Where</th>
                  <th className="num">Views</th>
                  <th className="num">Likes</th>
                  <th className="num">Comments</th>
                  <th className="num">Shares</th>
                  <th className="num">Saves</th>
                </tr>
              </thead>
              <tbody>
                {data.top.map((p) => (
                  <tr key={`${p.post_id}-${p.platform}`}>
                    <td>
                      <Link className="name" to={`/posts/${p.post_id}`} state={{ from: { to: "/analytics", label: "Analytics" } }}>
                        {p.title}
                      </Link>
                      {p.published_at && <span className="sub">{fmtDate(p.published_at)}</span>}
                    </td>
                    <td className="nowrap">
                      {LABEL[p.platform] ?? p.platform}
                      {p.external_url && (
                        <div className="sub">
                          <a href={p.external_url} target="_blank" rel="noreferrer">
                            Open
                          </a>
                        </div>
                      )}
                    </td>
                    <td className="num">{p.views == null ? "—" : fmtCompact(p.views)}</td>
                    <td className="num">{cell(p.likes)}</td>
                    <td className="num">{cell(p.comments)}</td>
                    <td className="num">{cell(p.shares)}</td>
                    <td className="num">{cell(p.saves)}</td>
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
