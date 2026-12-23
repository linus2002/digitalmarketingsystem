import { useState } from "react";
import { Link } from "react-router-dom";
import { api, ApiError, useLoad } from "../lib/api";
import { useAuth } from "../lib/auth";
import { ago } from "../lib/format";
import { useToast } from "../components/Toast";
import { Alert, Avatar, Button, LoadError, Modal, PageHead, SelectField, Skeleton, Tag, TextField } from "../components/ui";

interface U {
  id: number;
  email: string;
  name: string;
  role: string;
  is_active: boolean;
  last_login_at: string | null;
  /** Inquiries still assigned to them. */
  open_leads?: number;
}

const ROLE_HINT: Record<string, string> = {
  admin: "Everything, including users and settings.",
  marketing_manager: "Writes, approves (not their own) and schedules posts; campaigns and brand rules.",
  marketer: "Writes posts and sends them for review. Can't approve or schedule.",
  pharma_team: "Signs off medical wording and handles prescription and medical inquiries.",
  lead_agent: "Answers the inquiries assigned to them.",
  viewer: "Can look, not change.",
};

export function UsersPage() {
  const { user: me, refresh } = useAuth();
  const toast = useToast();
  const { data, error, loading, reload } = useLoad(() => api<{ users: U[]; roles: { value: string; label: string }[] }>("/users"), []);
  /** origName: the name as saved, for the dialog's title (it doesn't change while the name is being typed). */
  const [edit, setEditRaw] = useState<(Partial<U> & { password?: string; origName?: string }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [fieldErr, setFieldErr] = useState<{ email?: string; name?: string; password?: string }>({});
  const setEdit = (e: typeof edit) => {
    setEditRaw(e);
    if (!e) setFieldErr({});
  };

  /** The same rules as the server, in plain words by each box. */
  function check(e: NonNullable<typeof edit>) {
    const fe: typeof fieldErr = {};
    const name = (e.name ?? "").trim();
    if (!name) fe.name = "Enter their name.";
    else if (name.length > 100) fe.name = "Keep the name under 100 characters.";
    if (!e.id) {
      const email = (e.email ?? "").trim();
      if (!email) fe.email = "Enter their email address.";
      else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fe.email = "Enter a valid email address, like name@example.com.";
    }
    const pw = e.password ?? "";
    if (!e.id && !pw) fe.password = "Choose a password for their first sign-in.";
    else if (pw) {
      if (pw.length < 12) fe.password = "Use at least 12 characters.";
      else if (pw.length > 200) fe.password = "Keep it under 200 characters.";
      else if (!/[a-zA-Z]/.test(pw) || !/\d/.test(pw)) fe.password = "Use letters and at least one number.";
    }
    return fe;
  }

  async function save() {
    if (!edit) return;
    const fe = check(edit);
    setFieldErr(fe);
    if (fe.email || fe.name || fe.password) return;
    setBusy(true);
    setErr(null);
    try {
      const role = edit.role ?? "admin";
      // Your own password changes in Your account (with your current one), never here.
      const password = edit.id === me?.id ? undefined : edit.password || undefined;
      if (edit.id) await api(`/users/${edit.id}`, { method: "PATCH", body: { name: edit.name?.trim(), role, is_active: edit.is_active, password } });
      else await api("/users", { body: { email: edit.email?.trim(), name: edit.name?.trim(), role, password: edit.password } });
      toast.ok(edit.id ? "User updated" : "User added", edit.id ? (edit.password && edit.id !== me?.id ? "They choose a new password of their own at their next sign-in." : undefined) : "Share the password with them privately. They choose their own at their first sign-in.");
      const self = edit.id === me?.id;
      setEdit(null);
      await reload();
      // Your own name shows in the sidebar: pick up the change now
      if (self) await refresh();
    } catch (e) {
      // The email is already someone's: said by the Email box, where it can be fixed.
      if (!edit.id && e instanceof ApiError && (e.details as { field?: string } | undefined)?.field === "email") setFieldErr((f) => ({ ...f, email: e.message }));
      else setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const roleLabel = (r: string) => data?.roles.find((x) => x.value === r)?.label ?? r;
  return (
    <>
      <PageHead
        title="Users"
        sub="The role decides what someone can do. Nobody approves or signs off a post they wrote or last edited, administrators included, unless they're the only one who could."
        actions={<Button variant="primary" icon="plus" onClick={() => { setErr(null); setEdit({ is_active: true, role: "marketer" }); }}>Add user</Button>}
      />
      {data && data.users.filter((u) => u.is_active).every((u) => u.role === "admin") && (
        <Alert tone="warn" title="Everyone is an administrator">
          Everyone can do everything, including users and settings. Give writers the Marketer role, approvers Marketing manager and the pharmacists Pharmaceutical team, so each person only has what their job needs.
        </Alert>
      )}
      {error && <LoadError error={error} retry={reload} />}
      {loading && !data && <Skeleton />}
      {data && (
        <div className="table-wrap">
          <div className="table-scroll">
            <table className="users-table">
              <thead>
                <tr>
                  <th>Person</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th>Last sign-in</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data.users.map((u) => (
                  <tr key={u.id}>
                    <td>
                      <div className="cell-who">
                        <Avatar name={u.name} white={!u.is_active} />
                        <div>
                          <span className="name">{u.name}</span>
                          <span className="sub">{u.email}</span>
                        </div>
                      </div>
                    </td>
                    <td>
                      <Tag tone="outline">{roleLabel(u.role)}</Tag>
                    </td>
                    <td>{u.is_active ? <Tag tone="good" dot>Active</Tag> : <Tag tone="mute" dot>Deactivated</Tag>}</td>
                    <td>
                      <span className="sm-only">Last sign-in </span>
                      {u.last_login_at ? ago(u.last_login_at) : <span className="muted">Never</span>}
                    </td>
                    <td className="right">
                      <Button size="sm" variant="quiet" icon="edit" onClick={() => { setErr(null); setEdit({ ...u, origName: u.name }); }}>
                        Edit
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {edit && (
        <Modal
          title={edit.id ? `Edit ${edit.origName ?? edit.name}` : "Add user"}
          onClose={() => setEdit(null)}
          actions={
            <>
              <Button variant="quiet" onClick={() => setEdit(null)}>
                Cancel
              </Button>
              <Button variant="primary" loading={busy} onClick={save}>
                Save
              </Button>
            </>
          }
        >
          <div className="stackv">
            {err && <Alert tone="bad">{err}</Alert>}
            {!edit.id && (
              <TextField
                label="Email"
                type="email"
                value={edit.email ?? ""}
                onChange={(e) => {
                  setEdit({ ...edit, email: e.target.value });
                  setFieldErr((f) => ({ ...f, email: undefined }));
                }}
                error={fieldErr.email}
                autoFocus
              />
            )}
            <TextField
              label="Name"
              value={edit.name ?? ""}
              onChange={(e) => {
                setEdit({ ...edit, name: e.target.value });
                setFieldErr((f) => ({ ...f, name: undefined }));
              }}
              error={fieldErr.name}
            />
            <SelectField
              label="Role"
              value={edit.role ?? "admin"}
              disabled={edit.id === me?.id}
              onChange={(e) => setEdit({ ...edit, role: e.target.value })}
              options={data?.roles ?? [{ value: "admin", label: "Administrator" }]}
              hint={edit.id === me?.id ? "You can't change your own role." : ROLE_HINT[edit.role ?? "admin"]}
            />
            {edit.id === me?.id ? (
              // Your own password needs your current one: that's in Your account.
              <p className="note mt0 mb0">
                To change your own password, go to{" "}
                <Link to="/account" onClick={() => setEdit(null)}>
                  Your account
                </Link>
                .
              </p>
            ) : (
              <TextField
                label={edit.id ? "New password" : "Password"}
                optional={!!edit.id}
                type="password"
                autoComplete="new-password"
                value={edit.password ?? ""}
                onChange={(e) => {
                  setEdit({ ...edit, password: e.target.value });
                  setFieldErr((f) => ({ ...f, password: undefined }));
                }}
                error={fieldErr.password}
                hint={`At least 12 characters, with letters and a number. ${edit.id ? "They'll be asked to choose their own at their next sign-in." : "They'll be asked to choose their own at their first sign-in."}`}
              />
            )}
            {edit.id && edit.id !== me?.id && (
              <SelectField
                label="Account"
                value={edit.is_active ? "1" : "0"}
                onChange={(e) => setEdit({ ...edit, is_active: e.target.value === "1" })}
                options={[
                  { value: "1", label: "Active" },
                  { value: "0", label: "Turned off (can't sign in)" },
                ]}
              />
            )}
            {/* Turning someone off: say what they still hold, so it can be handed over first. */}
            {edit.id && edit.is_active === false && (edit.open_leads ?? 0) > 0 && (
              <Alert tone="warn" title={`${edit.name} still owns ${edit.open_leads} open inquir${edit.open_leads === 1 ? "y" : "ies"}`}>
                They stay assigned to them and nobody else is told.{" "}
                <Link to={`/leads?filter=all&owner=${edit.id}`} onClick={() => setEdit(null)}>
                  See their open inquiries
                </Link> and change each one's Owner before turning the account off.
              </Alert>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
