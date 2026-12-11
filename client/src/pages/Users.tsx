import { useState } from "react";
import { Link } from "react-router-dom";
import { api, useLoad } from "../lib/api";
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
  const [edit, setEdit] = useState<(Partial<U> & { password?: string }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    if (!edit) return;
    setBusy(true);
    setErr(null);
    try {
      const role = edit.role ?? "admin";
      if (edit.id) await api(`/users/${edit.id}`, { method: "PATCH", body: { name: edit.name, role, is_active: edit.is_active, password: edit.password || undefined } });
      else await api("/users", { body: { email: edit.email, name: edit.name, role, password: edit.password } });
      toast.ok(edit.id ? "User updated" : "User added", edit.id ? (edit.password && edit.id !== me?.id ? "They choose a new password of their own at their next sign-in." : undefined) : "Share the password with them privately. They choose their own at their first sign-in.");
      const self = edit.id === me?.id;
      setEdit(null);
      await reload();
      // Your own name shows in the sidebar: pick up the change now
      if (self) await refresh();
    } catch (e) {
      setErr((e as Error).message);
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
                      <Button size="sm" variant="quiet" icon="edit" onClick={() => { setErr(null); setEdit({ ...u }); }}>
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
          title={edit.id ? `Edit ${edit.name}` : "Add user"}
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
            {!edit.id && <TextField label="Email" type="email" value={edit.email ?? ""} onChange={(e) => setEdit({ ...edit, email: e.target.value })} autoFocus />}
            <TextField label="Name" value={edit.name ?? ""} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
            <SelectField
              label="Role"
              value={edit.role ?? "admin"}
              disabled={edit.id === me?.id}
              onChange={(e) => setEdit({ ...edit, role: e.target.value })}
              options={data?.roles ?? [{ value: "admin", label: "Administrator" }]}
              hint={edit.id === me?.id ? "You can't change your own role." : ROLE_HINT[edit.role ?? "admin"]}
            />
            <TextField
              label={edit.id ? "New password" : "Password"}
              optional={!!edit.id}
              type="password"
              autoComplete="new-password"
              value={edit.password ?? ""}
              onChange={(e) => setEdit({ ...edit, password: e.target.value })}
              hint={`At least 12 characters, with letters and a number. ${edit.id && edit.id !== me?.id ? "They'll be asked to choose their own at their next sign-in." : edit.id ? "" : "They'll be asked to choose their own at their first sign-in."}`.trim()}
            />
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
                <Link to={`/leads?filter=all&owner=${edit.id}`}>See their open inquiries</Link> and change each one's Owner before turning the account off.
              </Alert>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
