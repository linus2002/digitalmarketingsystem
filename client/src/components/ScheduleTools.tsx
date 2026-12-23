import { useEffect, useRef, useState } from "react";
import { api, useLoad } from "../lib/api";
import { useAuth } from "../lib/auth";
import { BUSINESS_TZ_LABEL, fmtBiz, fromBizInput, toBizInput } from "../lib/format";
import { checkAt, EVENT_KIND, type ScheduleCheck } from "../lib/schedule";
import { useToast } from "./Toast";
import { PLATFORM, PlatformIcon, type PlatformKey, type Target } from "./Platforms";
import { Alert, Button, Check, TextField } from "./ui";
import "../styles/posts.css";

/**
 * What to know before a post goes out at a time: a no-post date (with "allow it" for people who approve), too many posts
 * that day, the same product too soon, and awareness days on that day. Checks again shortly after the time changes.
 */
export function ScheduleCheckNote({
  at,
  postId,
  platforms,
  text,
  allow,
  onAllow,
}: {
  at: string | null;
  postId?: number;
  platforms?: string[];
  text?: string;
  /** Scheduling on a no-post date was allowed (shown only when onAllow is given). */
  allow?: boolean;
  onAllow?: (v: boolean) => void;
}) {
  const { can } = useAuth();
  const [check, setCheck] = useState<ScheduleCheck | null>(null);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);
  const key = `${at}|${postId}|${platforms?.join(",")}|${text?.length}`;
  useEffect(() => {
    // A new time: the old answer (or "couldn't check") no longer applies, and an answer still on its way is ignored.
    setFailed(false);
    if (!at) {
      ++seq.current;
      return setCheck(null);
    }
    const t = setTimeout(() => {
      const n = ++seq.current;
      checkAt({ at, postId, platforms, text })
        .then((r) => {
          if (n !== seq.current) return;
          setCheck(r);
          setFailed(false);
        })
        .catch(() => {
          if (n !== seq.current) return;
          setCheck(null);
          setFailed(true);
        });
    }, 400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  // A different no-post date (or none): whatever was allowed for the old one doesn't carry over.
  const lastBlackout = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const k = check ? (check.blackout?.key ?? null) : undefined;
    if (k === undefined) return;
    if (lastBlackout.current !== undefined && lastBlackout.current !== k && allow && onAllow) onAllow(false);
    lastBlackout.current = k;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [check?.blackout?.key, check]);
  // Said, not silently skipped: without the check nobody is warned about a no-post date or a busy day.
  if (at && !check && failed) return <p className="note mt0">Couldn't check this time for no-post dates and busy days. Scheduling still refuses a no-post date.</p>;
  if (!at || !check) return null;
  const events = check.events.filter((e) => e.kind !== "payday");
  if (!check.blackout && !check.warnings.length && !events.length) return null;
  return (
    <div className="pe-sched">
      {check.blackout && (
        <Alert tone="bad" title={`No-post date: ${check.blackout.title}`}>
          Nothing should be published that day.{" "}
          {onAllow && !can("posts.approve") ? "Pick another day: only someone who can approve posts can allow it." : ""}
        </Alert>
      )}
      {check.blackout && onAllow && can("posts.approve") && <Check label="It really has to go out that day: allow it for this post" checked={!!allow} onChange={onAllow} />}
      {!!check.warnings.length && (
        <ul className="pe-sched-warn">
          {check.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      {!!events.length && (
        <p className="note mt0">
          That day:{" "}
          {events
            .map((e) => {
              const kind = EVENT_KIND[e.kind].label.toLowerCase();
              return e.title.toLowerCase().includes(kind) ? e.title : `${e.title} (${kind})`;
            })
            .join(", ")}
          .
        </p>
      )}
    </div>
  );
}

/** "Add to queue": the next open time from Settings → Scheduling. */
/** onDone gets the server's answer (with the post's new version), so the page can tell its own change from a colleague's. */
export function QueueButton({ postId, disabled, onDone, onBusy }: { postId: number; disabled?: boolean; onDone: (r: unknown) => void; onBusy?: (busy: boolean) => void }) {
  const toast = useToast();
  const next = useLoad(() => api<{ at: string | null }>("/schedule/queue/next", { query: { postId } }), [postId]);
  const [busy, setBusy] = useState(false);
  return (
    <div className="stackv" style={{ gap: 4 }}>
      <Button
        variant="secondary"
        icon="list"
        loading={busy}
        // Off only when there's really no open time; if that couldn't be loaded, pressing it still asks the server.
        disabled={disabled || (!!next.data && !next.data.at)}
        onClick={async () => {
          setBusy(true);
          onBusy?.(true);
          try {
            const r = await api<{ at: string }>(`/posts/${postId}/queue`, { body: {} });
            toast.ok("Added to the queue", `It goes out ${fmtBiz(r.at)} (${BUSINESS_TZ_LABEL}).`);
            onDone(r);
          } catch (e) {
            toast.err("Couldn't queue it", (e as Error).message);
          } finally {
            setBusy(false);
            onBusy?.(false);
          }
        }}
      >
        Add to queue
      </Button>
      <span className="note mt0">
        {next.data?.at
          ? `Next open time: ${fmtBiz(next.data.at)}`
          : next.error
            ? "Couldn't load the next open time."
            : next.loading || !next.data
              ? ""
              : "No open queue time. Add posting times in Settings → Scheduling."}
      </span>
    </div>
  );
}

interface ToolsPost {
  id: number;
  status: string;
  evergreen?: boolean;
  evergreen_days?: number;
  scheduled_at: string | null;
  expires_at?: string | null;
  expired_at?: string | null;
  deadline_missed_at?: string | null;
  targets?: (Target & { scheduled_at?: string | null })[] | null;
}

/**
 * Per-platform times and an end date, on the post page. onChanged gets the server's answer (with the post's new
 * version, when the change made one), so the page can tell its own change from a colleague's.
 */
export function ScheduleTools({ post, onChanged }: { post: ToolsPost; onChanged: (r: unknown) => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const open = ["draft", "changes_requested", "in_review", "approved", "scheduled", "failed"].includes(post.status);
  const mayEdit = can("posts.edit") && (post.status !== "scheduled" || can("posts.schedule"));
  const pending = (post.targets ?? []).filter((t) => t.status !== "published");
  const initTimes = () => Object.fromEntries(pending.map((t) => [t.platform, toBizInput(t.scheduled_at ?? null)])) as Record<string, string>;
  const [times, setTimes] = useState<Record<string, string>>(initTimes);
  const [ownTimes, setOwnTimes] = useState(() => pending.some((t) => t.scheduled_at));
  const [expiry, setExpiry] = useState(toBizInput(post.expires_at ?? null));
  const [allow, setAllow] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const sig = JSON.stringify([post.scheduled_at, post.expires_at, pending.map((t) => [t.platform, t.scheduled_at])]);
  useEffect(() => {
    setTimes(initTimes());
    setExpiry(toBizInput(post.expires_at ?? null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);

  async function run(label: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(label);
    try {
      const r = await fn();
      toast.ok(ok);
      onChanged(r);
    } catch (e) {
      toast.err("That didn't work", (e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const showTimes = open && pending.length > 1;
  const showExpiry = !post.expired_at && post.status !== "cancelled";
  // Same rule as the server: once approved, an end date (which cancels or takes down) is for people who schedule.
  const mayExpiry = can("posts.edit") && (["draft", "changes_requested", "in_review"].includes(post.status) || can("posts.schedule"));
  if (post.status === "cancelled" && !post.expired_at) return null;
  const timesChanged = pending.some((t) => (times[t.platform] || "") !== toBizInput(t.scheduled_at ?? null));
  // Every platform's own time is checked for a no-post date, not just the first.
  const ownTimes2 = [...new Set(Object.values(times).map(fromBizInput).filter((x): x is string => !!x))];

  return (
    <div className="board stackv" style={{ gap: 14 }}>
      <p className="label mt0">Timing</p>
      {post.deadline_missed_at && ["draft", "changes_requested", "in_review", "approved"].includes(post.status) && (
        <Alert tone="bad" title="Not approved in time">
          It was planned for {fmtBiz(post.scheduled_at)} but wasn't approved and scheduled by then.{" "}
          {can("posts.approve") || can("posts.schedule") ? "Pick a new time when you approve or schedule it." : "Whoever approves it picks a new time."}
        </Alert>
      )}
      {showTimes && (
        <div className="pe-pf-times">
          <Check
            label="A different time on each platform"
            checked={ownTimes}
            onChange={(v) => {
              setOwnTimes(v);
              if (!v && pending.some((t) => t.scheduled_at) && mayEdit)
                void run("times", () => api(`/posts/${post.id}/target-times`, { method: "PATCH", body: { times: Object.fromEntries(pending.map((t) => [t.platform, null])) } }), "Every platform uses the post's time");
            }}
          />
          {ownTimes && (
            <>
              <p className="note mt0">Leave a platform empty to use the post's time{post.scheduled_at ? ` (${fmtBiz(post.scheduled_at)})` : ""}.</p>
              {pending.map((t) => (
                <label key={t.platform} className="pf-time">
                  <PlatformIcon p={t.platform as PlatformKey} size={18} label={PLATFORM[t.platform as PlatformKey].label} />
                  <input
                    className="input"
                    type="datetime-local"
                    aria-label={`${PLATFORM[t.platform as PlatformKey].label} time (${BUSINESS_TZ_LABEL})`}
                    value={times[t.platform] ?? ""}
                    disabled={!mayEdit}
                    onChange={(e) => setTimes({ ...times, [t.platform]: e.target.value })}
                  />
                  {/* In the app's own style, under the computer's date format. */}
                  {times[t.platform] && fromBizInput(times[t.platform]) && (
                    <span className="field-readout" aria-hidden="true">
                      {fmtBiz(fromBizInput(times[t.platform]))}
                    </span>
                  )}
                </label>
              ))}
              {post.status === "scheduled" && <BlackoutCheck times={ownTimes2} allow={allow} onAllow={setAllow} />}
              {mayEdit && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!timesChanged}
                  loading={busy === "times"}
                  onClick={() =>
                    void run(
                      "times",
                      () =>
                        api(`/posts/${post.id}/target-times`, {
                          method: "PATCH",
                          body: { times: Object.fromEntries(pending.map((t) => [t.platform, fromBizInput(times[t.platform] ?? "")])), override: allow },
                        }),
                      "Platform times saved",
                    )
                  }
                >
                  Save platform times
                </Button>
              )}
            </>
          )}
        </div>
      )}
      <EvergreenSwitch post={post} onChanged={onChanged} />
      {post.expired_at ? (
        <Alert tone="info" title={`Ended ${fmtBiz(post.expired_at)}`}>
          Its end date passed. See the history below for where it was taken down.
        </Alert>
      ) : (
        showExpiry && (
          <div className="stackv" style={{ gap: 8 }}>
            <TextField
              label={`Ends (${BUSINESS_TZ_LABEL})`}
              optional
              type="datetime-local"
              value={expiry}
              disabled={!mayExpiry}
              onChange={(e) => setExpiry(e.target.value)}
              hint={
                mayExpiry
                  ? "For promotions. Not out yet by then: it's cancelled. Already out: it's taken down from Facebook, and you're told to remove it from the other platforms."
                  : can("posts.edit")
                    ? "Once a post is approved, only people who can schedule posts can change its end date."
                    : undefined
              }
            />
            {mayExpiry && (
              <div className="row" style={{ gap: 8 }}>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={(fromBizInput(expiry) ?? null) === (post.expires_at ? new Date(post.expires_at).toISOString() : null) || (!!expiry && !fromBizInput(expiry))}
                  loading={busy === "expiry"}
                  onClick={() => void run("expiry", () => api(`/posts/${post.id}/expiry`, { method: "PATCH", body: { expires_at: fromBizInput(expiry) } }), expiry ? "End date saved" : "End date removed")}
                >
                  Save end date
                </Button>
                {post.expires_at && (
                  <Button size="sm" variant="quiet" loading={busy === "clear"} onClick={() => void run("clear", () => api(`/posts/${post.id}/expiry`, { method: "PATCH", body: { expires_at: null } }), "End date removed")}>
                    Remove
                  </Button>
                )}
              </div>
            )}
          </div>
        )
      )}
    </div>
  );
}

/** No-post dates among several times (each platform's own time): one warning, one "allow it" box. */
function BlackoutCheck({ times, allow, onAllow }: { times: string[]; allow: boolean; onAllow: (v: boolean) => void }) {
  const { can } = useAuth();
  const [hits, setHits] = useState<{ at: string; title: string }[]>([]);
  const key = times.join("|");
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      Promise.all(times.map((at) => checkAt({ at }).then((r) => (r.blackout ? { at, title: r.blackout.title } : null)).catch(() => null))).then((r) => {
        if (!live) return;
        const found = r.filter((x): x is { at: string; title: string } => !!x);
        setHits(found);
        if (!found.length && allow) onAllow(false);
      });
    }, 400);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  if (!hits.length) return null;
  return (
    <div className="pe-sched">
      <Alert tone="bad" title="A platform's time is on a no-post date">
        {hits.map((h) => `${fmtBiz(h.at)}: ${h.title}`).join("; ")}.{can("posts.approve") ? "" : " Pick another time: only someone who can approve posts can allow it."}
      </Alert>
      {can("posts.approve") && <Check label="It really has to go out then: allow it for this post" checked={allow} onChange={onAllow} />}
    </div>
  );
}

/** Evergreen: a fresh copy comes back as a draft every N days after it goes out, to check and approve again. */
function EvergreenSwitch({ post, onChanged }: { post: ToolsPost; onChanged: (r: unknown) => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (post.status === "cancelled" || post.evergreen === undefined) return null;
  const save = async (evergreen: boolean, days?: number) => {
    setBusy(true);
    try {
      const r = await api(`/posts/${post.id}/evergreen`, { method: "PATCH", body: { evergreen, evergreen_days: days } });
      toast.ok(evergreen ? `Evergreen: a fresh copy comes back as a draft every ${days ?? post.evergreen_days} days` : "Not evergreen any more");
      onChanged(r);
    } catch (e) {
      toast.err("That didn't work", (e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const days = post.evergreen_days ?? 60;
  return (
    <div className="stackv" style={{ gap: 8 }}>
      <Check label="Evergreen: post it again later" checked={!!post.evergreen} disabled={!can("posts.edit") || busy} onChange={(v) => void save(v, days)} />
      {post.evergreen && (
        <div className="row" style={{ gap: 8, alignItems: "center" }}>
          <span className="small muted">Every</span>
          <select
            className="select"
            style={{ width: "auto" }}
            aria-label="How often"
            value={String(days)}
            disabled={!can("posts.edit") || busy}
            onChange={(e) => void save(true, Number(e.target.value))}
          >
            {[...new Set([14, 30, 60, 90, 180, 365, days])].sort((a, b) => a - b).map((d) => (
              <option key={d} value={d}>
                {d} days
              </option>
            ))}
          </select>
          <span className="small muted">after it goes out: a fresh copy comes back as a draft for review.</span>
        </div>
      )}
    </div>
  );
}
