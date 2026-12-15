import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, useLoad } from "../lib/api";
import { useAuth } from "../lib/auth";
import { ago, fmtDate } from "../lib/format";
import { useToast } from "../components/Toast";
import { PlatformIcon } from "../components/Platforms";
import { CommentRulesButton } from "../components/CommentRules";
import { Button, ConfirmModal, Empty, LoadError, Modal, PageHead, Seg, Skeleton, Tabs, Tag, TextArea } from "../components/ui";
import "../styles/inquiries.css";

// Comments inbox: comments on the Facebook Page's, Instagram account's and YouTube channel's posts, questions first.

type Show = "inquiries" | "open" | "review" | "done" | "all";
type Platform = "all" | "facebook" | "instagram" | "youtube";

interface Comment {
  id: number;
  platform: "facebook" | "instagram" | "youtube";
  text: string;
  auto_note: string | null;
  author: string | null;
  post_url: string | null;
  parent_external_id: string | null;
  is_inquiry: boolean;
  needs_review: boolean;
  review_reasons: string[];
  status: "open" | "replied" | "hidden" | "dismissed";
  private_reply_at: string | null;
  public_reply_at: string | null;
  handled_by_name: string | null;
  handled_at: string | null;
  error: string | null;
  commented_at: string;
  /** Deleted on the platform by the person who wrote it: it can't be answered or reopened. */
  removed_at?: string | null;
}
interface Data {
  comments: Comment[];
  counts: { inquiries: number; open: number; review: number };
  /** How many match this tab and platform in all, and whether there are more than the ones listed. */
  total?: number;
  more?: boolean;
  lastReceivedAt: string | null;
  testMode: boolean;
  canReply: boolean;
  canReview: boolean;
}

const SHOWS: Show[] = ["inquiries", "open", "review", "done", "all"];
const PLATFORM_NAME = { facebook: "Facebook", instagram: "Instagram", youtube: "YouTube" } as const;
const PRIVATE_REPLY_MS = 7 * 86_400_000;
/** Comments per page of the list. */
const PAGE = 200;
/** The most the server lists at once (its limit); past this, another tab or platform narrows the list. */
const MAX_ROWS = 2000;

export function CommentsPage() {
  const toast = useToast();
  const { can } = useAuth();
  /** Marketing managers read comments only; answering is for the inquiry and pharmaceutical teams. */
  const canAnswer = can("leads.view");
  const [params, setParams] = useSearchParams();
  const raw = params.get("show") as Show | null;
  const show: Show = raw && SHOWS.includes(raw) ? raw : "inquiries";
  const platform = (["facebook", "instagram", "youtube"].includes(params.get("platform") ?? "") ? params.get("platform") : "all") as Platform;
  const set = (k: string, v: string | null) =>
    setParams((cur) => {
      const next = new URLSearchParams(cur);
      if (v) next.set(k, v);
      else next.delete(k);
      return next;
    });

  // ?sort=oldest: the longest-waiting first, so overdue comments aren't hidden behind newer ones.
  const sort = params.get("sort") === "oldest" ? "oldest" : "newest";
  // "Show more" raises how many are asked for; another tab, platform or order starts from the first page again.
  const [limit, setLimit] = useState(PAGE);
  useEffect(() => setLimit(PAGE), [show, platform, sort]);
  const data = useLoad(
    () => api<Data>("/comments", { query: { show, platform, sort: sort === "oldest" ? sort : undefined, limit: limit === PAGE ? undefined : limit } }),
    [show, platform, sort, limit],
  );
  const [checking, setChecking] = useState(false);

  const check = async () => {
    setChecking(true);
    try {
      const r = await api<{ added: number; errors: string[] }>("/comments/sync", { method: "POST", body: {} });
      if (r.errors.length) toast.err("Some comments couldn't be read", r.errors.join(" "));
      else toast.ok(r.added ? `${r.added} new comment${r.added === 1 ? "" : "s"}` : "No new comments");
      data.reload();
    } catch (e) {
      toast.err("Couldn't check for comments", (e as Error).message);
    } finally {
      setChecking(false);
    }
  };

  const d = data.data;
  return (
    <div className="page">
      <PageHead
        title="Comments"
        sub="Comments on your Facebook Page, Instagram and YouTube posts. Questions are listed first so nobody asking about a medicine gets missed."
        actions={
          // Read-only for marketing managers: the inbox's tools are for the people who answer.
          canAnswer && (
            <>
              <CommentRulesButton />
              <Button icon="refresh" loading={checking} onClick={check}>
                Check for new comments
              </Button>
            </>
          )
        }
      />
      {!canAnswer && <p className="note mt0" style={{ marginBottom: 12 }}>You can read the comments here; the inquiry team and the pharmaceutical team answer them.</p>}
      <div className="row" style={{ justifyContent: "space-between", marginBottom: 16 }}>
        <Tabs
          filter="Show"
          value={show}
          onChange={(v) => set("show", v === "inquiries" ? null : v)}
          tabs={[
            { value: "inquiries", label: "Questions", n: d?.counts.inquiries },
            { value: "review", label: "For the pharmaceutical team", n: d?.counts.review },
            { value: "open", label: "All open", n: d?.counts.open },
            { value: "done", label: "Done" },
            { value: "all", label: "Everything" },
          ]}
        />
        <Seg
          label="Platform"
          value={platform}
          onChange={(v) => set("platform", v === "all" ? null : v)}
          options={[
            { value: "all", label: "All" },
            { value: "facebook", label: "Facebook" },
            { value: "instagram", label: "Instagram" },
            { value: "youtube", label: "YouTube" },
          ]}
        />
        <select className="select" style={{ width: 170 }} aria-label="Order" value={sort} onChange={(e) => set("sort", e.target.value === "oldest" ? "oldest" : null)}>
          <option value="newest">Newest first</option>
          <option value="oldest">Oldest first</option>
        </select>
      </div>

      {data.error && !d ? (
        <LoadError error={data.error} retry={data.reload} />
      ) : !d ? (
        <Skeleton rows={4} />
      ) : d.comments.length === 0 ? (
        <Empty title={show === "inquiries" ? "No unanswered questions" : "No comments here"}>
          {d.lastReceivedAt
            ? `The last comment came in ${ago(d.lastReceivedAt)}. New ones are checked every 10 minutes.`
            : "Comments appear here once your Facebook Page is connected. New ones are checked every 10 minutes, or press Check for new comments."}
        </Empty>
      ) : (
        <div className="table-wrap">
          <div className="table-scroll">
            <table className="cm-table">
              <thead>
                <tr>
                  <th>From</th>
                  <th>Comment</th>
                  <th>Status</th>
                  {d.canReply && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {d.comments.map((c) => (
                  <CommentRow key={c.id} c={c} canReply={d.canReply} canReview={d.canReview} testMode={d.testMode} reload={data.reload} />
                ))}
              </tbody>
            </table>
          </div>
          {d.more && (
            <div className="row" style={{ padding: "12px 16px", gap: 12 }}>
              <span className="muted small">
                Showing the {sort === "oldest" ? "oldest" : "newest"} {d.comments.length} of {d.total}.
                {sort === "newest" && " Choose Oldest first to see the ones waiting longest."}
              </span>
              {limit < MAX_ROWS ? (
                <Button size="sm" loading={data.loading} onClick={() => setLimit((n) => Math.min(n + PAGE, MAX_ROWS))}>
                  Show more
                </Button>
              ) : (
                <span className="muted small">That's as many as can be shown at once. Choose a platform or another tab to narrow the list.</span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function CommentRow({ c, canReply, canReview, testMode, reload }: { c: Comment; canReply: boolean; canReview: boolean; testMode: boolean; reload: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [replying, setReplying] = useState(false);
  const [reply, setReply] = useState("");
  const [confirmHide, setConfirmHide] = useState(false);
  const [confirmPrivate, setConfirmPrivate] = useState(false);
  // The exact text, shown in the confirmation before it's sent.
  const privateText = useLoad(() => (confirmPrivate ? api<{ text: string }>("/comments/private-reply-text") : Promise.resolve(null)), [confirmPrivate]);
  const name = PLATFORM_NAME[c.platform];
  const removed = !!c.removed_at;
  // A comment deleted on the platform can't be answered, hidden or reopened.
  const open = c.status === "open" && !removed;
  const privateOk = c.platform !== "youtube" && !c.private_reply_at && Date.now() - new Date(c.commented_at).getTime() < PRIVATE_REPLY_MS;
  const publicBlocked = c.needs_review && !canReview;
  const note = testMode ? " (test mode: not sent)" : "";

  /** done null: the caller shows its own message (e.g. an Undo toast), so there aren't two. */
  const act = async (key: string, path: string, body: unknown, done: string | null) => {
    setBusy(key);
    try {
      await api(`/comments/${c.id}/${path}`, { method: "POST", body });
      if (done !== null) toast.ok(done + note);
      reload();
      return true;
    } catch (e) {
      toast.err("That didn't work", (e as Error).message);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const cols = canReply ? 4 : 3;
  return (
    <>
      <tr className={`cm-row ${open ? "" : "cm-done"}`}>
        <td className="cm-from">
          <div className="cell-who">
            <PlatformIcon p={c.platform} size={28} label={name} />
            <div>
              <b className="name">{c.author ?? `Someone on ${name}`}</b>
              <span className="sub">
                <time dateTime={c.commented_at} title={fmtDate(c.commented_at, true)}>
                  {ago(c.commented_at)}
                </time>
                {c.post_url && (
                  <>
                    {" · "}
                    <a href={c.post_url} target="_blank" rel="noreferrer">
                      See post
                    </a>
                  </>
                )}
              </span>
            </div>
          </div>
        </td>
        <td className="cm-body">
          {c.parent_external_id && <span className="sub">Reply in a comment thread</span>}
          <p className="cm-text">{c.text || <i className="muted">Text removed</i>}</p>
          {c.needs_review && open && (
            <p className="sub cm-note">
              Mentions {c.review_reasons.join(", ").toLowerCase() || "a topic for the pharmaceutical team"}. Don't give medical or availability answers in public: reply privately so the
              assistant can take down the inquiry.
            </p>
          )}
          {c.error && open && <p className="cm-err">Last try failed: {c.error}</p>}
          {c.auto_note && <p className="sub cm-note">{c.auto_note}</p>}
          {!open && (c.handled_by_name || c.private_reply_at || c.public_reply_at) && (
            <p className="sub cm-note">
              {[c.private_reply_at && "Sent a private message", c.public_reply_at && "Replied in public", c.status === "hidden" && "Hidden", c.status === "dismissed" && "Marked done"]
                .filter(Boolean)
                .join(" · ")}
              {c.handled_by_name ? ` by ${c.handled_by_name}` : c.auto_note ? " by an auto-reply" : ""}
              {c.handled_at ? `, ${ago(c.handled_at)}` : ""}
            </p>
          )}
        </td>
        <td className="cm-tags">
          <div className="cm-tag-list">
            {c.is_inquiry && <Tag tone="info">Question</Tag>}
            {c.needs_review && (
              <Tag tone="warn" title={c.review_reasons.join(", ")}>
                Pharmaceutical team
              </Tag>
            )}
            {open && !c.is_inquiry && !c.needs_review && <Tag tone="mute">Open</Tag>}
            {c.status === "replied" && <Tag tone="good">Answered</Tag>}
            {c.status === "hidden" && <Tag tone="mute">Hidden</Tag>}
            {c.status === "dismissed" && <Tag tone="mute">Done</Tag>}
          </div>
        </td>
        {canReply && (
          <td className="cm-act">
            {open ? (
              <>
              {/* Why a reply button can't be pressed: right above the buttons, in visible text (a disabled button's tooltip can't be reached by keyboard or touch). */}
              {(!privateOk || publicBlocked) && (
                <p className="sub cm-why">
                  {[
                    !privateOk &&
                      (c.platform === "youtube"
                        ? "YouTube has no private messages."
                        : c.private_reply_at
                          ? "A private message was already sent."
                          : "Too late for a private message: Facebook and Instagram allow one within 7 days of the comment."),
                    publicBlocked && "The pharmaceutical team answers this one in public: it's in their tab.",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                </p>
              )}
              <div className="cm-actions">
                <Button
                  // The main action only when it can be used: otherwise Reply in public is.
                  variant={privateOk ? "primary" : "secondary"}
                  size="sm"
                  icon="msg"
                  loading={busy === "private"}
                  disabled={!privateOk || (!!busy && busy !== "private")}
                  title={
                    c.platform === "youtube"
                      ? "YouTube has no private messages. Reply in public."
                      : c.private_reply_at
                      ? "A private message was already sent for this comment."
                      : !privateOk
                        ? "Meta only allows a private message within 7 days of the comment."
                        : `Sends the approved "private reply" message to their ${name} inbox.`
                  }
                  onClick={() => setConfirmPrivate(true)}
                >
                  Reply privately
                </Button>
                <Button
                  size="sm"
                  icon="send"
                  variant={!privateOk && !publicBlocked ? "primary" : "secondary"}
                  disabled={publicBlocked || !!busy || replying}
                  title={publicBlocked ? "This comment is for the pharmaceutical team to answer in public. You can still reply privately." : undefined}
                  onClick={() => setReplying(true)}
                >
                  Reply in public
                </Button>
                <Button size="sm" variant="quiet" icon="eye-off" loading={busy === "hide"} disabled={!!busy && busy !== "hide"} onClick={() => setConfirmHide(true)}>
                  Hide
                </Button>
                <Button size="sm" variant="quiet" icon="check" loading={busy === "done"} disabled={!!busy && busy !== "done"} onClick={async () => {
                    // Like other quick actions, Mark done can be undone straight away (the comment opens again).
                    if (await act("done", "status", { status: "dismissed" }, null))
                      toast.undo(`Comment marked as done${note}`, () =>
                        void api(`/comments/${c.id}/status`, { method: "POST", body: { status: "open" } })
                          .then(reload)
                          .catch((e) => toast.err("Couldn't open it again", (e as Error).message)),
                      );
                  }}>
                  Mark done
                </Button>
              </div>
              {/* Neither reply is open to you: the way forward is to make sure the pharmaceutical team sees it. */}
              {publicBlocked && !privateOk && (
                <Button size="sm" variant="soft" icon="shield" loading={busy === "ask"} disabled={!!busy} onClick={() => void act("ask", "ask-pharma", {}, "The pharmaceutical team was asked to answer it")}>
                  Ask the pharmaceutical team
                </Button>
              )}
              </>
            ) : removed ? (
              <p className="sub cm-why">Deleted by the person who wrote it, so there's nothing to answer.</p>
            ) : (
              <div className="cm-actions">
                <Button size="sm" variant="quiet" icon="refresh" loading={busy === "reopen"} onClick={() => act("reopen", "status", { status: "open" }, "Moved back to open")}>
                  Reopen
                </Button>
              </div>
            )}
            {confirmPrivate && (
              <Modal
                title="Send a private message?"
                onClose={() => setConfirmPrivate(false)}
                actions={
                  <>
                    <Button variant="quiet" onClick={() => setConfirmPrivate(false)}>
                      Cancel
                    </Button>
                    <Button
                      variant="primary"
                      icon="send"
                      onClick={async () => {
                        setConfirmPrivate(false);
                        await act("private", "private-reply", {}, "Private message sent");
                      }}
                    >
                      Send
                    </Button>
                  </>
                }
              >
                <p className="mt0">This message goes to their {name} inbox:</p>
                <blockquote className="cm-quote">{privateText.data?.text ?? (privateText.error ? "(The message couldn't be loaded. It's the approved \"Comments: private reply\" text.)" : "Loading…")}</blockquote>
                <p>
                  Meta allows only one per comment. If they answer it, the inquiry assistant takes over and the conversation appears under Inquiries. The wording is set
                  under Reply templates.
                </p>
              </Modal>
            )}
            {confirmHide && (
              <ConfirmModal
                title="Hide this comment?"
                confirmLabel="Hide"
                warning={`To show it again later, unhide it on ${name}.`}
                onClose={() => setConfirmHide(false)}
                onConfirm={async () => {
                  setConfirmHide(false);
                  await act("hide", "hide", {}, "Comment hidden");
                }}
              >
                It stays visible to the person who wrote it{c.platform === "facebook" ? " and their friends" : ""}, but nobody else sees it. Use this for spam or comments that
                share personal or medical details in public.
              </ConfirmModal>
            )}
          </td>
        )}
      </tr>
      {canReply && open && replying && (
        <tr className="cm-reply-row">
          <td colSpan={cols}>
            <div className="cm-reply">
              <TextArea label={`Public reply to ${c.author ?? "this comment"} on ${name}`} value={reply} onChange={(e) => setReply(e.target.value)} rows={3} maxLength={2000} autoFocus hint="Everyone can see this reply." />
              <div className="row" style={{ justifyContent: "flex-end" }}>
                <Button variant="quiet" onClick={() => setReplying(false)}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  icon="send"
                  loading={busy === "reply"}
                  disabled={!reply.trim() || (!!busy && busy !== "reply")}
                  onClick={async () => {
                    if (await act("reply", "reply", { text: reply }, "Reply posted")) {
                      setReply("");
                      setReplying(false);
                    }
                  }}
                >
                  Post reply
                </Button>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
