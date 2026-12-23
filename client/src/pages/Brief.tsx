import { useEffect, useState } from "react";
import heroArt from "../../images/bgpost.png";
import { Link, useNavigate, useParams, useLocation } from "react-router-dom";
import { api, ApiError, useLoad } from "../lib/api";
import { canOpen, teamFor } from "../lib/routes";
import { useAuth } from "../lib/auth";
import { fmtDate } from "../lib/format";
import { useToast } from "../components/Toast";
import { Icon } from "../components/Icons";
import { Alert, Button, Empty, LoadError, PageHead, SelectField, Skeleton, Tag, useDocTitle } from "../components/ui";
import "../styles/digest.css";

// The morning brief: one page a day on what's working, what needs attention, and what to do next. Post ideas wait
// for approval; approving hands them to the AI bots, which write, check and schedule them.

interface Totals {
  published: number;
  failed: number;
  reach: number;
  engagement: number;
  inquiries: number;
  linkClicks: number;
}
interface Action {
  id: string;
  kind: "post" | "task";
  title: string;
  why: string;
  brief?: string;
  link?: string;
  status: "pending" | "approved" | "done" | "skipped";
  decidedBy?: string | null;
  decidedAt?: string | null;
  /** The bot batch this idea was sent to (older briefs don't have it: the brief's latest batch is used). */
  batchId?: number | null;
}
interface BriefData {
  id: number;
  day: string;
  stats: {
    yesterday: Totals;
    usual: Totals;
    measured: boolean;
    today: { scheduled: number };
    emptyDays: string[];
  };
  summary: { headline: string; working: string[]; watch: string[] };
  actions: Action[];
  written_by: string;
  ai_error: string | null;
  batch_id: number | null;
  updated_at: string;
}
interface List {
  /** written_at: when it was last written (marking a step or deciding an idea doesn't change it). */
  briefs: { id: number; day: string; headline: string; pending: number; updated_at?: string; written_at?: string | null }[];
  writing: string[];
  today: string;
  /** The last time writing today's brief failed, and why. */
  failed?: { at: string; error: string } | null;
}

/** Today in Manila by this computer's clock (only a hint to reload: the server says which day it is). */
const phTodayHere = () => new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
const n = (v: number) => new Intl.NumberFormat("en").format(v);
const dayLabel = (d: string) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" }).format(new Date(`${d}T00:00:00Z`));
const vsUsual = (cur: number, usual: number) => {
  if (!usual) return cur ? "up from none on a usual day" : "same as a usual day";
  // In words (the arrow beside it is decoration): no double "▼ -100%".
  // A daily average under one ("0.1 posts") reads as nonsense: say it in words.
  if (!cur) return `none (usually ${usual < 1 ? "less than one a day" : n(Math.round(usual))})`;
  const pct = Math.round(((cur - usual) / usual) * 100);
  return pct === 0 ? "same as a usual day" : `${Math.abs(pct)}% ${pct > 0 ? "above" : "below"} a usual day`;
};

export function BriefPage() {
  useDocTitle("Morning brief");
  const { id } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const auth = useAuth();
  const canWrite = auth.can("analytics.sync");
  const canApprove = auth.can("content.generate") && auth.can("posts.edit");
  // Marking steps done or "not now" is for people who do the work (the server refuses viewers).
  const canDecide = auth.can("posts.edit") || auth.can("posts.approve") || auth.can("leads.manage");
  const list = useLoad(() => api<List>("/briefs"), []);
  const shownId = id ? Number(id) : list.data?.briefs[0]?.id;
  const one = useLoad(() => (shownId ? api<{ brief: BriefData }>(`/briefs/${shownId}`) : Promise.resolve(null)), [shownId]);
  const [starting, setStarting] = useState(false);
  /**
   * Waiting for today's brief: done once it has been seen being written and then isn't any more. before: when today's
   * brief was last written before we asked (null = there wasn't one), so a failed rewrite isn't taken for the old one.
   * Deciding an idea or marking a step meanwhile doesn't count: only the write time is compared.
   */
  const [waiting, setWaiting] = useState<{ sawWriting: boolean; since: number; serverSince: string | null; before: string | null } | null>(null);

  const writing = list.data?.writing ?? [];
  const todayDone = list.data?.briefs.some((b) => b.day === list.data?.today);
  const reloadList = list.reload;
  const listToday = list.data?.today;
  // A page left open overnight: check again when the tab comes back and when the day changes in Manila, so yesterday's
  // brief stops offering its ideas (the server refuses them too).
  useEffect(() => {
    const onBack = () => {
      if (document.visibilityState === "visible") void reloadList();
    };
    const t = window.setInterval(() => {
      if (listToday && phTodayHere() !== listToday) void reloadList();
    }, 60_000);
    document.addEventListener("visibilitychange", onBack);
    window.addEventListener("focus", onBack);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onBack);
      window.removeEventListener("focus", onBack);
    };
  }, [listToday, reloadList]);
  // While today's brief is being written, check back; open it when it's there.
  useEffect(() => {
    if (!waiting && !writing.length) return;
    const t = window.setInterval(() => reloadList(), 4000);
    return () => window.clearInterval(t);
  }, [waiting, writing.length, reloadList]);
  useEffect(() => {
    if (!waiting || !list.data) return;
    if (writing.includes(list.data.today)) {
      if (!waiting.sawWriting) setWaiting({ ...waiting, sawWriting: true });
      return;
    }
    const row = list.data.briefs.find((b) => b.day === list.data!.today);
    const writtenAt = row?.written_at ?? null;
    // Written after the request reached the server (its own clock), or at least not the copy we had before.
    const fresh =
      !!writtenAt &&
      (waiting.serverSince ? Date.parse(writtenAt) >= Date.parse(waiting.serverSince) - 1000 : writtenAt !== waiting.before);
    // Both times are the server's (this computer's clock may be off).
    const failed =
      list.data.failed && waiting.serverSince && Date.parse(list.data.failed.at) >= Date.parse(waiting.serverSince) - 1000 ? list.data.failed : null;
    // Not seen being written yet: the list may still be from before the request (give it 20 seconds).
    if (!fresh && !failed && !waiting.sawWriting && Date.now() - waiting.since < 20_000) return;
    setWaiting(null);
    if (row && fresh) {
      toast.ok("This morning's brief is ready");
      if (row.id === shownId) one.reload();
      else nav(`/brief/${row.id}`);
    } else {
      // Nothing new was saved: say so (the brief on screen, if any, is the earlier one).
      toast.err("The brief couldn't be written", failed ? `${failed.error} Try again in a few minutes.` : "Try again in a few minutes. If it keeps failing, check that the AI is running.");
    }
  }, [waiting, writing, list.data, toast, nav, shownId, one]);

  async function writeNow() {
    setStarting(true);
    try {
      const before = list.data?.briefs.find((x) => x.day === list.data?.today)?.written_at ?? null;
      const since = Date.now();
      const r = await api<{ since?: string }>("/briefs", { body: {} });
      setWaiting({ sawWriting: false, since, serverSince: r?.since ?? null, before });
      toast.ok("Writing the brief", "This can take a minute or two with the local AI. It opens when ready.");
      list.reload();
    } catch (e) {
      toast.err("Couldn't start the brief", (e as Error).message);
    } finally {
      setStarting(false);
    }
  }

  const b = one.data?.brief;
  return (
    <>
      <PageHead
        title="Morning brief"
        sub="Every morning at 7:00 AM: what's working, what needs attention, and what to do next. Send the post ideas to the AI bots and they write them; each post is still approved before it goes out."
        actions={
          <>
            {list.data && list.data.briefs.length > 1 && (
              <SelectField
                label="Day"
                value={String(shownId ?? "")}
                onChange={(e) => nav(`/brief/${e.target.value}`)}
                options={list.data.briefs.map((x) => ({ value: x.id, label: dayLabel(x.day) }))}
              />
            )}
            {canWrite && list.data && (
              <Button
                variant={todayDone ? "quiet" : "primary"}
                icon={todayDone ? "refresh" : "spark"}
                loading={starting || !!waiting || writing.includes(list.data.today)}
                onClick={() => void writeNow()}
              >
                {writing.includes(list.data.today) || waiting ? "Writing…" : todayDone ? "Write today's again" : "Write today's brief"}
              </Button>
            )}
          </>
        }
      />
      {list.error && <LoadError error={list.error} retry={list.reload} />}
      {list.loading && !list.data ? (
        <Skeleton rows={6} />
      ) : !list.data?.briefs.length ? (
        <div className="board">
          <Empty title="No brief yet">
            The first one is written automatically at 7:00 AM.{" "}
            {canWrite ? 'Or press "Write today\'s brief" to make one now.' : "A manager can write it sooner."}
          </Empty>
        </div>
      ) : one.error ? (
        <LoadError error={one.error} retry={one.reload} />
      ) : !b ? (
        <Skeleton rows={6} />
      ) : (
        <BriefView b={b} isToday={b.day === list.data.today} canApprove={canApprove} canDecide={canDecide} onChange={() => { one.reload(); list.reload(); }} />
      )}
    </>
  );
}

function BriefView({ b, isToday, canApprove: canApproveAny, canDecide, onChange }: { b: BriefData; isToday: boolean; canApprove: boolean; canDecide: boolean; onChange: () => void }) {
  const toast = useToast();
  const { can } = useAuth();
  const location = useLocation();
  // Ideas go to the bots from today's brief only: an older brief's ideas were for its own days.
  const canApprove = canApproveAny && isToday;
  const [busy, setBusy] = useState<string | null>(null);
  const y = b.stats.yesterday;
  const u = b.stats.usual;
  const m = b.stats.measured;
  const kpis: [string, number, number, boolean][] = [
    ["Posts out yesterday", y.published, u.published, true],
    ["Reach", y.reach, u.reach, m],
    ["New inquiries", y.inquiries, u.inquiries, true],
    ["Link clicks", y.linkClicks, u.linkClicks, true],
  ];
  const ideas = b.actions.filter((a) => a.kind === "post");
  const tasks = b.actions.filter((a) => a.kind === "task");
  const pendingIdeas = ideas.filter((a) => a.status === "pending");

  async function approve(ids: string[]) {
    setBusy(ids.length > 1 ? "all" : ids[0]);
    try {
      const r = await api<{ count: number; started: boolean; note: string | null }>(`/briefs/${b.id}/approve`, { body: { ids } });
      if (r.started) toast.ok(`${r.count} idea${r.count === 1 ? "" : "s"} sent to the bots`, "They're writing, checking and scheduling them now. You'll still approve each post before it goes out.");
      else toast.ok(`${r.count} idea${r.count === 1 ? "" : "s"} added to the bots' batch`, r.note ?? undefined);
      onChange();
    } catch (e) {
      // 409: from an earlier day (the page was left open overnight) or already decided: say why and show what's current.
      if (e instanceof ApiError && e.status === 409) {
        toast.err("Couldn't send them to the bots", e.message || "This brief is from an earlier day. Send ideas from today's brief.");
        onChange();
      } else toast.err("Couldn't send them to the bots", (e as Error).message);
    } finally {
      setBusy(null);
    }
  }
  async function decide(a: Action, status: "done" | "skipped" | "pending") {
    setBusy(a.id);
    try {
      await api(`/briefs/${b.id}/actions/${encodeURIComponent(a.id)}`, { body: { status } });
      onChange();
    } catch (e) {
      toast.err("Couldn't save that", (e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const decided = (a: Action) =>
    a.status === "approved" ? (
      <Tag tone="good" dot>With the bots</Tag>
    ) : a.status === "done" ? (
      <Tag tone="good" dot>Done</Tag>
    ) : a.status === "skipped" ? (
      <Tag tone="mute">Not now</Tag>
    ) : null;

  return (
    <div className="dg stackv" style={{ gap: 20 }}>
      <div className="dg-hero-wrap">
      <img className="dg-hero-art" src={heroArt} alt="" aria-hidden="true" />
      <section className="dg-hero">
        <span className="dg-week">{isToday ? "This morning" : "Morning brief"} · {dayLabel(b.day)}</span>
        <h2>{b.summary.headline}</h2>
        <div className="dg-kpis">
          {kpis.map(([label, cur, usual, known]) => (
            <div key={label} className="dg-kpi">
              <span>{label}</span>
              <b>{known ? n(cur) : "—"}</b>
              {known ? <small className={cur < usual ? "down" : cur > usual ? "up" : ""}>{vsUsual(cur, usual)}</small> : <small>not measured yet</small>}
            </div>
          ))}
        </div>
      </section>
      </div>

      <div className="grid g2">
        <section className="board dg-list good">
          <h3>
            <Icon name="check" /> What's working
          </h3>
          <ul>
            {b.summary.working.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
        </section>
        <section className="board dg-list bad">
          <h3>
            <Icon name="alert" /> Needs attention
          </h3>
          <ul>
            {b.summary.watch.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
        </section>
      </div>

      <section className="board br-next">
        <div className="br-head">
          <div className="grow">
            <h3>What to post next</h3>
            {ideas.length > 0 && <p className="sub">Ideas you send go to the AI bots as one batch. Each post they write still needs the usual approval before it's published.</p>}
            {!isToday && canApproveAny && pendingIdeas.length > 0 && <p className="sub">From an earlier day: send ideas from today's brief instead.</p>}
          </div>
          {canApprove && pendingIdeas.length > 1 && (
            <Button size="sm" variant="primary" icon="bot" loading={busy === "all"} disabled={!!busy} onClick={() => void approve(pendingIdeas.map((a) => a.id))}>
              Send all {pendingIdeas.length}
            </Button>
          )}
        </div>
        {!ideas.length ? (
          <p className="muted mt0">
            {b.stats.emptyDays.length
              ? "No post ideas in this brief. Plan posts for the empty days in the post calendar, or write some in AI studio."
              : "No new ideas today: the next three days already have posts planned."}
          </p>
        ) : (
          <ul className="br-ideas">
            {ideas.map((a) => (
              <li key={a.id} className={a.status !== "pending" ? "decided" : ""}>
                <div className="grow">
                  <b>{a.title}</b>
                  <span className="br-why">{a.why}</span>
                  {a.brief && (
                    <details>
                      <summary>What the bots will write from</summary>
                      <p className="pre">{a.brief}</p>
                    </details>
                  )}
                  {a.decidedBy && (
                    <span className="note mt0">
                      {a.status === "approved" ? "Sent to the bots" : "Set aside"} by {a.decidedBy}
                      {a.decidedAt ? ` · ${fmtDate(a.decidedAt, true)}` : ""}
                    </span>
                  )}
                </div>
                <div className="br-acts">
                  {decided(a)}
                  {/* Only for people who can open the AI bots page; others see just "With the bots". */}
                  {a.status === "approved" && canOpen("/bots", can) && (
                    <Link
                      className="btn btn-quiet btn-sm"
                      to={(a.batchId ?? b.batch_id) ? `/bots?batch=${a.batchId ?? b.batch_id}` : "/bots"}
                      aria-label={`Open AI bots: ${a.title}`}
                    >
                      Open AI bots
                    </Link>
                  )}
                  {a.status === "pending" && canApprove && (
                    <>
                      <Button size="sm" variant="soft" icon="bot" loading={busy === a.id} disabled={!!busy} onClick={() => void approve([a.id])} aria-label={`Send to the bots: ${a.title}`}>
                        Send to the bots
                      </Button>
                      <Button size="sm" variant="quiet" disabled={!!busy} onClick={() => void decide(a, "skipped")} aria-label={`Not now: ${a.title}`}>
                        Not now
                      </Button>
                    </>
                  )}
                  {a.status === "skipped" && canApprove && (
                    <Button size="sm" variant="quiet" disabled={!!busy} onClick={() => void decide(a, "pending")} aria-label={`Undo: ${a.title}`}>
                      Undo
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="board br-next">
        <h3>Waiting on the team</h3>
        {!tasks.length ? (
          <p className="muted mt0">Nothing is waiting. Nice.</p>
        ) : (
          <ul className="br-ideas">
            {tasks.map((a) => (
              <li key={a.id} className={a.status !== "pending" ? "decided" : ""}>
                <div className="grow">
                  <b>{a.title}</b>
                  <span className="br-why">{a.why}</span>
                </div>
                <div className="br-acts">
                  {decided(a)}
                  {a.link &&
                    a.status === "pending" &&
                    // Only for people who can open that page; otherwise it's said who it's for.
                    (canOpen(a.link, can) ? (
                      <Link className="btn btn-soft btn-sm" to={a.link} aria-label={`Open: ${a.title}`} state={{ from: { to: location.pathname, label: "Morning brief" } }}>
                        Open
                      </Link>
                    ) : (
                      <span className="small muted">For {teamFor(a.link)}</span>
                    ))}
                  {/* Done / Not now only for tasks this person can act on (another team's task stays theirs). */}
                  {!canDecide || (a.link && !canOpen(a.link, can)) ? null : a.status === "pending" ? (
                    <>
                      <Button size="sm" variant="quiet" icon="check" loading={busy === a.id} disabled={!!busy} onClick={() => void decide(a, "done")} aria-label={`Done: ${a.title}`}>
                        Done
                      </Button>
                      <Button size="sm" variant="quiet" disabled={!!busy} onClick={() => void decide(a, "skipped")} aria-label={`Not now: ${a.title}`}>
                        Not now
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" variant="quiet" disabled={!!busy} onClick={() => void decide(a, "pending")} aria-label={`Undo: ${a.title}`}>
                      Undo
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {b.ai_error && b.written_by === "rules" && (
        <Alert tone="info" title="Written from the numbers">
          The AI wasn't available, so the system wrote this brief from the numbers.
        </Alert>
      )}
      <p className="note mt0">
        Numbers compare yesterday with an average day over the week before. Reach is from Facebook. Written by{" "}
        {b.written_by === "rules" ? "the system from the numbers" : b.written_by} · {fmtDate(b.updated_at, true)}
      </p>
    </div>
  );
}
