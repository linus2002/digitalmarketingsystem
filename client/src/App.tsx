import { Fragment, lazy, Suspense, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { useAuth } from "./lib/auth";
import { Layout } from "./components/Layout";
import { Alert, Button, Empty, LinkButton, Modal, Skeleton, TextField, useDocTitle } from "./components/ui";
import { LoginPage } from "./pages/Login";
import { LandingPage } from "./pages/Landing";
import { HomePage } from "./pages/Home";
import { PostsPage } from "./pages/Posts";
import { CampaignsPage, CampaignDetailPage } from "./pages/Campaigns";
import { ReportsPage } from "./pages/Reports";
import { BriefPage } from "./pages/Brief";
import { PublishLogPage, AuditLogPage } from "./pages/Logs";
import { LeadsPage } from "./pages/Leads";
import { TemplatesPage } from "./pages/Templates";
import { UsersPage } from "./pages/Users";
import { PublicInquiryPage } from "./pages/PublicInquiry";
import { AccountPage, PasswordForm } from "./pages/Account";
import logoMark from "../images/logo-mark.png";
import { CommentsPage } from "./pages/Comments";

// The biggest pages load only when first opened, so the first screen doesn't wait for all of them.
const TrendsPage = lazy(() => import("./pages/Trends").then((m) => ({ default: m.TrendsPage })));
const StudioPage = lazy(() => import("./pages/Studio").then((m) => ({ default: m.StudioPage })));
const BotsPage = lazy(() => import("./pages/Bots").then((m) => ({ default: m.BotsPage })));
const PostEditorPage = lazy(() => import("./pages/PostEditor").then((m) => ({ default: m.PostEditorPage })));
const CalendarPage = lazy(() => import("./pages/Calendar").then((m) => ({ default: m.CalendarPage })));
const AnalyticsPage = lazy(() => import("./pages/Analytics").then((m) => ({ default: m.AnalyticsPage })));
const DigestPage = lazy(() => import("./pages/Digest").then((m) => ({ default: m.DigestPage })));
const LeadDetailPage = lazy(() => import("./pages/LeadDetail").then((m) => ({ default: m.LeadDetailPage })));
const SettingsPage = lazy(() => import("./pages/Settings").then((m) => ({ default: m.SettingsPage })));

/** The loading placeholder while a page's code arrives (inside the layout, so the menu stays put). */
const page = (el: ReactNode) => <Suspense fallback={<Skeleton rows={4} />}>{el}</Suspense>;

function NoAccess() {
  useDocTitle("No access");
  return (
    <div className="board">
      <Empty title="This area isn't part of your role" action={<LinkButton to="/">Back to home</LinkButton>}>
        Ask an administrator if you need access.
      </Empty>
    </div>
  );
}

function NotFound() {
  useDocTitle("Page not found");
  return (
    <div className="board">
      <Empty art="lost" title="There's no page here" action={<LinkButton to="/">Back to home</LinkButton>}>
        The link may be old, or the page was moved. Use the menu, or go back home.
      </Empty>
    </div>
  );
}

/**
 * /login while signed in: home, unless this tab is signing out right now (then "Signing out…" for a moment). Only a
 * sign-out under way in this tab counts: after a reload the person is simply signed in, and goes home.
 */
function SignedInLogin() {
  const { signingOut } = useAuth();
  useDocTitle("Signing out");
  if (!signingOut) return <Navigate to="/" replace />;
  return (
    <div className="signing-out" role="status" aria-live="polite">
      <span className="spin" aria-hidden="true" />
      Signing out…
    </div>
  );
}

/** Shows the page only to roles that have `perm` (or any of `anyOf`). Pages set their own tab title through PageHead. */
function Guard({ perm, anyOf, children }: { perm?: string; anyOf?: string[]; children: ReactNode }) {
  const { can } = useAuth();
  const allowed = (!perm || can(perm)) && (!anyOf || anyOf.some((p) => can(p)));
  if (!allowed) return <NoAccess />;
  return <>{children}</>;
}

/** Shown over the current page when the session ends, so nothing typed into it is lost. */
function SessionExpiredDialog() {
  const { user, login, logout, signingOut } = useAuth();
  const [email, setEmail] = useState(user?.email ?? "");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [fieldErr, setFieldErr] = useState<{ email?: string; password?: string }>({});
  const [busy, setBusy] = useState(false);
  /** "Sign out" asks first here: whatever wasn't saved on the page behind goes with it. */
  const [confirmOut, setConfirmOut] = useState(false);

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    const fe: typeof fieldErr = {};
    if (!email.trim()) fe.email = "Enter your email.";
    if (!password) fe.password = "Enter your password.";
    setFieldErr(fe);
    if (fe.email || fe.password) return;
    setBusy(true);
    setError(null);
    try {
      await login(email.trim(), password);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={confirmOut ? "Sign out without saving?" : "Your session ended, sign in again"}
      onClose={() => undefined}
      // Answered with its own buttons only: no X, and Escape or a click outside does nothing.
      dismissible={false}
      onTop
      // The page behind is covered completely, not dimmed (App also hides it).
      opaque
      actions={
        confirmOut ? (
          <>
            <Button variant="quiet" onClick={() => setConfirmOut(false)}>
              Back
            </Button>
            <Button variant="danger" loading={signingOut} onClick={() => void logout({ confirmed: true })}>
              Sign out
            </Button>
          </>
        ) : (
          <>
            <Button variant="quiet" onClick={() => setConfirmOut(true)}>
              Sign out
            </Button>
            <Button variant="primary" type="submit" form="relogin-form" loading={busy}>
              Sign in
            </Button>
          </>
        )
      }
    >
      {confirmOut ? (
        <p style={{ margin: 0 }}>Anything on this page that isn't saved yet will be lost. To keep it, go back and sign in instead.</p>
      ) : (
      <form id="relogin-form" className="stackv" onSubmit={submit} noValidate>
        <p className="muted" style={{ margin: 0 }}>
          For your security you were signed out. Sign in to carry on: this page and anything you typed stay as they are. Anything you were saving when this
          happened wasn't saved, so try it again afterwards.
        </p>
        {error && <Alert tone="bad">{error}</Alert>}
        <TextField label="Email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} error={fieldErr.email} />
        <TextField
          label="Password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          error={fieldErr.password}
          autoFocus
        />
      </form>
      )}
    </Modal>
  );
}

export function App() {
  const { user, ready, sessionExpired } = useAuth();
  const loc = useLocation();
  /** The app has been on screen this visit (so a later forced password change shouldn't replace the page). */
  const appShown = useRef(false);
  // While the password overlay is up, the page behind it can't be reached by keyboard or screen readers.
  const behind = useRef<HTMLDivElement>(null);
  const overlay = !!user?.mustChangePassword && appShown.current;
  useEffect(() => {
    const el = behind.current;
    if (!el) return;
    if (overlay) el.setAttribute("inert", "");
    else el.removeAttribute("inert");
  }, [overlay]);

  if (loc.pathname.startsWith("/inquire")) return <PublicInquiryPage />;
  if (!ready)
    return (
      <div style={{ maxWidth: 480, margin: "20vh auto", padding: 16 }}>
        <Skeleton rows={2} />
      </div>
    );
  // Signed out: the home address shows the one-page overview, every other address asks to sign in.
  if (!user) {
    // The next person to sign in on this tab starts fresh (a first-time password is the whole screen for them).
    appShown.current = false;
    return loc.pathname === "/" ? <LandingPage /> : <LoginPage />;
  }
  // First sign-in with a password an administrator set: the whole screen. If the app was already open (the session
  // ended and they signed in again after a reset), it's shown over the page instead, so what they were doing stays.
  if (user.mustChangePassword && !appShown.current) return <FirstPasswordPage />;
  appShown.current = true;

  return (
    <>
    {/* While "sign in again" is up the page stays mounted (nothing typed is lost) but isn't shown: on a shared computer
        the next person mustn't read the previous one's customers behind the dialog. Set during render, not in an
        effect, so it's back before the dialog hands focus back to the page. */}
    <div ref={behind} style={{ display: "contents", visibility: sessionExpired ? "hidden" : undefined }} aria-hidden={sessionExpired || undefined}>
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<HomePage />} />
        <Route path="trends" element={<Guard perm="trends.view">{page(<TrendsPage />)}</Guard>} />
        <Route path="studio" element={<Guard perm="content.generate">{page(<StudioPage />)}</Guard>} />
        <Route path="bots" element={<Guard perm="content.generate">{page(<BotsPage />)}</Guard>} />
        <Route path="posts" element={<Guard perm="posts.view"><PostsPage /></Guard>} />
        <Route path="posts/new" element={<Guard perm="posts.edit"><PerRecord>{page(<PostEditorPage />)}</PerRecord></Guard>} />
        <Route path="posts/:id" element={<Guard perm="posts.view"><PerRecord>{page(<PostEditorPage />)}</PerRecord></Guard>} />
        <Route path="calendar" element={<Guard perm="posts.view">{page(<CalendarPage />)}</Guard>} />
        <Route path="campaigns" element={<Guard perm="posts.view"><CampaignsPage /></Guard>} />
        <Route path="campaigns/:id" element={<Guard perm="posts.view"><PerRecord><CampaignDetailPage /></PerRecord></Guard>} />
        <Route path="analytics" element={<Guard perm="analytics.view">{page(<AnalyticsPage />)}</Guard>} />
        <Route path="reports" element={<Guard perm="reports.view"><ReportsPage /></Guard>} />
        <Route path="brief" element={<Guard perm="reports.view"><BriefPage /></Guard>} />
        <Route path="brief/:id" element={<Guard perm="reports.view"><BriefPage /></Guard>} />
        <Route path="reports/digest" element={<Guard perm="reports.view">{page(<DigestPage />)}</Guard>} />
        <Route path="reports/digest/:id" element={<Guard perm="reports.view">{page(<DigestPage />)}</Guard>} />
        <Route path="logs/publishing" element={<Guard perm="logs.view"><PublishLogPage /></Guard>} />
        <Route path="logs/audit" element={<Guard perm="audit.view"><AuditLogPage /></Guard>} />
        <Route path="leads" element={<Guard perm="leads.view"><LeadsPage /></Guard>} />
        <Route path="leads/:id" element={<Guard perm="leads.view"><PerRecord>{page(<LeadDetailPage />)}</PerRecord></Guard>} />
        <Route path="comments" element={<Guard perm="comments.view"><CommentsPage /></Guard>} />
        <Route path="templates" element={<Guard perm="templates.view"><TemplatesPage /></Guard>} />
        <Route path="settings" element={<Guard anyOf={["settings.manage", "settings.brand", "posts.compliance_signoff"]}>{page(<SettingsPage />)}</Guard>} />
        <Route path="users" element={<Guard perm="users.manage"><UsersPage /></Guard>} />
        <Route path="account" element={<AccountPage />} />
        <Route path="login" element={<SignedInLogin />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
    </div>
    {sessionExpired && <SessionExpiredDialog />}
    {user.mustChangePassword && (
      <div className="first-pw-over" role="dialog" aria-modal="true" aria-label="Choose your own password">
        <FirstPasswordPage />
      </div>
    )}
    </>
  );
}

/**
 * A fresh page for every record. Going from one post (or inquiry) straight to another reuses the same route, and
 * without this, half-typed text and open dialogs from the first would carry over to the second.
 */
function PerRecord({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return <Fragment key={pathname}>{children}</Fragment>;
}

/** Shown instead of the app until someone signed in with a password an administrator set chooses their own. */
function FirstPasswordPage() {
  const { user, refresh, logout, signingOut } = useAuth();
  useDocTitle("Choose your password");
  return (
    <main className="first-pw">
      <div className="card soft stackv" style={{ gap: 14 }}>
        <img className="mark mark-logo" src={logoMark} alt="" style={{ width: 40, height: 40 }} />
        <h1 className="section" style={{ margin: 0 }}>
          Welcome, {user?.name.split(" ")[0]}
        </h1>
        <p className="muted mt0">
          An administrator set your password, so choose your own before you start. Only you will know it.
        </p>
        <PasswordForm currentLabel="Password you signed in with" autoFocus onDone={() => void refresh()} />
        {/* Lined up with the form's button, on the left. */}
        <div className="row">
          {/* Nothing else on screen can be saved meanwhile (the page behind, if any, can't be reached), so straight out. */}
          <Button variant="quiet" icon="logout" loading={signingOut} onClick={() => void logout({ confirmed: true })}>
            Sign out
          </Button>
        </div>
      </div>
    </main>
  );
}
