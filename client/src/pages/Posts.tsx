import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, useLoad } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useToast } from "../components/Toast";
import { ago, bizToday, BUSINESS_TZ_LABEL, fmtBiz, POST_STATUS } from "../lib/format";
import { ExportMenu, ImportModal, postsDoc, type ExportablePost } from "../components/ExportImport";
import { Button, Empty, LinkButton, LoadError, Modal, PageHead, SearchInput, Skeleton, StatusTag, tabPanel, Tabs, Tag, TextField } from "../components/ui";
import { PLATFORM, PlatformIcon, platformsOf, type Target } from "../components/Platforms";
import "../styles/posts.css";

interface PostRow {
  id: number;
  title: string;
  message: string;
  status: string;
  scheduled_at: string | null;
  published_at: string | null;
  updated_at: string;
  campaign_name: string | null;
  created_by_name: string | null;
  ai_generated: boolean;
  last_error: string | null;
  attempts: number;
  targets?: Target[] | null;
}

const VIEWS = {
  all: { label: "All", statuses: "" },
  drafts: { label: "Drafts", statuses: "draft,changes_requested" },
  review: { label: "In review", statuses: "in_review" },
  ready: { label: "Approved", statuses: "approved" },
  scheduled: { label: "Scheduled", statuses: "scheduled,publishing" },
  published: { label: "Published", statuses: "published" },
  failed: { label: "Failed", statuses: "failed" },
  cancelled: { label: "Cancelled", statuses: "cancelled" },
} as const;
type View = keyof typeof VIEWS;
const VIEW_KEYS = Object.keys(VIEWS) as View[];
/** Posts with a planned time that aren't scheduled yet. */
const PLANNED = ["draft", "changes_requested", "in_review", "approved"];
/** Posts loaded at a time; "Show more" loads the next page. */
const PAGE = 100;

/**
 * `?status=` accepts a tab name (drafts, review, …) or post statuses (failed, in_review, "draft,changes_requested").
 * Returns the tab to highlight and the statuses to load.
 */
function resolveFilter(raw: string | null): { view: View | null; statuses: string } {
  const v = (raw ?? "").trim();
  if (!v || v === "all") return { view: "all", statuses: "" };
  if (VIEW_KEYS.includes(v as View)) return { view: v as View, statuses: VIEWS[v as View].statuses };
  const list = v.split(",").map((s) => s.trim()).filter((s) => s in POST_STATUS);
  if (!list.length) return { view: "all", statuses: "" };
  const norm = [...list].sort().join(",");
  const match = VIEW_KEYS.find((k) => VIEWS[k].statuses && VIEWS[k].statuses.split(",").sort().join(",") === norm);
  if (match) return { view: match, statuses: VIEWS[match].statuses };
  // A single status that belongs to one tab (e.g. "draft" or "publishing"): show that tab but only that status.
  const owner = list.length === 1 ? VIEW_KEYS.find((k) => VIEWS[k].statuses.split(",").includes(list[0])) : undefined;
  return { view: owner ?? null, statuses: list.join(",") };
}

export function PostsPage() {
  const { can } = useAuth();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const filter = resolveFilter(params.get("status"));
  /** ?for=me (from the "waiting for your approval" badge): only posts this person may approve. */
  const forMe = (["me", "signoff", "waiting"] as const).find((v) => v === params.get("for"));
  const q = params.get("q") ?? "";
  /** ?overdue=1: only posts whose planned time passed without being approved and scheduled. */
  const overdue = params.get("overdue") === "1" ? "1" : undefined;
  const [search, setSearch] = useState(q);

  // Keep the box in sync with back/forward
  // (Left alone when it only differs by spaces at the ends, so a space being typed doesn't vanish.)
  useEffect(() => setSearch((cur) => (cur.trim() === q ? cur : q)), [q]);

  // Debounce typing: update the URL (and so the query) 300 ms after the last key.
  useEffect(() => {
    if (search.trim() === q) return;
    const t = setTimeout(() => {
      setParams(
        (p) => {
          const n = new URLSearchParams(p);
          // Without spaces at either end (the server would search for them too).
          if (search.trim()) n.set("q", search.trim());
          else n.delete("q");
          return n;
        },
        { replace: true },
      );
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const setView = (v: View) =>
    setParams((p) => {
      const n = new URLSearchParams(p);
      if (v === "all") n.delete("status");
      else n.set("status", v);
      n.delete("for");
      // A tab is a fresh view: "past their planned time" doesn't carry over into it.
      n.delete("overdue");
      return n;
    });
  const showAllInTab = () =>
    setParams((p) => {
      const n = new URLSearchParams(p);
      n.delete("for");
      return n;
    });

  const counts = useLoad(() => api<{ counts: Record<string, number>; overdue?: number }>("/posts/counts"), []);
  // As JSON, so a search containing "|" (or anything else) can't be mistaken for another part of the key.
  const filterKey = JSON.stringify([filter.statuses, q, forMe ?? "", overdue ?? ""]);
  // The pharmaceutical team's queue: wording that waits on their sign-off.
  const badges = useLoad(() => (can("posts.compliance_signoff") ? api<{ signoff?: number }>("/status/badges") : Promise.resolve(null)), [filter.statuses, forMe]);
  const signoffN = badges.data?.signoff ?? 0;
  const setOverdue = (on: boolean) =>
    setParams((p) => {
      const n = new URLSearchParams(p);
      if (on) {
        n.set("overdue", "1");
        n.delete("status");
      } else n.delete("overdue");
      return n;
    });
  const { data, error, loading, reload } = useLoad(
    () =>
      api<{ posts: PostRow[]; hasMore?: boolean }>("/posts", { query: { status: filter.statuses, q, for: forMe, overdue, limit: PAGE } }).then((r) => ({
        key: filterKey,
        posts: r.posts,
        hasMore: !!r.hasMore,
      })),
    [filterKey],
  );
  /** Further pages from "Show more", kept only for the first page they continue (a new tab, search or reload starts over). */
  const [more, setMore] = useState<{ base: unknown; posts: PostRow[]; hasMore: boolean } | null>(null);
  const [moreBusy, setMoreBusy] = useState(false);
  const extra = more && more.base === data ? more : null;
  // Rows from a different tab are never shown while the new tab loads; a new search on the same tab just dims them.
  const loadedKey = data ? (JSON.parse(data.key) as string[]) : null;
  const sameTab = !!loadedKey && loadedKey[0] === filter.statuses && loadedKey[3] === (overdue ?? "");
  const rows = data && sameTab ? (extra ? [...data.posts, ...extra.posts] : data.posts) : null;
  const hasMore = extra ? extra.hasMore : !!data?.hasMore;
  const showMore = async () => {
    if (!data || !rows) return;
    setMoreBusy(true);
    try {
      const r = await api<{ posts: PostRow[]; hasMore?: boolean }>("/posts", { query: { status: filter.statuses, q, for: forMe, overdue, limit: PAGE, offset: rows.length } });
      // Skip any post already listed (the order can shift if someone edits a post meanwhile).
      const seen = new Set(rows.map((p) => p.id));
      setMore({ base: data, posts: [...(extra?.posts ?? []), ...r.posts.filter((p) => !seen.has(p.id))], hasMore: !!r.hasMore });
    } catch (e) {
      toast.err("Couldn't load more posts", (e as Error).message);
    } finally {
      setMoreBusy(false);
    }
  };

  const c = counts.data?.counts ?? {};
  const n = (statuses: string) => (statuses ? statuses.split(",").reduce((s, k) => s + (c[k] ?? 0), 0) : Object.values(c).reduce((s, v) => s + v, 0));
  const linkState = { from: { to: `/posts${params.toString() ? `?${params.toString()}` : ""}`, label: "Posts" } };
  const tableRef = useRef<HTMLDivElement>(null);
  const [importOpen, setImportOpen] = useState(false);
  const viewLabel = filter.view ? VIEWS[filter.view].label : "Filtered";
  // Exports everything matching the current tab and search (up to 500), not just what fits on screen.
  const buildExport = async () => {
    const r = await api<{ posts: ExportablePost[] }>("/posts", { query: { status: filter.statuses, q, for: forMe, overdue, limit: 500 } });
    const sub = `${viewLabel} posts${overdue ? " past their planned time" : ""}${q ? ` matching "${q}"` : ""} · ${r.posts.length} post${r.posts.length === 1 ? "" : "s"} · exported ${fmtBiz(new Date().toISOString())} (${BUSINESS_TZ_LABEL})`;
    return postsDoc(r.posts, "Posts", sub, `posts-${(filter.view ?? "filtered").toLowerCase()}-${bizToday()}`);
  };
  // ---- Several posts at once: move them by a number of days, or put approved ones in the queue.
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [shiftOpen, setShiftOpen] = useState(false);
  const [shiftDays, setShiftDays] = useState("7");
  const [bulkBusy, setBulkBusy] = useState<string | null>(null);
  /** Moving several posts: the ones that would land on a no-post date, listed so someone can decide. */
  const [blackoutHits, setBlackoutHits] = useState<{ id: number; title: string; error: string }[] | null>(null);
  useEffect(() => setPicked(new Set()), [filterKey]);
  const canBulk = can("posts.edit");
  const pickedRows = (rows ?? []).filter((p) => picked.has(p.id));
  const toggle = (id: number) =>
    setPicked((cur) => {
      const n = new Set(cur);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const allPicked = !!rows?.length && rows.every((p) => picked.has(p.id));
  /** override: move the ones on a no-post date anyway (someone who can approve posts). only: just these posts. */
  async function bulk(kind: "shift" | "queue", override = false, only?: number[]) {
    setBulkBusy(kind);
    try {
      const ids = only ?? [...picked];
      type Err = { id: number; title: string; error: string; blackout?: boolean };
      const r =
        kind === "shift"
          ? await api<{ moved: number[]; errors: Err[]; warnings?: { id: number; title: string; warning: string }[] }>("/posts/bulk/shift", { body: { ids, days: Number(shiftDays), ...(override ? { override: true } : {}) } })
          : await api<{ queued: { id: number }[]; errors: Err[] }>("/posts/bulk/queue", { body: { ids: pickedRows.filter((p) => p.status === "approved").map((p) => p.id) } });
      const done = "moved" in r ? r.moved.length : r.queued.length;
      const verb = kind === "shift" ? "moved" : "queued";
      if (done) toast.ok(`${done} post${done === 1 ? "" : "s"} ${verb}`);
      // Planned posts moved onto a no-post date: moved, but said so (they're held on that date when scheduled).
      const onNoPost = "warnings" in r ? (r.warnings ?? []) : [];
      if (onNoPost.length)
        toast.warn(
          `${onNoPost.length} moved onto a no-post date`,
          onNoPost.slice(0, 4).map((w) => `"${w.title}": ${w.warning}`).join(" "),
        );
      // Landing on a no-post date: listed in the dialog to decide on (not just an error).
      const hits = kind === "shift" ? r.errors.filter((e) => e.blackout) : [];
      const rest = r.errors.filter((e) => !hits.includes(e));
      if (rest.length) toast.err(`${rest.length} couldn't be ${verb}`, rest.slice(0, 4).map((e) => `"${e.title}": ${e.error}`).join(" "));
      setPicked(new Set());
      setBlackoutHits(hits.length ? hits : null);
      if (!hits.length) setShiftOpen(false);
      void reload();
      void counts.reload();
      void badges.reload();
    } catch (e) {
      toast.err("That didn't work", (e as Error).message);
    } finally {
      setBulkBusy(null);
    }
  }
  const shiftN = Number(shiftDays);
  const shiftOk = Number.isInteger(shiftN) && shiftN !== 0 && Math.abs(shiftN) <= 365;

  const customLabel = !filter.view || filter.statuses !== VIEWS[filter.view].statuses ? filter.statuses.split(",").map((s) => POST_STATUS[s]?.label ?? s).join(", ") : null;

  return (
    <>
      <PageHead
        title="Posts"
        sub="Every post goes draft → review (and the pharmaceutical team's sign-off when the compliance check asks for it) → approved → scheduled. Editing an approved post sends it back for approval."
        actions={
          <>
            <ExportMenu build={buildExport} pngTarget={() => tableRef.current} />
            {can("posts.edit") && (
              <Button icon="upload" onClick={() => setImportOpen(true)}>
                Import
              </Button>
            )}
            {can("posts.edit") && (
              <LinkButton to="/posts/new" variant="primary" icon="plus">
                New post
              </LinkButton>
            )}
          </>
        }
      />
      <Tabs idBase="posts" value={(filter.view ?? null) as View | null} onChange={setView} tabs={VIEW_KEYS.map((v) => ({ value: v, label: VIEWS[v].label, n: n(VIEWS[v].statuses) }))} />
      {importOpen && (
        <ImportModal
          onClose={() => setImportOpen(false)}
          onDone={() => {
            void reload();
            void counts.reload();
            void badges.reload();
          }}
        />
      )}
      {shiftOpen && (
        <Modal
          title={blackoutHits ? "Some scheduled posts would land on a no-post date" : `Move ${picked.size} post${picked.size === 1 ? "" : "s"}`}
          onClose={() => setShiftOpen(false)}
          actions={
            blackoutHits ? (
              <>
                <Button variant="quiet" onClick={() => setShiftOpen(false)}>
                  Leave them where they are
                </Button>
                {can("posts.approve") && (
                  <Button variant="primary" loading={bulkBusy === "shift"} onClick={() => void bulk("shift", true, blackoutHits.map((h) => h.id))}>
                    Move them anyway
                  </Button>
                )}
              </>
            ) : (
              <>
                <Button variant="quiet" onClick={() => setShiftOpen(false)}>
                  Cancel
                </Button>
                <Button variant="primary" loading={bulkBusy === "shift"} disabled={!shiftOk} onClick={() => void bulk("shift")}>
                  Move {shiftOk ? `${Math.abs(shiftN)} day${Math.abs(shiftN) === 1 ? "" : "s"} ${shiftN > 0 ? "later" : "earlier"}` : ""}
                </Button>
              </>
            )
          }
        >
          {blackoutHits ? (
            <div className="stackv">
              <p className="muted mt0">
                {blackoutHits.length === 1 ? "This scheduled post wasn't" : `These ${blackoutHits.length} scheduled posts weren't`} moved:{" "}
                {blackoutHits.length === 1 ? "it" : "they"} would go out on a no-post date.
              </p>
              <ul className="mt0">
                {blackoutHits.map((h) => (
                  <li key={h.id}>
                    <b>{h.title}</b>: {h.error}
                  </li>
                ))}
              </ul>
              <p className="note mt0">
                {can("posts.approve")
                  ? "Move them anyway if they really must go out then, or leave them and pick other days one by one."
                  : "Only someone who can approve posts can move a scheduled post onto a no-post date. Leave them, or pick other days one by one."}
              </p>
            </div>
          ) : (
          <div className="stackv">
            <TextField
              label="Days to move them by"
              value={shiftDays}
              inputMode="numeric"
              onChange={(e) => setShiftDays(e.target.value.replace(/[^\d-]/g, ""))}
              hint="Use a minus sign to move them earlier (-3). Each post keeps its time of day."
              autoFocus
            />
            <p className="note mt0">
              Planned posts just move (if one lands on a no-post date, you'll be told, and it won't go out that day unless someone allows it when scheduling). Scheduled ones
              are rescheduled{can("posts.schedule") ? "" : " (only people who can schedule can move those)"}; a scheduled one that would land on a no-post date is listed
              after, so you can decide. Ones that would land in the past aren't moved. Published posts don't move.
            </p>
          </div>
          )}
        </Modal>
      )}
      <div
        className="table-wrap mt16"
        ref={tableRef}
        // A custom filter isn't one of the tabs: the list is then labelled by what it shows, not tied to a tab.
        {...(filter.view ? tabPanel("posts", filter.view) : { role: "region", "aria-label": `Posts: ${customLabel ?? "filtered"}`, tabIndex: 0 })}
      >
        <div className="toolbar">
          <SearchInput value={search} onChange={setSearch} placeholder="Search posts" />
          {customLabel && (
            <span className="row" style={{ gap: 6 }}>
              <Tag tone="outline">Showing: {customLabel}</Tag>
              <Button size="sm" variant="quiet" onClick={() => setView("all")}>
                Show all
              </Button>
            </span>
          )}
          {overdue ? (
            <span className="row" style={{ gap: 6 }}>
              <Tag tone="bad">Past their planned time</Tag>
              {can("posts.edit") && <span className="note mt0">Tick them and use Move dates, or open each one to approve it and pick a new time.</span>}
              <Button size="sm" variant="quiet" onClick={() => setOverdue(false)}>
                Show all
              </Button>
            </span>
          ) : (
            // For the people who can do something about it.
            !!counts.data?.overdue && can("posts.edit") && (
              <button type="button" className="overdue-link" onClick={() => setOverdue(true)}>
                {counts.data.overdue} post{counts.data.overdue === 1 ? " is" : "s are"} past {counts.data.overdue === 1 ? "its" : "their"} planned time and won't go out. Show them
              </button>
            )
          )}
          {!forMe && can("posts.compliance_signoff") && !!signoffN && (
            <Button
              size="sm"
              variant="soft"
              icon="shield"
              onClick={() =>
                setParams((p) => {
                  const n = new URLSearchParams(p);
                  n.set("status", "review");
                  n.set("for", "signoff");
                  return n;
                })
              }
            >
              {signoffN} need{signoffN === 1 ? "s" : ""} your sign-off
            </Button>
          )}
          {forMe && (
            <span className="row" style={{ gap: 6 }}>
              <Tag tone="outline">{forMe === "signoff" ? "Waiting on the pharmaceutical team's sign-off" : forMe === "waiting" ? "Waiting on you" : "Only posts you can approve"}</Tag>
              <Button size="sm" variant="quiet" onClick={showAllInTab}>
                {forMe === "signoff" ? "Show all in review" : forMe === "waiting" ? "Show all posts" : "Show everyone's"}
              </Button>
            </span>
          )}
          {picked.size > 0 && (
            <span className="row bulk-bar" style={{ gap: 6 }}>
              <b className="small">{picked.size} selected</b>
              <Button
                size="sm"
                variant="secondary"
                icon="cal"
                onClick={() => {
                  setBlackoutHits(null);
                  setShiftOpen(true);
                }}
              >
                Move dates
              </Button>
              {can("posts.schedule") && (
                <Button size="sm" variant="secondary" icon="list" loading={bulkBusy === "queue"} disabled={!pickedRows.some((p) => p.status === "approved")} onClick={() => void bulk("queue")}>
                  Add approved to queue
                </Button>
              )}
              <Button size="sm" variant="quiet" onClick={() => setPicked(new Set())}>
                Clear
              </Button>
            </span>
          )}
        </div>
        {error && (
          <div style={{ padding: 16 }}>
            <LoadError error={error} retry={reload} />
          </div>
        )}
        {!rows ? (
          loading || !error ? (
            <div style={{ padding: 18 }}>
              <Skeleton />
            </div>
          ) : null
        ) : rows.length ? (
          <div className={`table-scroll ${loading ? "posts-loading" : ""}`} aria-busy={loading || undefined}>
            <table className="posts-table">
              <thead>
                <tr>
                  {canBulk && (
                    <th className="pick">
                      <input type="checkbox" aria-label="Select all posts shown" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(rows.map((p) => p.id)))} />
                    </th>
                  )}
                  <th>Post</th>
                  <th className="hide-sm">Campaign</th>
                  <th>Status</th>
                  <th>When ({BUSINESS_TZ_LABEL})</th>
                  <th className="hide-sm">Author</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={p.id} className={picked.has(p.id) ? "picked" : undefined}>
                    {canBulk && (
                      <td className="pick">
                        <input type="checkbox" aria-label={`Select "${p.title}"`} checked={picked.has(p.id)} onChange={() => toggle(p.id)} />
                      </td>
                    )}
                    <td>
                      <Link className="name" to={`/posts/${p.id}`} state={linkState}>
                        {p.title}
                      </Link>
                      <span className="sub clamp">{p.message}</span>
                      <span className="pf-row" aria-label={`Posts to ${platformsOf(p).map((k) => PLATFORM[k].short).join(", ")}`}>
                        {platformsOf(p).map((k) => (
                          <PlatformIcon key={k} p={k} size={16} />
                        ))}
                      </span>
                    </td>
                    <td className="hide-sm">{p.campaign_name ? <Tag tone="outline">{p.campaign_name}</Tag> : <span className="muted">—</span>}</td>
                    <td>
                      <StatusTag map={POST_STATUS} value={p.status} />
                      {p.status === "failed" && <div className="sub" style={{ color: "var(--bad)", maxWidth: 240 }}>{p.last_error}</div>}
                      {p.status === "scheduled" && p.attempts > 0 && <div className="sub">Retry {p.attempts} pending</div>}
                    </td>
                    <td className="nowrap">
                      {p.published_at ? fmtBiz(p.published_at) : p.scheduled_at ? fmtBiz(p.scheduled_at) : <span className="muted">Not scheduled</span>}
                      {/* Planned for a time that has passed, still not approved and scheduled: it won't go out. */}
                      {!p.published_at && p.scheduled_at && PLANNED.includes(p.status) && new Date(p.scheduled_at).getTime() < Date.now() && (
                        <div className="sub" style={{ color: "var(--bad)" }}>Planned time has passed</div>
                      )}
                      <div className="sub">Edited {ago(p.updated_at)}</div>
                    </td>
                    <td className="nowrap hide-sm posts-author">
                      <span className="sm-only">By </span>
                      {p.created_by_name ?? "—"}
                      {p.ai_generated && <div className="sub">AI draft</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="spread" style={{ padding: "12px 16px" }}>
              <span className="note mt0">
                Showing {rows.length}
                {!q && !forMe && filter.view && n(filter.statuses) > rows.length ? ` of ${n(filter.statuses)}` : ""} post
                {rows.length === 1 && (q || forMe || !(n(filter.statuses) > 1)) ? "" : "s"}
              </span>
              {hasMore && (
                <Button size="sm" variant="secondary" loading={moreBusy} disabled={loading} onClick={() => void showMore()}>
                  Show more
                </Button>
              )}
            </div>
          </div>
        ) : (
          <Empty
            title={q ? "No posts match your search" : forMe || overdue ? "All clear" : "No posts here"}
            action={
              can("posts.edit") && !q && !forMe && !overdue && (!filter.view || filter.view === "all" || filter.view === "drafts") ? (
                <LinkButton to="/posts/new" variant="primary" size="sm" icon="plus">
                  New post
                </LinkButton>
              ) : undefined
            }
          >
            {q
              ? "Try other words, or look in another tab."
              : forMe === "signoff"
                ? "Nothing is waiting for your sign-off."
                : forMe === "waiting"
                  ? "Nothing is waiting on you right now."
                  : forMe === "me"
                    ? "Nothing is waiting for your approval."
                    : overdue
                      ? "No posts are past their planned time."
                      : filter.view === "review"
                  ? "Nothing is waiting for approval."
                  : filter.view === "failed"
                    ? "Nothing has failed to publish."
                    : filter.view === "scheduled"
                      ? "Nothing is scheduled."
                      : filter.view === "ready"
                        ? "No approved posts are waiting to be scheduled."
                        : filter.view === "published"
                          ? "Nothing has been published yet."
                          : filter.view === "cancelled"
                            ? "No cancelled posts."
                            : filter.view === "drafts"
                              ? "No drafts."
                              : can("posts.edit")
                                ? "Posts you create or save from the AI studio appear here."
                                : "Nothing here yet. Posts the team writes appear here."}
          </Empty>
        )}
      </div>
    </>
  );
}
