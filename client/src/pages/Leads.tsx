import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { api, ApiError, useLoad } from "../lib/api";
import { useAuth } from "../lib/auth";
import { ago, CONTACT_LABEL, LEAD_STATUS, SOURCE_LABEL } from "../lib/format";
import { useToast } from "../components/Toast";
import { Icon } from "../components/Icons";
import { PlatformIcon } from "../components/Platforms";
import { Alert, Avatar, Button, Check, Empty, KpiCard, LoadError, Modal, PageHead, SearchInput, SelectField, Skeleton, StatusTag, Tabs, Tag, TextArea, TextField } from "../components/ui";
import "../styles/inquiries.css";

interface LeadRow {
  id: number;
  ref: string;
  source: string;
  status: string;
  category: string;
  categoryLabel: string;
  priority: string;
  needs_review: boolean;
  review_reasons: string[];
  medicine_name: string | null;
  destination_country: string | null;
  contact_preference: string | null;
  name: string | null;
  assigned_name: string | null;
  follow_up_at: string | null;
  last_activity_at: string;
  pending_reviews: number;
}
interface Stats {
  stats: { open: number; new: number; needs_review: number; unassigned: number; followups: number; overdue: number; this_week: number; pending_replies: number; mine?: number; waiting?: number };
  /** Each tab's count with the category and search applied (the same rows its list shows). */
  tabs?: Partial<Record<View, number>>;
  /** The tab being shown, with the search applied, by category. */
  byCategory: { category: string; label: string; n: number }[];
  categories: { value: string; label: string }[];
}

type View = "all" | "review" | "mine" | "waiting" | "unassigned" | "followups" | "closed";
/** Rows per page of the list. */
const PAGE = 300;
/** The most the server lists at once (its limit); past this, a search or category narrows the list. */
const MAX_ROWS = 3000;
const VIEWS: View[] = ["all", "review", "mine", "waiting", "unassigned", "followups", "closed"];

/** Maps zod issues from the server ({ path, message }[]) to field errors. */
function fieldErrors(e: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const details = e instanceof ApiError ? e.details : null;
  if (Array.isArray(details))
    for (const d of details as { path?: (string | number)[]; message?: string }[]) {
      const k = d.path?.[0];
      if (k !== undefined && d.message && !out[String(k)]) out[String(k)] = d.message;
    }
  return out;
}

export function LeadsPage() {
  const { can } = useAuth();
  // Tab, category and search live in the URL (?filter=review&category=…&q=…) so links and the nav badge land on the right view.
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const rawView = params.get("filter") as View | null;
  // No ?filter: the first tab (what's waiting on this person), so the tab shown and the list agree.
  // Only this person's own tabs: an old "Needs review" link opened by an agent (or "Waiting on me" by the
  // pharmaceutical team) falls back to their first tab, so the highlighted tab and the list always agree.
  const myViews = VIEWS.filter((v) => v !== (can("leads.review") ? "waiting" : "review"));
  const view: View = rawView && myViews.includes(rawView) ? rawView : can("leads.review") ? "review" : "waiting";
  // ?owner=<id>: one person's inquiries (from Users, before turning someone off). For people who see every inquiry.
  const owner = can("leads.view_all") && /^\d+$/.test(params.get("owner") ?? "") ? params.get("owner")! : "";
  const category = params.get("category") ?? "";
  const q = params.get("q") ?? "";
  const [qInput, setQInput] = useState(q);
  const [adding, setAdding] = useState(false);
  // "Show more" raises how many rows are asked for; a new tab, search or category starts again from the first page.
  const [limit, setLimit] = useState(PAGE);
  useEffect(() => setLimit(PAGE), [view, q, category, owner]);

  const setParam = (k: string, v: string | null) =>
    setParams(
      (cur) => {
        const next = new URLSearchParams(cur);
        if (v) next.set(k, v);
        else next.delete(k);
        return next;
      },
      { replace: k === "q" },
    );

  // Search waits until typing pauses (300 ms) so every keystroke doesn't hit the server.
  useEffect(() => {
    if (qInput === q) return;
    const t = setTimeout(() => setParam("q", qInput.trim() || null), 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qInput]);
  // Back/forward or a link changed the search: show it in the box. The address holds the trimmed search, so when it
  // matches the box apart from spaces, leave the box alone (otherwise a space being typed at the end vanished).
  useEffect(() => setQInput((cur) => (cur.trim() === q ? cur : q)), [q]);

  // Counted again whenever the list changes, so the tab counts don't go stale after handling inquiries.
  // The cards count everything; the tab counts and category chips follow the search and category being used.
  // With ?owner, the counts are that person's too, so they match the list.
  const stats = useLoad(
    () => api<Stats>("/leads/stats", { query: { view, q: q || undefined, category: category || undefined, owner: owner || undefined } }),
    [view, q, category, owner],
  );
  const { data, error, loading, reload } = useLoad(
    () => api<{ leads: LeadRow[]; total?: number; more?: boolean }>("/leads", { query: { view, q, category, owner: owner || undefined, limit: limit === PAGE ? undefined : limit } }),
    [view, q, category, owner, limit],
  );
  const s = stats.data?.stats;
  const tabs = stats.data?.tabs;
  const filtered = !!(q || category);
  const refreshing = loading && !!data;
  // The cards follow ?owner (not the search or category), so their links keep it and the list matches the number.
  const viewLink = (v: View) => `/leads?${new URLSearchParams({ filter: v, ...(owner ? { owner } : {}) })}`;

  return (
    <div className="leads-page">
      <PageHead
        title="Inquiries"
        sub="People who messaged the Page or used the website form about a medicine. Prescription, medical, regulatory and availability questions go to the pharmaceutical team before anyone replies."
        actions={can("leads.manage") && <Button variant="primary" icon="plus" onClick={() => setAdding(true)}>Add an inquiry</Button>}
      />
      {stats.error && (
        <div style={{ marginBottom: 16 }}>
          <LoadError error={stats.error} retry={stats.reload} />
        </div>
      )}
      {s && (
        <div className="grid g4 leads-kpis" style={{ marginBottom: 16 }}>
          <KpiCard strong title="Open" sub={`${s.this_week} new this week`} value={s.open} note={`${s.new} not picked up yet`} to={viewLink("all")} />
          {can("leads.review") ? (
            <KpiCard
              title="Needs pharmaceutical review"
              sub="Flagged inquiries, or with a reply waiting approval"
              value={s.needs_review}
              tag={s.pending_replies ? <Tag tone="warn" dot>{s.pending_replies} {s.pending_replies === 1 ? "reply" : "replies"} waiting approval</Tag> : undefined}
              to={viewLink("review")}
            />
          ) : (
            // Agents: their own work, not the pharmaceutical team's queue.
            <KpiCard title="Waiting on me" sub="Your inquiries where the person wrote last" value={s.waiting ?? 0} to={viewLink("waiting")} />
          )}
          <KpiCard
            title="Follow-ups due"
            sub="Overdue, or due in the next 24 hours"
            value={s.followups}
            tag={s.overdue ? <Tag tone="bad" dot>{s.overdue} overdue</Tag> : <Tag tone="good" dot>None overdue</Tag>}
            to={viewLink("followups")}
          />
          <KpiCard title="Unassigned" sub="Open, with no owner yet" value={s.unassigned} to={viewLink("unassigned")} />
        </div>
      )}
      {stats.data && stats.data.byCategory.length > 0 && (
        <div className="board" style={{ marginBottom: 24, padding: "16px 20px" }}>
          <p className="label mb0">
            {view === "closed" ? "Closed inquiries" : "Inquiries in this tab"} by category{q ? ", matching the search" : ""}
          </p>
          <div className="inq-cats" role="group" aria-label="Filter by category">
            {stats.data.byCategory.map((c) => (
              <button key={c.category} type="button" className="inq-cat" aria-pressed={category === c.category} onClick={() => setParam("category", category === c.category ? null : c.category)}>
                {c.label} <b>{c.n}</b>
              </button>
            ))}
          </div>
        </div>
      )}
      {/* The same filter tabs, with counts, as Posts and Comments; the cards above count the same things. */}
      <Tabs
        filter="Show"
        value={view}
        onChange={(v) => setParam("filter", v)}
        tabs={
          // The pharmaceutical team's queue first for them; for agents, what's waiting on them (as their badge counts).
          // With a search or category, the counts are for the matching inquiries (as the list below shows them).
          can("leads.review")
            ? [
                { value: "review" as View, label: "Needs review", n: tabs?.review ?? s?.needs_review },
                { value: "mine" as View, label: "Mine", n: tabs?.mine ?? s?.mine },
                { value: "unassigned" as View, label: "Unassigned", n: tabs?.unassigned ?? s?.unassigned },
                { value: "followups" as View, label: "Follow-ups", n: tabs?.followups ?? s?.followups },
                { value: "all" as View, label: "All open", n: tabs?.all ?? s?.open },
                { value: "closed" as View, label: "Closed", n: filtered ? tabs?.closed : undefined },
              ]
            : [
                { value: "waiting" as View, label: "Waiting on me", n: tabs?.waiting ?? s?.waiting },
                { value: "mine" as View, label: "Mine", n: tabs?.mine ?? s?.mine },
                { value: "unassigned" as View, label: "Unassigned", n: tabs?.unassigned ?? s?.unassigned },
                { value: "followups" as View, label: "Follow-ups", n: tabs?.followups ?? s?.followups },
                { value: "all" as View, label: "All open", n: tabs?.all ?? s?.open },
                { value: "closed" as View, label: "Closed", n: filtered ? tabs?.closed : undefined },
              ]
        }
      />
      <div className={`table-wrap mt16 ${refreshing ? "inq-loading" : ""}`} aria-busy={loading || undefined}>
        <div className="toolbar">
          <div className="row">
            <SearchInput value={qInput} onChange={setQInput} placeholder="Search by medicine, country or reference" />
            <select className="select" style={{ width: 220 }} value={category} onChange={(e) => setParam("category", e.target.value || null)} aria-label="Category">
              <option value="">All categories</option>
              {stats.data?.categories.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
            {owner && (
              <span className="row" style={{ gap: 6 }}>
                <Tag tone="outline">One person's inquiries</Tag>
                <Button size="sm" variant="quiet" onClick={() => setParam("owner", null)}>
                  Show everyone's
                </Button>
              </span>
            )}
          </div>
        </div>
        {refreshing && (
          <div className="inq-loading-label" role="status">
            <span className="spin" /> Loading…
          </div>
        )}
        {error && (
          <div style={{ padding: 16 }}>
            <LoadError error={error} retry={reload} />
          </div>
        )}
        {loading && !data ? (
          <div style={{ padding: 18 }}>
            <Skeleton />
          </div>
        ) : data?.leads.length ? (
          <div className="table-scroll">
            <table className="leads-table">
              <thead>
                <tr>
                  <th>Inquiry</th>
                  <th>Destination</th>
                  <th>Category</th>
                  <th>Status</th>
                  <th>Owner</th>
                  <th>Last activity</th>
                </tr>
              </thead>
              <tbody>
                {data.leads.map((l) => (
                  <tr key={l.id}>
                    <td>
                      <div className="cell-who">
                        <span className="ico" style={{ width: 36, height: 36 }}>
                          {l.source === "instagram" ? (
                            <PlatformIcon p="instagram" size={20} />
                          ) : (
                            <Icon name={l.source === "messenger" ? "msg" : l.source === "website" ? "globe" : "phone"} />
                          )}
                        </span>
                        <div>
                          <Link className="name" to={`/leads/${l.id}`} state={{ from: { to: `/leads${location.search}`, label: "Inquiries" } }}>
                            {l.medicine_name ?? "Medicine not given"}
                          </Link>
                          <span className="sub">
                            <span className="code">{l.ref}</span> {SOURCE_LABEL[l.source]}
                            {l.contact_preference ? ` · prefers ${CONTACT_LABEL[l.contact_preference]}` : ""}
                          </span>
                        </div>
                      </div>
                    </td>
                    <td>
                      <span className="sm-only">To </span>
                      {l.destination_country ?? <span className="muted">—</span>}
                    </td>
                    <td>
                      <div className="row" style={{ gap: 6 }}>
                        <Tag tone="outline">{l.categoryLabel}</Tag>
                        {l.needs_review && (
                          <Tag tone="warn" dot title={l.review_reasons.join(", ")}>
                            Review
                          </Tag>
                        )}
                        {l.pending_reviews > 0 && <Tag tone="info">{l.pending_reviews} reply waiting</Tag>}
                        {(l.priority === "high" || l.priority === "urgent") && <Tag tone="bad">{l.priority === "urgent" ? "Urgent" : "High priority"}</Tag>}
                      </div>
                    </td>
                    <td>
                      <StatusTag map={LEAD_STATUS} value={l.status} />
                    </td>
                    <td>
                      {l.assigned_name ? (
                        <span className="row" style={{ gap: 8 }}>
                          <Avatar name={l.assigned_name} size="sm" white />
                          {l.assigned_name}
                        </span>
                      ) : (
                        <span className="muted">Unassigned</span>
                      )}
                    </td>
                    <td className="nowrap">
                      {ago(l.last_activity_at)}
                      {l.follow_up_at && (
                        <div className="sub" style={{ color: new Date(l.follow_up_at) < new Date() ? "var(--bad)" : undefined }}>
                          Follow up {ago(l.follow_up_at)}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {data.more && (
              <div className="row" style={{ padding: "12px 16px", gap: 12 }}>
                <span className="muted small">
                  Showing {data.leads.length} of {data.total}.
                </span>
                {limit < MAX_ROWS ? (
                  <Button size="sm" loading={loading} onClick={() => setLimit((n) => Math.min(n + PAGE, MAX_ROWS))}>
                    Show more
                  </Button>
                ) : (
                  <span className="muted small">That's as many as can be shown at once. Narrow the list with a search or a category.</span>
                )}
              </div>
            )}
          </div>
        ) : !error ? (
          <Empty title="No inquiries here">
            {q || category
              ? "Nothing matches this search or category. Clear the filters to see more."
              : view === "review"
                ? "Nothing is waiting for the pharmaceutical team."
                : view === "waiting"
                  ? "Nobody is waiting on you right now."
                  : view === "mine"
                    ? "You haven't taken any inquiries. See Unassigned for ones nobody has yet."
                    : view === "followups"
                      ? "No follow-ups are due."
                      : view === "unassigned"
                        ? "Every open inquiry has an owner."
                        : view === "closed"
                          ? "No closed inquiries yet."
                          : "Inquiries from Messenger and the website form appear here."}
          </Empty>
        ) : null}
      </div>
      {adding && (
        <AddLeadModal
          onClose={() => setAdding(false)}
          onAdded={() => {
            setAdding(false);
            void reload();
            void stats.reload();
          }}
        />
      )}
    </div>
  );
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function AddLeadModal({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const toast = useToast();
  const nav = useNavigate();
  const [f, setF] = useState({ name: "", email: "", phone: "", medicine_name: "", destination_country: "", contact_preference: "email", inquiry: "" });
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [tried, setTried] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const byEmail = f.contact_preference === "email";

  function validate() {
    const e: Record<string, string> = {};
    if (!f.medicine_name.trim()) e.medicine_name = "Enter the medicine";
    if (!f.destination_country.trim()) e.destination_country = "Enter the country";
    if (byEmail && !EMAIL_RE.test(f.email.trim())) e.email = f.email.trim() ? "That doesn't look like an email address" : "Enter the email address to reply to";
    if (!byEmail && f.phone.replace(/\D/g, "").length < 7) e.phone = f.phone.trim() ? "Enter the full number, with the country code" : "Enter the phone number to use";
    if (!consent) e.consent_confirmed = "Confirm the person agreed to us keeping their details";
    return e;
  }
  const shown = tried ? { ...validate(), ...errs } : errs;

  async function save() {
    setTried(true);
    setErr(null);
    setErrs({});
    if (Object.keys(validate()).length) return;
    setBusy(true);
    try {
      const r = await api<{ id: number; ref: string; visible?: boolean }>("/leads", {
        body: {
          name: f.name.trim() || undefined,
          medicine_name: f.medicine_name.trim(),
          destination_country: f.destination_country.trim(),
          contact_preference: f.contact_preference,
          inquiry: f.inquiry.trim() || undefined,
          // Only the contact detail for the chosen method is sent and kept.
          email: byEmail ? f.email.trim() : undefined,
          phone: byEmail ? undefined : f.phone.trim(),
          consent_confirmed: consent,
        },
      });
      if (r.visible === false) {
        toast.ok(`Inquiry ${r.ref} added`, "It needs the pharmaceutical team, so it was assigned to them.");
        onAdded();
      } else {
        toast.ok(`Inquiry ${r.ref} added`);
        nav(`/leads/${r.id}`);
      }
    } catch (e) {
      const fe = fieldErrors(e);
      setErrs(fe);
      if (!Object.keys(fe).length) setErr((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <Modal
      wide
      title="Add an inquiry"
      onClose={busy ? () => undefined : onClose}
      actions={
        <>
          <Button variant="quiet" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} onClick={save}>
            {busy ? "Adding…" : "Add inquiry"}
          </Button>
        </>
      }
    >
      <p className="muted mt0">For inquiries that came by phone or in person. Collect only what's needed to answer.</p>
      {err && <Alert tone="bad">{err}</Alert>}
      <div className="grid g2 mt16">
        <TextField label="Medicine" value={f.medicine_name} onChange={set("medicine_name")} autoFocus error={shown.medicine_name} required />
        <TextField label="Destination country" value={f.destination_country} onChange={set("destination_country")} error={shown.destination_country} required />
        <TextField label="Name" optional value={f.name} onChange={set("name")} error={shown.name} />
        <SelectField
          label="Contact by"
          value={f.contact_preference}
          onChange={set("contact_preference")}
          options={[
            { value: "email", label: "Email" },
            { value: "phone", label: "Phone call" },
            { value: "whatsapp", label: "WhatsApp" },
          ]}
        />
        {byEmail ? (
          <TextField label="Email" type="email" value={f.email} onChange={set("email")} error={shown.email} required />
        ) : (
          <TextField label={f.contact_preference === "whatsapp" ? "WhatsApp number" : "Phone"} value={f.phone} onChange={set("phone")} placeholder="+63 917 123 4567" error={shown.phone} required />
        )}
      </div>
      <div className="mt16">
        <TextArea label="What they asked" optional value={f.inquiry} onChange={set("inquiry")} rows={3} hint="Don't record diagnoses or medical history." error={shown.inquiry} />
      </div>
      <div className="mt16">
        <Check label="The person agreed that we keep these details to answer their inquiry." checked={consent} onChange={setConsent} />
        {shown.consent_confirmed && (
          <p className="small" style={{ color: "var(--bad)", margin: "6px 0 0" }} role="alert">
            {shown.consent_confirmed}
          </p>
        )}
      </div>
    </Modal>
  );
}
