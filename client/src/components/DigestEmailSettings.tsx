import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, useLoad } from "../lib/api";
import { useAuth } from "../lib/auth";
import { fmtBiz } from "../lib/format";
import { useToast } from "./Toast";
import { Alert, Button, Check, LoadError, Skeleton, Switch } from "./ui";

interface Person {
  id: number;
  name: string;
  email: string;
  roleLabel: string;
}
interface Data {
  settings: { enabled: boolean; recipients: number[] };
  mail: { configured: boolean; dryRun: boolean; from: string; problem?: string };
  people: Person[];
  /** The last week an email went out (or failed). */
  last: { id: number; week_start: string; emailed_at: string | null; email_sent_to: number | null; email_error: string | null; email_attempts: number } | null;
  latest: { id: number; week_start: string; week_end: string } | null;
}
type Form = { enabled: boolean; recipients: number[] };
const key = (f: Form) => JSON.stringify({ enabled: f.enabled, recipients: [...f.recipients].sort((a, b) => a - b) });

/** Settings → Email reports: the weekly digest as a PDF, emailed to the chosen managers every Monday. */
export function DigestEmailTab({ onDirty }: { onDirty: (dirty: boolean) => void }) {
  const toast = useToast();
  const { user } = useAuth();
  const { data, error, reload } = useLoad(() => api<Data>("/settings/digest-email"), []);
  const [f, setF] = useState<Form | null>(null);
  const [saved, setSaved] = useState("");
  const [busy, setBusy] = useState<"" | "save" | "test">("");

  useEffect(() => {
    if (!data) return;
    // Only people who can still receive it (switched-off users, or ones who lost access to reports, drop out).
    const ok = new Set(data.people.map((p) => p.id));
    const v = { enabled: data.settings.enabled, recipients: data.settings.recipients.filter((id) => ok.has(id)) };
    setF(v);
    setSaved(key({ enabled: data.settings.enabled, recipients: data.settings.recipients }));
  }, [data]);
  const dirty = !!f && key(f) !== saved;
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);
  if (error) return <LoadError error={error} retry={reload} />;
  if (!data || !f) return <Skeleton />;

  const toggle = (id: number, on: boolean) => setF({ ...f, recipients: on ? [...f.recipients, id] : f.recipients.filter((x) => x !== id) });
  const noOne = f.enabled && !f.recipients.length;
  const me = data.people.find((p) => p.id === user?.id);

  async function save() {
    setBusy("save");
    try {
      const r = await api<{ settings: Form }>("/settings/digest-email", { method: "PUT", body: f });
      setF(r.settings);
      setSaved(key(r.settings));
      toast.ok(r.settings.enabled ? "Saved: the digest will be emailed every Monday" : "Saved: the Monday email is off");
    } catch (e) {
      toast.err("Couldn't save", (e as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function test() {
    setBusy("test");
    try {
      const r = await api<{ sentTo: string[]; dryRun: boolean }>("/settings/digest-email/test", { method: "POST" });
      if (r.dryRun) toast.info("Test email built but not sent", "The server is in email test mode (EMAIL_DRY_RUN), so nothing left it.");
      else toast.ok("Test email sent", `Check ${r.sentTo[0]}. It can take a minute, and may land in spam the first time.`);
    } catch (e) {
      toast.err("Couldn't send the test", (e as Error).message);
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="board">
      <p className="muted mt0">
        Every Monday, once last week's digest is written (from 8:00 AM Philippine time), it's emailed as a one-page PDF to the people chosen here, with
        the headline, the main numbers and a link to it.
      </p>

      {!data.mail.configured ? (
        <Alert tone="warn" title="Email isn't set up on the server">
          {data.mail.problem} You can choose the people now; nothing is sent until it's set up.
        </Alert>
      ) : data.mail.dryRun ? (
        <Alert tone="info" title="Test mode">
          Emails are built but not sent (EMAIL_DRY_RUN is on).
        </Alert>
      ) : null}

      <div className="mt16">
        <Switch label="Email the weekly digest every Monday" checked={f.enabled} onChange={(v) => setF({ ...f, enabled: v })} />
      </div>

      <fieldset className="mt16" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="field-label" style={{ fontWeight: 600, marginBottom: 6 }}>
          Send it to
        </legend>
        {data.people.length ? (
          <div style={{ display: "grid", gap: 6 }}>
            {data.people.map((p) => (
              <Check
                key={p.id}
                checked={f.recipients.includes(p.id)}
                onChange={(v) => toggle(p.id, v)}
                label={
                  <>
                    {p.name} <span className="muted">· {p.roleLabel} · {p.email}</span>
                  </>
                }
              />
            ))}
          </div>
        ) : (
          <p className="muted">Nobody can see reports yet.</p>
        )}
        <p className="muted" style={{ fontSize: 13 }}>
          Only people who can see reports are listed. To add someone, give them an account under <Link to="/users">Users</Link>.
        </p>
        {noOne && <p style={{ color: "var(--bad)", fontSize: 14 }}>Choose at least one person, or switch the email off.</p>}
      </fieldset>

      <div className="row mt16">
        <Button variant="primary" onClick={save} disabled={!dirty || noOne || !!busy} loading={busy === "save"}>
          Save
        </Button>
        <Button
          onClick={test}
          disabled={!data.mail.configured || !data.latest || !me || !!busy}
          loading={busy === "test"}
          title={!data.latest ? "There's no digest yet" : !me ? "Your account can't see reports" : undefined}
        >
          Send me a test
        </Button>
        {data.latest && me && <span className="muted" style={{ fontSize: 13 }}>Sends the latest digest to {me.email} only.</span>}
      </div>

      {data.last && (
        <div className="mt24" style={{ fontSize: 14 }}>
          {data.last.emailed_at ? (
            <p className="muted">
              Last sent {fmtBiz(data.last.emailed_at)} to {data.last.email_sent_to} {data.last.email_sent_to === 1 ? "person" : "people"}.
              {data.last.email_error && <span style={{ color: "var(--bad)" }}> {data.last.email_error}</span>}
            </p>
          ) : (
            <Alert tone="bad" title="Last week's email didn't go out">
              {data.last.email_error}
              {data.last.email_attempts >= 3 ? " It won't be tried again for that week." : " It's tried again every 15 minutes, up to 3 times."}
            </Alert>
          )}
        </div>
      )}
    </div>
  );
}
