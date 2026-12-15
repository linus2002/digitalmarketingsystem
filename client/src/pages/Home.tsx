import { useState } from "react";
import { Link } from "react-router-dom";
import { api, useLoad } from "../lib/api";
import { useAuth } from "../lib/auth";
import { ago, fmtCompact, fmtDate, POST_STATUS } from "../lib/format";
import { Icon } from "../components/Icons";
import { CaughtUpIllustration } from "../components/Illustrations";
import { Empty, GlowCard, LinkButton, LoadError, PageHead, Skeleton, StatusTag, Tag } from "../components/ui";
import type { SystemStatus } from "../components/Layout";

interface Dash {
  posts?: { scheduled_week: number; published_month: number; in_review: number; failed: number; my_drafts: number };
  upcoming?: { id: number; title: string; scheduled_at: string; status: string }[];
  attentionPosts?: { id: number; title: string; status: string; last_error: string | null; updated_at: string }[];
  /** How many there are in all (the list shows the latest few). */
  attentionPostsTotal?: number;
  /** The pharmaceutical team: posts whose wording waits on their sign-off. */
  signoffPosts?: { id: number; title: string; updated_at: string }[];
  signoffTotal?: number;
  /** Everything in the sign-off list (some may already be listed above as waiting for approval). */
  signoffAll?: number;
  attentionLeadsTotal?: number;
  engagement?: { reach: number; engagement: number; posts: number };
  trends?: { at: string; topics: { rank: number; label: string; category: string; mentions: number }[] } | null;
  leads?: { open: number; needs_review: number; overdue: number; new: number };
  attentionComments?: { total: number; oldest: string | null; review: boolean };
  attentionLeads?: { id: number; medicine_name: string | null; destination_country: string | null; category: string; needs_review: boolean; follow_up_at: string | null }[];
}

/** For administrators: is everything the team needs set up? Each line links to where it's fixed. */
/** First-run guidance for everyone but administrators: what their role does here, until they hide it. */
function GettingStarted() {
  const { user, can } = useAuth();
  const key = `home.started.${user?.id ?? 0}`;
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  });
  if (hidden) return null;
  const steps: { text: string; to: string; link: string }[] = [];
  if (can("posts.edit")) steps.push({ text: "Write a post, or plan one on the calendar, then press Send for review. Another person approves it before it goes out.", to: "/posts/new", link: "New post" });
  if (can("posts.approve")) steps.push({ text: "Posts waiting for your approval are counted next to Posts in the menu. You can't approve your own.", to: "/posts?status=in_review&for=me", link: "Waiting for you" });
  if (can("posts.compliance_signoff")) steps.push({ text: "Posts the compliance check blocks wait for your sign-off. The number next to Posts in the menu counts them.", to: "/posts?for=signoff", link: "Needs your sign-off" });
  if (can("leads.view") && !can("leads.view_all"))
    steps.push({ text: "Take an inquiry from Unassigned (open it and press Take this inquiry), then reply. Only an inquiry's owner can answer it.", to: "/leads?filter=unassigned", link: "Unassigned inquiries" });
  if (can("leads.review"))
    steps.push({ text: "Inquiries and comments flagged for review wait for you: prescription, medical and availability questions, and replies others drafted for them.", to: "/leads?filter=review", link: "Needs review" });
  else if (can("leads.view")) steps.push({ text: "Answer inquiries and comments. Prescription, medical and availability questions go to the pharmaceutical team first.", to: "/leads", link: "Inquiries" });
  if (can("reports.view") || can("analytics.view")) steps.push({ text: "See how posts are doing, and read the morning brief each day.", to: can("reports.view") ? "/brief" : "/analytics", link: can("reports.view") ? "Morning brief" : "Analytics" });
  if (!steps.length) return null;
  return (
    <div className="board mt24">
      <div className="spread">
        <h2 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>Getting started as {user?.roleLabel}</h2>
        <button
          type="button"
          className="btn btn-quiet btn-sm"
          onClick={() => {
            try {
              localStorage.setItem(key, "1");
            } catch {
              /* private mode: hidden for this visit only */
            }
            setHidden(true);
          }}
        >
          Hide
        </button>
      </div>
      <ol className="stackv mt16" style={{ paddingLeft: 18, margin: 0 }}>
        {steps.map((st) => (
          <li key={st.link}>
            {st.text} <Link to={st.to}>{st.link}</Link>
          </li>
        ))}
      </ol>
    </div>
  );
}

function SetupCard() {
  const { data: st } = useLoad(() => api<SystemStatus>("/status"), []);
  const [open, setOpen] = useState(false);
  if (!st) return null;
  const test = st.publishTestMode || st.messengerTestMode;
  const items: { ok: boolean | "info"; title: string; detail: string; to?: string; link?: string }[] = [
    {
      ok: st.ai.ready,
      title: st.ai.ready ? `AI is ready: ${st.ai.label}` : `AI isn't ready: ${st.ai.label}`,
      detail: st.ai.ready ? `Model ${st.ai.model}.` : [st.ai.problem, st.ai.fix].filter(Boolean).join(" "),
      to: "/settings?tab=system",
      link: st.ai.ready ? undefined : "Settings",
    },
    {
      ok: st.facebook.connected,
      title: st.facebook.connected ? `Facebook Page connected${st.facebook.pageName ? `: ${st.facebook.pageName}` : ""}` : "Facebook Page not connected",
      detail: st.facebook.connected ? "Posts and Messenger use this Page." : "Connect the Page so posts can be published and inquiries arrive.",
      to: "/settings?tab=facebook",
      link: st.facebook.connected ? undefined : "Connect the Page",
    },
    {
      ok: "info",
      title:
        st.publishTestMode && st.messengerTestMode
          ? "Test mode is on: nothing is sent"
          : st.publishTestMode
            ? "Posts are in test mode; Messenger replies are live"
            : st.messengerTestMode
              ? "Posts are live; Messenger replies are in test mode"
              : "Live: posts go to your social accounts and replies to Messenger",
      detail: test
        ? `${st.publishTestMode ? "Posts" : ""}${st.publishTestMode && st.messengerTestMode ? " and " : ""}${st.messengerTestMode ? "Messenger replies" : ""} are logged, not sent.${!st.publishTestMode ? " Scheduled posts are published for real." : ""} Set PUBLISH_DRY_RUN / MESSENGER_DRY_RUN in .env and restart to change this.`
        : "Set PUBLISH_DRY_RUN=true in .env to test safely.",
    },
  ];
  const todo = items.filter((i) => i.ok === false).length;
  // Test mode is already explained by the banner at the top of every page: not repeated here.
  const shown = test ? items.filter((i) => i.ok !== "info") : items;
  // Nothing to do: one line, with the details a click away.
  const collapsed = !todo && !open;
  return (
    <section className="card soft mt24" aria-labelledby="setup-h">
      <div className="spread">
        <h2 id="setup-h" style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>
          Setup
        </h2>
        {/* Not "All set" while test mode holds things back: nothing is really going out yet. */}
        <span className="row" style={{ gap: 8 }}>
          {todo ? <Tag tone="warn" dot>{todo} to do</Tag> : test ? <Tag tone="info" dot>Ready, in test mode</Tag> : <Tag tone="good" dot>All set</Tag>}
          {!todo && (
            <button type="button" className="linklike small" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
              {open ? "Hide details" : "Details"}
            </button>
          )}
        </span>
      </div>
      {!collapsed && (
      <ul className="setup-list">
        {shown.map((i) => (
          <li key={i.title}>
            <span className={`st ${i.ok === "info" ? "info" : i.ok ? "ok" : "todo"}`} aria-hidden="true">
              <Icon name={i.ok === "info" ? "info" : i.ok ? "check" : "alert"} />
            </span>
            <span className="grow">
              <b>
                <span className="sr-only">{i.ok === "info" ? "" : i.ok ? "Done: " : "To do: "}</span>
                {i.title}
              </b>
              <span className="muted small">{i.detail}</span>
              {i.to && i.link && (
                <>
                  {" "}
                  <Link to={i.to} className="small">
                    {i.link}
                  </Link>
                </>
              )}
            </span>
          </li>
        ))}
      </ul>
      )}
    </section>
  );
}

/** How many "Needs your attention" items show before "See all". */
const ATTENTION_PREVIEW = 5;
/** How many to show before "Show more": everything when only one or two more would be hidden. */
const previewOf = (n: number) => (n <= ATTENTION_PREVIEW + 2 ? n : ATTENTION_PREVIEW);

const gridFor = (n: number) => (n >= 4 ? "g4" : n === 3 ? "g3" : n === 2 ? "g2" : "");

export function HomePage() {
  const { user, can } = useAuth();
  const { data, error, loading, reload } = useLoad(() => api<Dash>("/dashboard"), []);
  // Philippine time, wherever the viewer is.
  const hour = new Date(Date.now() + 8 * 3_600_000).getUTCHours();
  const greet = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const [showAll, setShowAll] = useState(false);

  const attention = [
    ...(data?.attentionPosts ?? []).map((p) => ({
      key: `p${p.id}`,
      to: `/posts/${p.id}`,
      icon: p.status === "failed" ? ("alert" as const) : ("doc" as const),
      // The post's title first (what tells them apart on a phone); what it needs in the line below.
      title: p.title,
      meta: p.status === "failed" ? `Didn't publish · ${p.last_error ?? "Publishing failed"}` : p.status === "in_review" ? `Waiting on your approval · updated ${ago(p.updated_at)}` : `Changes asked · updated ${ago(p.updated_at)}`,
    })),
    ...(data?.signoffPosts ?? []).map((p) => ({
      key: `s${p.id}`,
      to: `/posts/${p.id}`,
      icon: "shield" as const,
      title: p.title,
      meta: `Needs your sign-off · updated ${ago(p.updated_at)}`,
    })),
    ...(data?.attentionLeads ?? []).map((l) => ({
      key: `l${l.id}`,
      to: `/leads/${l.id}`,
      icon: l.needs_review ? ("shield" as const) : ("clock" as const),
      title: l.medicine_name ?? `Inquiry INQ-${String(l.id).padStart(6, "0")}`,
      meta: `${l.needs_review ? "Needs pharmaceutical review" : "Follow-up due"} · INQ-${String(l.id).padStart(6, "0")} · ${l.destination_country ?? "country not given"}${l.follow_up_at ? ` · due ${ago(l.follow_up_at)}` : ""}`,
    })),
    // Questions in the comments: one line for all of them (it opens the same list as the sidebar badge).
    ...(data?.attentionComments?.total
      ? [
          {
            key: "comments",
            to: data.attentionComments.review ? "/comments?show=review" : "/comments",
            icon: "msg" as const,
            title: `${data.attentionComments.total} question${data.attentionComments.total === 1 ? "" : "s"} in the comments`,
            meta: `${data.attentionComments.review ? "Waiting on the pharmaceutical team" : "Waiting for an answer"}${data.attentionComments.oldest ? ` · oldest ${ago(data.attentionComments.oldest)}` : ""}`,
          },
        ]
      : []),
  ];
  // The full count (the lists hold the latest six of each), so this matches the badges in the sidebar.
  const postsMore = Math.max(0, (data?.attentionPostsTotal ?? 0) - (data?.attentionPosts?.length ?? 0));
  const leadsMore = Math.max(0, (data?.attentionLeadsTotal ?? 0) - (data?.attentionLeads?.length ?? 0));
  const signoffMore = Math.max(0, (data?.signoffTotal ?? 0) - (data?.signoffPosts?.length ?? 0));
  // The comments line stands for all of them.
  // Read-only roles can't act on anything, so they get no "Needs your attention" panel (it would always say 0).
  const canAct = can("posts.edit") || can("posts.approve") || can("posts.schedule") || can("posts.compliance_signoff") || can("leads.reply");
  const homeSub = [
    can("posts.view") && "What's planned",
    canAct && "what's waiting on you",
    can("analytics.view") && "how the Page is doing",
  ].filter(Boolean) as string[];
  const attentionTotal = attention.length + postsMore + leadsMore + signoffMore + Math.max(0, (data?.attentionComments?.total ?? 0) - 1);

  return (
    <>
      <PageHead
        title={`${greet}, ${user?.name.split(" ")[0]}`}
        docTitle="Home"
        sub={
          homeSub.length
            ? `${homeSub.length > 1 ? `${homeSub.slice(0, -1).join(", ")} and ${homeSub[homeSub.length - 1]}` : homeSub[0]}.`.replace(/^./, (c) => c.toUpperCase())
            : undefined
        }
        actions={
          <>
            {can("content.generate") && (
              <LinkButton to="/studio" icon="spark">
                Draft in AI studio
              </LinkButton>
            )}
            {can("posts.edit") && (
              <LinkButton to="/posts/new" variant="primary" icon="plus">
                New post
              </LinkButton>
            )}
          </>
        }
      />
      {error && <LoadError error={error} retry={reload} />}
      {loading && !data ? (
        <Skeleton rows={4} />
      ) : (
        data && (
          <div className="home-stack">
            {(() => {
              const kpis = (data.posts ? 2 : 0) + (data.engagement ? 1 : 0) + (data.leads ? 1 : 0);
              return kpis ? (
            <div className={`grid ${gridFor(kpis)} home-kpis`}>
              {data.posts && (
                <>
                  <GlowCard
                    tone="blue"
                    icon="cal"
                    title="Scheduled"
                    sub="Next 7 days"
                    value={data.posts.scheduled_week}
                    to="/calendar"
                    note={data.posts.in_review ? `Not counted: ${data.posts.in_review} still waiting for approval` : "Nothing waiting for approval"}
                  />
                  <GlowCard
                    tone="green"
                    icon="check"
                    title="Published"
                    sub="This month"
                    value={data.posts.published_month}
                    to={data.posts.failed && can("posts.schedule") ? "/posts?status=failed" : "/posts"}
                    note={
                      // Failed posts are for the people who can retry them; the others don't need the alarm.
                      !can("posts.schedule") ? undefined : data.posts.failed ? (
                        <span style={{ color: "var(--bad)" }}>{data.posts.failed} failed to publish: see them</span>
                      ) : (
                        "No failed posts"
                      )
                    }
                  />
                </>
              )}
              {data.engagement && (
                <GlowCard
                  tone="yellow"
                  icon="trend"
                  title="Reach"
                  sub="Added up across posts, last 28 days"
                  value={fmtCompact(data.engagement.reach)}
                  to="/analytics"
                  note={`${fmtCompact(data.engagement.engagement)} reactions, comments and shares`}
                />
              )}
              {data.leads && (
                <GlowCard
                  tone="red"
                  icon="inbox"
                  title="Open inquiries"
                  sub={`${data.leads.new} new`}
                  value={data.leads.open}
                  to="/leads"
                  tag={
                    data.leads.needs_review ? (
                      <Tag tone="warn" dot>
                        {data.leads.needs_review} need review
                      </Tag>
                    ) : (
                      <Tag tone="good" dot>
                        No reviews waiting
                      </Tag>
                    )
                  }
                  note={data.leads.overdue ? <span style={{ color: "var(--bad)" }}>{data.leads.overdue} follow-ups overdue</span> : undefined}
                />
              )}
            </div>
              ) : null;
            })()}

            {user?.role === "admin" ? <SetupCard /> : <GettingStarted />}

            <div className={`grid ${gridFor((canAct ? 1 : 0) + (data.upcoming ? 1 : 0) + (data.trends !== undefined ? 1 : 0))} mt24 home-main`}>
              {canAct && (
              <div className="panel attention">
                <div className="spread">
                  <h2 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>Needs your attention</h2>
                  <Tag tone="outline">{attentionTotal}</Tag>
                </div>
                {attention.length ? (
                  <>
                    <ul className={showAll ? "scroll" : undefined}>
                      {(showAll ? attention : attention.slice(0, previewOf(attention.length))).map((a) => (
                        <li key={a.key}>
                          <span className="ico">
                            <Icon name={a.icon} />
                          </span>
                          <Link to={a.to} title={a.title} state={{ from: { to: "/", label: "Home" } }}>
                            <b>{a.title}</b>
                            <div className="meta">{a.meta}</div>
                          </Link>
                        </li>
                      ))}
                    </ul>
                    {attention.length > previewOf(attention.length) && (
                      <button type="button" className="attention-more" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>
                        {showAll ? "Show less" : `Show ${attention.length - ATTENTION_PREVIEW} more here`}
                      </button>
                    )}
                    {(postsMore > 0 || leadsMore > 0 || signoffMore > 0) && (
                      <p className="note small">
                        {signoffMore > 0 && (
                          <>
                            <Link to="/posts?for=signoff">See all {data.signoffAll ?? data.signoffTotal} waiting for your sign-off</Link>
                            {(postsMore > 0 || leadsMore > 0) && " · "}
                          </>
                        )}
                        {postsMore > 0 && (
                          // To the list those posts are in (as the sidebar badge does), not every post.
                          <Link to="/posts?for=waiting">
                            See all {data.attentionPostsTotal} post{data.attentionPostsTotal === 1 ? "" : "s"} waiting on you
                          </Link>
                        )}
                        {postsMore > 0 && leadsMore > 0 && " · "}
                        {leadsMore > 0 && (
                          <Link to={can("leads.review") ? "/leads?filter=review" : "/leads?filter=mine"}>
                            See all {data.attentionLeadsTotal} inquir{data.attentionLeadsTotal === 1 ? "y" : "ies"} waiting on you
                          </Link>
                        )}
                      </p>
                    )}
                  </>
                ) : (
                  <div className="attention-empty">
                    <CaughtUpIllustration />
                    <b>You're all caught up</b>
                    <p className="note">Nothing needs your attention right now.</p>
                  </div>
                )}
              </div>
              )}

              {data.upcoming && (
                <div className="card soft">
                  <div className="spread">
                    <h2 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>Coming up</h2>
                    <Link to="/calendar" className="small">
                      Calendar
                    </Link>
                  </div>
                  {data.upcoming.length ? (
                    <ol className="timeline">
                      {data.upcoming.map((p) => (
                        <li key={p.id}>
                          <span className="ico">
                            <Icon name="cal" />
                          </span>
                          <div className="tl-body">
                            <Link to={`/posts/${p.id}`} className="tl-title" title={p.title} state={{ from: { to: "/", label: "Home" } }}>
                              {p.title}
                            </Link>
                            <div className="tl-meta">
                              <time dateTime={p.scheduled_at ?? undefined}>{fmtDate(p.scheduled_at, true)}</time>
                              <StatusTag map={POST_STATUS} value={p.status} />
                            </div>
                          </div>
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <Empty title="Nothing scheduled" action={can("posts.edit") ? <LinkButton to="/posts/new" size="sm" variant="primary" icon="plus">Write a post</LinkButton> : undefined}>
                      Posts appear here once they're approved and scheduled.{can("posts.edit") ? " Write one and send it for review." : ""}
                    </Empty>
                  )}
                </div>
              )}

              {data.trends !== undefined && (
                <div className="card soft">
                  <div className="spread">
                    <h2 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>Trending now</h2>
                    <Link to="/trends" className="small">
                      All topics
                    </Link>
                  </div>
                  {data.trends?.topics.length ? (
                    <>
                      <ul className="trend-items" style={{ marginTop: 14 }}>
                        {data.trends.topics.map((t) => (
                          <li key={t.rank} className="row" style={{ gap: 10 }}>
                            <span className="code">{t.rank}</span>
                            {/* Opens Trending topics, where each topic has its details and Draft buttons. */}
                            <span className="grow">{can("trends.view") ? <Link to="/trends">{t.label}</Link> : t.label}</span>
                            <Tag tone="outline">{t.category}</Tag>
                          </li>
                        ))}
                      </ul>
                      <p className="note">Updated {ago(data.trends.at)}</p>
                    </>
                  ) : (
                    <Empty title="No trends yet" action={can("trends.refresh") ? <LinkButton to="/trends" size="sm">Find trends</LinkButton> : undefined}>
                      {can("trends.refresh") ? "Scan the health news feeds to see what's being talked about." : "Trending topics appear here once the team scans the news feeds."}
                    </Empty>
                  )}
                </div>
              )}
            </div>
          </div>
        )
      )}
    </>
  );
}
