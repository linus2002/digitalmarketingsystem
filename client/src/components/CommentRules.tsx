import { useState } from "react";
import { api, useLoad } from "../lib/api";
import { ago } from "../lib/format";
import { useToast } from "./Toast";
import { Alert, Button, Check, ConfirmModal, Empty, LoadError, Modal, Skeleton, Switch, Tag, TextArea, TextField } from "./ui";

// Auto-replies (Comments page): words to look for in new comments, and how to answer them. The private message is
// the approved "private reply" template, which starts the inquiry assistant in the person's inbox (a new lead).

type RulePlatform = "facebook" | "instagram" | "youtube";
interface Rule {
  id: number;
  name: string;
  keywords: string[];
  platforms: RulePlatform[];
  public_reply: string | null;
  private_reply: boolean;
  enabled: boolean;
  uses: number;
  last_used_at: string | null;
  /** Set when new comments weren't answered because the wording fails today's compliance check. */
  compliance_issue?: string | null;
}
type Draft = Omit<Rule, "id" | "uses" | "last_used_at" | "compliance_issue">;

const NAMES: Record<RulePlatform, string> = { facebook: "Facebook", instagram: "Instagram", youtube: "YouTube" };
const EXAMPLE: Draft = {
  name: "Price questions",
  keywords: ["price", "how much", "magkano", "presyo", "hm"],
  platforms: ["facebook", "instagram"],
  public_reply: "Hi {name}, thanks for asking! We've sent you a message with the details.",
  private_reply: true,
  enabled: true,
};

export function CommentRulesButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button icon="bot" onClick={() => setOpen(true)}>
        Auto-replies
      </Button>
      {open && <CommentRules onClose={() => setOpen(false)} />}
    </>
  );
}

function CommentRules({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const { data, error, reload } = useLoad(() => api<{ rules: Rule[]; canManage: boolean }>("/comments/rules"), []);
  const [editing, setEditing] = useState<{ id: number | null; draft: Draft } | null>(null);
  const [removing, setRemoving] = useState<Rule | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [sample, setSample] = useState("");
  const [tried, setTried] = useState<string | null>(null);
  const [samplePlatform, setSamplePlatform] = useState<RulePlatform>("facebook");

  async function toggle(r: Rule, enabled: boolean) {
    try {
      await api(`/comments/rules/${r.id}`, { method: "PUT", body: { ...r, enabled } });
      reload();
    } catch (e) {
      toast.err("Couldn't change the rule", (e as Error).message);
    }
  }

  async function tryIt() {
    try {
      const r = await api<{ rule: { name: string } | null; word?: string; reason?: string; publicText?: string | null; sendPrivate?: boolean }>("/comments/rules/test", {
        method: "POST",
        body: { text: sample, platform: samplePlatform },
      });
      if (r.rule) {
        const how = [r.publicText && "answer in public", r.sendPrivate && "send the private message"].filter(Boolean).join(" and ");
        setTried(`"${r.rule.name}" would ${how || "answer"} (it found "${r.word}").${r.publicText ? ` Public reply: “${r.publicText}”` : ""}`);
      } else setTried(`No automatic answer. ${r.reason ?? ""}`.trim());
    } catch (e) {
      setTried((e as Error).message);
    }
  }

  const rules = data?.rules ?? [];
  const canManage = !!data?.canManage;
  return (
    <Modal
      wide
      title="Auto-replies"
      onClose={onClose}
      guardInput={false}
      actions={
        <>
          <Button variant="quiet" onClick={onClose}>
            Close
          </Button>
          {canManage && (
            <Button variant="primary" icon="plus" onClick={() => setEditing({ id: null, draft: rules.length ? { ...EXAMPLE, name: "", keywords: [], public_reply: "" } : EXAMPLE })}>
              New rule
            </Button>
          )}
        </>
      }
    >
      <p className="note mt0">
        When a new comment contains one of a rule's words, it's answered straight away: in public, with a private message that starts the inquiry assistant (so the
        person becomes a lead), or both. Comments about prescriptions, medicines, doses or availability are never answered automatically; they stay in the inbox for
        the pharmaceutical team.
      </p>
      {!data && error ? (
        // A refused load (e.g. no access) isn't retried on its own: show why instead of a loading placeholder forever.
        <LoadError error={error} retry={reload} />
      ) : !data ? (
        <Skeleton rows={3} />
      ) : rules.length === 0 ? (
        <Empty title="No auto-replies yet">{canManage ? "Press New rule. The first one comes filled in with an example for price questions." : "Ask someone who approves wording to add one."}</Empty>
      ) : (
        <div className="rules-list">
          {rules.map((r) => (
            <div key={r.id} className={`rule-card ${r.enabled ? "" : "off"}`}>
              <div className="spread">
                <b>{r.name}</b>
                <div className="row" style={{ gap: 6 }}>
                  {canManage && <Switch label={r.enabled ? "On" : "Off"} checked={r.enabled} onChange={(v) => void toggle(r, v)} />}
                  {canManage && (
                    <>
                      <Button size="sm" variant="quiet" icon="edit" onClick={() => setEditing({ id: r.id, draft: { ...r } })}>
                        Edit
                      </Button>
                      <Button size="sm" variant="quiet" icon="trash" onClick={() => setRemoving(r)}>
                        Delete
                      </Button>
                    </>
                  )}
                </div>
              </div>
              <div className="rule-words">
                {r.keywords.map((k) => (
                  <Tag key={k} tone="outline">
                    {k}
                  </Tag>
                ))}
              </div>
              <span className="sub">
                {r.platforms.map((p) => NAMES[p]).join(", ")} ·{" "}
                {[r.public_reply && "answers in public", r.private_reply && "sends the private message"].filter(Boolean).join(" and ")} · used {r.uses} time
                {r.uses === 1 ? "" : "s"}
                {r.last_used_at ? `, last ${ago(r.last_used_at)}` : ""}
              </span>
              {r.public_reply && <p className="rule-reply">“{r.public_reply}”</p>}
              {r.enabled && r.compliance_issue && (
                <Alert tone="warn">
                  Not answering right now: {r.compliance_issue}. Edit the wording (or the template) so it passes, or switch the rule off.
                </Alert>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="rule-try">
        <TextField label="Try a comment" optional value={sample} onChange={(e) => { setSample(e.target.value); setTried(null); }} placeholder="Magkano po ito?" />
        <select
          className="select"
          style={{ width: 140 }}
          aria-label="As a comment on"
          value={samplePlatform}
          onChange={(e) => {
            setSamplePlatform(e.target.value as RulePlatform);
            setTried(null);
          }}
        >
          {(Object.keys(NAMES) as RulePlatform[]).map((p) => (
            <option key={p} value={p}>
              On {NAMES[p]}
            </option>
          ))}
        </select>
        <Button size="sm" variant="soft" disabled={!sample.trim()} onClick={() => void tryIt()}>
          Check
        </Button>
      </div>
      {tried && <p className="note mt0" role="status">{tried}</p>}

      {editing && <RuleEditor id={editing.id} initial={editing.draft} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); reload(); }} />}
      {removing && (
        <ConfirmModal
          title={`Delete "${removing.name}"?`}
          confirmLabel="Delete"
          warning="New comments with its words will wait in the inbox for the team instead."
          onClose={() => setRemoving(null)}
          busy={removeBusy}
          onConfirm={async () => {
            // Busy while it's being deleted, so a double click doesn't send two deletes.
            if (removeBusy) return;
            setRemoveBusy(true);
            try {
              await api(`/comments/rules/${removing.id}`, { method: "DELETE" });
              setRemoving(null);
              reload();
            } catch (e) {
              toast.err("Couldn't delete the rule", (e as Error).message);
            } finally {
              setRemoveBusy(false);
            }
          }}
        />
      )}
    </Modal>
  );
}

function RuleEditor({ id, initial, onClose, onSaved }: { id: number | null; initial: Draft; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [d, setD] = useState<Draft>(initial);
  const [words, setWords] = useState(initial.keywords.join(", "));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keywords = words
    .split(/[,\n]/)
    .map((w) => w.trim())
    .filter(Boolean);
  const ok = d.name.trim() && keywords.length && d.platforms.length && (d.public_reply?.trim() || d.private_reply);
  const privateOnly = d.platforms.length === 1 && d.platforms[0] === "youtube";

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const body = { ...d, keywords, public_reply: d.public_reply?.trim() || null };
      await api(id ? `/comments/rules/${id}` : "/comments/rules", { method: id ? "PUT" : "POST", body });
      toast.ok(id ? "Rule saved" : "Rule added", "It answers new comments from now on.");
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={id ? "Edit auto-reply" : "New auto-reply"}
      onClose={onClose}
      actions={
        <>
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!ok} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="stackv" style={{ gap: 14 }}>
        <TextField label="Name" value={d.name} maxLength={80} onChange={(e) => setD({ ...d, name: e.target.value })} placeholder="Price questions" />
        <TextArea
          label="Words to look for"
          rows={2}
          value={words}
          onChange={(e) => setWords(e.target.value)}
          hint="Separate with commas. Whole words only, any capitals: “price” matches “PRICE?” but not “priceless”. English and Filipino both work."
        />
        <fieldset className="rule-plats">
          <legend className="lab-sm">On</legend>
          {(Object.keys(NAMES) as RulePlatform[]).map((p) => (
            <Check
              key={p}
              label={NAMES[p]}
              checked={d.platforms.includes(p)}
              onChange={(v) => setD({ ...d, platforms: v ? [...d.platforms, p] : d.platforms.filter((x) => x !== p) })}
            />
          ))}
        </fieldset>
        <TextArea
          label="Public reply"
          optional
          rows={3}
          maxLength={1000}
          value={d.public_reply ?? ""}
          onChange={(e) => setD({ ...d, public_reply: e.target.value })}
          hint="Everyone sees this under the comment. {name} becomes their first name. It's checked against the brand rules when you save. No prices, medical advice or promises."
        />
        <Switch
          label="Also send the private message (Facebook and Instagram)"
          checked={d.private_reply}
          onChange={(v) => setD({ ...d, private_reply: v })}
        />
        <p className="note mt0">
          The private message is the approved “Comments: private reply” wording from Templates. When they answer it, the inquiry assistant takes their details and
          the inquiry appears under Leads.
        </p>
        {privateOnly && d.private_reply && !d.public_reply?.trim() && <Alert tone="warn">YouTube has no private messages: add a public reply too.</Alert>}
        {error && <Alert tone="bad">{error}</Alert>}
      </div>
    </Modal>
  );
}
