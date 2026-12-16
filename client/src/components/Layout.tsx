import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigationType } from "react-router-dom";
import { Icon, type IconName } from "./Icons";
import { TopBar } from "./TopBar";
import { useAuth } from "../lib/auth";
import { api, serverOffline } from "../lib/api";
import { readCollapsed, saveCollapsed } from "../lib/theme";
import logoMark from "../../images/logo-mark.png";

interface Item {
  to: string;
  label: string;
  icon: IconName;
  /** Shown when the user has this permission */
  perm?: string;
  /** ...or any one of these */
  anyOf?: string[];
  count?: number;
  /** Where the badge goes (a filtered list of what's waiting) */
  countTo?: string;
  countLabel?: string;
  end?: boolean;
  /** Other pages this entry stands for (it shows as current on them too). */
  also?: string[];
}

export const BRAND = { name: "Digital Marketing", short: "GM", org: "Department" };

/** GET /api/status */
export interface SystemStatus {
  ai: { ready: boolean; label: string; model: string; problem?: string; fix?: string };
  facebook: { connected: boolean; pageName?: string };
  publishTestMode: boolean;
  messengerTestMode: boolean;
  businessName: string;
}

const NARROW = "(max-width: 960px)";
const BADGE_POLL_MS = 60_000;

function useNarrow() {
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && window.matchMedia(NARROW).matches);
  useEffect(() => {
    const mq = window.matchMedia(NARROW);
    const on = () => setNarrow(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return narrow;
}


type BadgeKind = "test" | "ai";

interface PauseInfo {
  paused: boolean;
  reason?: string | null;
  byName?: string | null;
  at?: string | null;
}

/** Publishing is paused: shown on every page, and can't be hidden, until someone resumes it. */
function PauseBanner({ pause, canResume }: { pause: PauseInfo | null; canResume: boolean }) {
  if (!pause?.paused) return null;
  return (
    <div className="sys-banners">
      <div className="sys-banner warn pause-banner" role="status">
        <Icon name="alert" size={18} />
        <span className="grow sys-body">
          <strong className="sys-title">Publishing is paused</strong>
          <span className="sys-text">
            {pause.reason ? `${pause.reason}. ` : ""}Nothing goes out on any platform{pause.byName ? ` (paused by ${pause.byName})` : ""}.{" "}
            {canResume ? <Link to="/calendar">Resume on the calendar</Link> : "A manager who schedules posts can resume it."}
          </span>
        </span>
      </div>
    </div>
  );
}

/** A small outlined icon with overlapping colored dots (brand blue, green and a yellow-to-red blend) for the notices. */
function BannerBadge({ kind }: { kind: BadgeKind }) {
  const grad = `sysb-${useId().replace(/:/g, "")}`;
  return (
    <svg className="sys-badge" viewBox="0 0 36 36" aria-hidden="true">
      <defs>
        <linearGradient id={grad} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--yellow)" />
          <stop offset="1" stopColor="var(--red)" />
        </linearGradient>
      </defs>
      <g fill="var(--canvas)" stroke="var(--ink)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        {kind === "test" ? (
          <>
            <path d="M19.5 4v9l-6.8 12.4A3 3 0 0 0 15.3 30h13.4a3 3 0 0 0 2.6-4.6L24.5 13V4" />
            <path d="M17.5 4h9M15.6 21h12.8" fill="none" />
          </>
        ) : (
          <path d="M23 4.5c1 5.6 3.4 8 9 9-5.6 1-8 3.4-9 9-1-5.6-3.4-8-9-9 5.6-1 8-3.4 9-9z" />
        )}
      </g>
      <circle cx="8" cy="15" r="5" fill="var(--blue)" />
      <circle cx="9" cy="24" r="5" fill="var(--green)" />
      <circle cx="15.5" cy="27.5" r="4.5" fill={`url(#${grad})`} stroke="var(--canvas)" strokeWidth="1.2" />
    </svg>
  );
}

/**
 * Shown while the server can't be reached (stopped, restarting, network down). Pages keep what they already show
 * and reload on their own; this checks every few seconds and disappears, with a short "back" note, once it answers.
 */
function ConnectionBanner() {
  const [down, setDown] = useState(serverOffline);
  const [back, setBack] = useState(false);
  useEffect(() => {
    const off = () => {
      setDown(true);
      setBack(false);
    };
    const on = () => {
      setDown(false);
      setBack(true);
      window.setTimeout(() => setBack(false), 4000);
    };
    window.addEventListener("server-offline", off);
    window.addEventListener("server-online", on);
    return () => {
      window.removeEventListener("server-offline", off);
      window.removeEventListener("server-online", on);
    };
  }, []);
  // While down, knock every few seconds so everything recovers as soon as the server is back.
  useEffect(() => {
    if (!down) return;
    const t = window.setInterval(() => void api("/health").catch(() => undefined), 4000);
    return () => window.clearInterval(t);
  }, [down]);
  if (!down && !back) return null;
  return (
    <div className="sys-banners">
      <div className={`sys-banner ${down ? "warn" : "info"}`} role="status" aria-live="polite">
        <span className="grow sys-body">
          <strong className="sys-title">{down ? "Reconnecting to the server…" : "Connected again"}</strong>
          <span className="sys-text">
            {down ? "The server isn't answering right now. Your work on this page stays put, and everything reloads by itself when it's back." : "Everything is up to date."}
          </span>
        </span>
      </div>
    </div>
  );
}

/**
 * Slim notices about how the system is set up: Test mode, AI not ready. Hiding one is remembered on this computer for
 * as long as the setting stays the same (a change of test mode shows it again). On a phone, one line with "Details".
 */
function StatusBanner({ status, isAdmin }: { status: SystemStatus | null; isAdmin: boolean }) {
  const [, rerender] = useState(0);
  const { can } = useAuth();
  // Per notice: opening one notice's details doesn't open the others.
  const [details, setDetails] = useState<Record<string, boolean>>({});
  const narrow = useNarrow();
  if (!status) return null;
  // Only the parts that matter to this person: posting for those who work on posts, replies for those who answer.
  const postsPart = status.publishTestMode && can("posts.edit");
  const repliesPart = status.messengerTestMode && (can("leads.reply") || isAdmin);
  const test = postsPart || repliesPart;
  const modeKey: Record<string, string> = { test: `${status.publishTestMode ? "p" : ""}${status.messengerTestMode ? "m" : ""}`, ai: status.ai.ready ? "ok" : "down" };
  const isHidden = (k: string) => {
    try {
      return localStorage.getItem(`banner.${k}`) === modeKey[k];
    } catch {
      return false;
    }
  };
  const hide = (k: string) => {
    try {
      localStorage.setItem(`banner.${k}`, modeKey[k]);
    } catch {
      /* private mode: hidden for now only */
    }
    rerender((n) => n + 1);
  };
  // When test mode (or the AI problem) is over, the "hidden" note is forgotten: if it comes back, so does the banner.
  try {
    if (!test) localStorage.removeItem("banner.test");
    if (status.ai.ready) localStorage.removeItem("banner.ai");
  } catch {
    /* private mode */
  }
  const hidden = { test: isHidden("test"), ai: isHidden("ai") };
  // One accurate message for every channel (the Comments page relies on it rather than adding its own).
  const testText = [
    postsPart ? "Posts aren't sent to any social platform." : status.publishTestMode ? "" : can("posts.edit") ? "Posts are published for real." : "",
    repliesPart
      ? "Messenger and Instagram replies, comment replies and hiding comments are recorded but not sent."
      : status.messengerTestMode
        ? ""
        : can("leads.reply")
          ? "Messenger, Instagram and comment replies are sent for real."
          : "",
  ]
    .filter(Boolean)
    .join(" ");
  const notices: { key: string; tone: "info" | "warn"; badge: BadgeKind; title: string; text: string; link?: { to: string; label: string } }[] = [];
  if (test && !hidden.test)
    notices.push({ key: "test", tone: "info", badge: "test", title: postsPart && repliesPart ? "Test mode is on" : postsPart ? "Posting is in test mode" : "Messenger is in test mode", text: `${testText} ${isAdmin ? "Set in the server's .env file (PUBLISH_DRY_RUN, MESSENGER_DRY_RUN)." : "Your administrator turned this on."}`, link: isAdmin ? { to: "/settings?tab=facebook", label: "See the status" } : undefined });
  // Only for the people who use the AI (the studio and the bots); others can't do anything about it.
  if (!status.ai.ready && !hidden.ai && (can("content.generate") || isAdmin))
    notices.push({
      key: "ai",
      tone: "warn",
      badge: "ai",
      title: `${status.ai.label} isn't ready`,
      text: `${status.ai.problem ?? ""} ${status.ai.fix ?? ""}`.trim() || "The bots can't write until it's running.",
    });
  if (!notices.length) return null;
  return (
    <div className="sys-banners">
      {notices.map((n) => (
        <div key={n.key} className={`sys-banner ${n.tone}`} role="status">
          <BannerBadge kind={n.badge} />
          <span className="grow sys-body">
            <strong className="sys-title">{n.title}</strong>
            {(!narrow || details[n.key]) && (
              <span className="sys-text">
                {n.text}
                {n.link && (
                  <>
                    {" "}
                    <Link to={n.link.to}>{n.link.label}</Link>
                  </>
                )}
              </span>
            )}
            {/* On a phone: one button that opens and folds this notice (it stays where it is, so focus isn't lost). */}
            {narrow && (
              <button type="button" className="linklike sys-more" aria-expanded={!!details[n.key]} onClick={() => setDetails((d) => ({ ...d, [n.key]: !d[n.key] }))}>
                {details[n.key] ? "Less" : "Details"}
              </button>
            )}
          </span>
          <button type="button" className="sys-x" aria-label="Hide this notice" onClick={() => hide(n.key)}>
            <Icon name="x" size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function Layout() {
  const { user, can } = useAuth();
  const loc = useLocation();
  const narrow = useNarrow();
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const mini = collapsed && !narrow;
  // Label shown beside an icon in the collapsed rail. Fixed-position so the sidebar's scroll box doesn't clip it.
  const [tip, setTip] = useState<{ label: string; top: number; left: number } | null>(null);
  const showTip = (label: string) => (e: { currentTarget: HTMLElement }) => {
    if (!mini) return;
    const r = e.currentTarget.getBoundingClientRect();
    setTip({ label, top: r.top + r.height / 2, left: r.right + 10 });
  };
  const hideTip = () => setTip(null);
  useEffect(() => {
    if (!mini) setTip(null);
  }, [mini]);
  const toggleCollapsed = () =>
    setCollapsed((c) => {
      saveCollapsed(!c);
      return !c;
    });
  const [counts, setCounts] = useState<{ review?: number; leads?: number; comments?: number; signoff?: number; signoffExtra?: number }>({});
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [pause, setPause] = useState<PauseInfo | null>(null);
  const sideRef = useRef<HTMLElement>(null);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const firstRender = useRef(true);

  const canPosts = can("posts.view");
  const loadBadges = useCallback(() => {
    api<{ review: number; leads: number; comments?: number; signoff?: number; signoffExtra?: number }>("/status/badges")
      .then((r) => setCounts({ review: r.review, leads: r.leads, comments: r.comments, signoff: r.signoff, signoffExtra: r.signoffExtra ?? r.signoff }))
      .catch(() => undefined);
    // Whether publishing is paused: everyone who works with posts sees it on every page.
    if (canPosts)
      api<PauseInfo>("/schedule/pause")
        .then((p) => setPause(p.paused ? p : null))
        .catch(() => undefined);
  }, [canPosts]);
  // The calendar's pause switch tells the shell straight away.
  useEffect(() => {
    window.addEventListener("publishing-pause-changed", loadBadges);
    return () => window.removeEventListener("publishing-pause-changed", loadBadges);
  }, [loadBadges]);

  // System status (Test mode, AI, the business name): once per sign-in, and again when Settings saves the brand
  // (it only changes when the server restarts or settings change).
  useEffect(() => {
    const load = () =>
      api<SystemStatus>("/status")
        .then(setStatus)
        .catch(() => undefined);
    load();
    window.addEventListener("brand-settings-saved", load);
    return () => window.removeEventListener("brand-settings-saved", load);
  }, [user?.id]);

  // Badges: on every page change and every minute
  useEffect(() => {
    loadBadges();
    // Page changes only: the calendar and searches rewrite the address on every click or keystroke.
  }, [loc.pathname, loadBadges]);
  useEffect(() => {
    const t = window.setInterval(() => {
      if (document.visibilityState === "visible") loadBadges();
    }, BADGE_POLL_MS);
    return () => window.clearInterval(t);
  }, [loadBadges]);

  // New page: close the drawer, start at the top, and move focus to the content for keyboard users. Back and Forward
  // (POP) don't jump to the top: they go back to where the person was on that page (useScrollMemory).
  const navType = useNavigationType();
  const navTypeRef = useRef(navType);
  navTypeRef.current = navType;
  useScrollMemory(loc.key, navType);
  useEffect(() => {
    setOpen(false);
    if (navTypeRef.current !== "POP") window.scrollTo(0, 0);
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    mainRef.current?.focus({ preventScroll: true });
  }, [loc.pathname]);
  // A link that only changes the query (a badge opening a filtered list) closes the phone menu too.
  useEffect(() => {
    setOpen(false);
  }, [loc.search]);

  const closeDrawer = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) menuBtn.current?.focus();
  }, []);
  // A menu link closes the phone menu at once (not only after the page changes): if the click is held by a "Leave
  // without saving?" dialog, that dialog must not sit behind the menu's inert page.
  const onNavClick = () => {
    hideTip();
    if (narrow) setOpen(false);
  };

  // Drawer (phones and small tablets): hidden from keyboard and screen readers while closed
  const drawerHidden = narrow && !open;
  const colRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sideRef.current;
    if (!el) return;
    if (drawerHidden) el.setAttribute("inert", "");
    else el.removeAttribute("inert");
    // While the phone menu is open, the page behind it can't be reached (Tab stays in the menu, like a dialog).
    const col = colRef.current;
    if (col) {
      if (narrow && open) col.setAttribute("inert", "");
      else col.removeAttribute("inert");
    }
  }, [drawerHidden, narrow, open]);

  useEffect(() => {
    if (!open || !narrow) return;
    sideRef.current?.querySelector<HTMLElement>("a, button")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeDrawer(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, narrow, closeDrawer]);

  const groups: { title?: string; items: Item[] }[] = [
    {
      items: [
        { to: "/", label: "Home", icon: "home", end: true },
        { to: "/brief", label: "Morning brief", icon: "sun", perm: "reports.view" },
      ],
    },
    {
      title: "Plan",
      items: [
        { to: "/trends", label: "Trending topics", icon: "trend", perm: "trends.view" },
        { to: "/calendar", label: "Post calendar", icon: "cal", perm: "posts.view" },
        { to: "/campaigns", label: "Campaigns", icon: "flag", perm: "posts.view" },
      ],
    },
    {
      // "Content", not "Create": read-only roles (the pharmaceutical team, viewers) see their Posts here too.
      title: "Content",
      items: [
        { to: "/studio", label: "AI studio", icon: "spark", perm: "content.generate" },
        { to: "/bots", label: "AI bots", icon: "bot", perm: "content.generate" },
        {
          to: "/posts",
          label: "Posts",
          icon: "doc",
          perm: "posts.view",
          // Approvals waiting on this person, and for the pharmaceutical team, wording waiting on their sign-off.
          // A post waiting for both is counted once.
          count: (counts.review ?? 0) + (counts.signoffExtra ?? 0) || undefined,
          // Both kinds waiting: Home lists them together; otherwise straight to the one list.
          countTo: counts.review && counts.signoffExtra ? "/" : counts.review ? "/posts?status=in_review&for=me" : "/posts?for=signoff",
          countLabel: counts.review && counts.signoffExtra ? "waiting on you" : counts.review ? "waiting for your approval" : "waiting for your sign-off",
        },
      ],
    },
    {
      title: "Measure",
      items: [
        { to: "/analytics", label: "Analytics", icon: "chart", perm: "analytics.view" },
        // Reports covers the overview, the briefs, the digests and the publish log (tabs on each).
        { to: "/reports", label: "Reports", icon: "list", perm: "reports.view", also: ["/reports", "/logs/publishing"] },
      ],
    },
    {
      title: "Conversations",
      items: [
        { to: "/leads", label: "Inquiries", icon: "inbox", perm: "leads.view", count: counts.leads, countTo: can("leads.review") ? "/leads?filter=review" : "/leads?filter=waiting", countLabel: "waiting on you" },
        // The pharmaceutical team's badge opens their own tab.
        { to: "/comments", label: "Comments", icon: "msg", perm: "comments.view", count: counts.comments, countTo: can("leads.review") ? "/comments?show=review" : "/comments", countLabel: "questions in comments" },
        { to: "/templates", label: "Reply templates", icon: "reply", perm: "templates.view" },
      ],
    },
    {
      // "Admin" only for administrators; others see their one item here under "Setup" (not "Settings" over "Settings").
      title: can("users.manage") ? "Admin" : "Setup",
      items: [
        {
          to: "/settings",
          // The pharmaceutical team only has the Compliance rules there: named after it.
          label: !can("settings.manage") && !can("settings.brand") ? "Compliance rules" : "Settings",
          icon: "settings",
          anyOf: ["settings.manage", "settings.brand", "posts.compliance_signoff"],
        },
        { to: "/users", label: "Users", icon: "users", perm: "users.manage" },
        { to: "/logs/audit", label: "Audit log", icon: "shield", perm: "audit.view" },
      ],
    },
  ];
  const visible = (i: Item) => (!i.perm || can(i.perm)) && (!i.anyOf || i.anyOf.some((p) => can(p)));

  return (
    <div className={`app ${open ? "nav-open" : ""} ${mini ? "side-collapsed" : ""}`}>
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      {/* Pointer-only dismiss: keyboard users close with Escape or the Close button */}
      {open && <div className="scrim" aria-hidden="true" onClick={() => closeDrawer(true)} />}
      <aside
        className="side"
        id="side-nav"
        ref={sideRef}
        aria-hidden={drawerHidden || undefined}
        aria-label="Menu"
        {...(narrow && open ? { role: "dialog", "aria-modal": true } : {})}
        onScroll={hideTip}
      >
        <div className="brand">
          <img className="mark mark-logo" src={logoMark} alt="" />
          <div className="grow">
            <b>{BRAND.name}</b>
            <span>{BRAND.org}</span>
          </div>
          {narrow ? (
            <button type="button" className="btn btn-icon side-close" aria-label="Close menu" onClick={() => closeDrawer(true)}>
              <Icon name="x" />
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-icon side-toggle"
              aria-label={mini ? "Expand menu" : "Collapse menu"}
              title={mini ? "Expand menu" : "Collapse menu"}
              aria-expanded={!mini}
              aria-controls="side-nav"
              onClick={toggleCollapsed}
            >
              <Icon name={mini ? "chev-r" : "chev-l"} />
            </button>
          )}
        </div>
        {can("posts.edit") && (
          <Link
            to="/posts/new"
            className="btn btn-primary side-create"
            aria-current={loc.pathname === "/posts/new" ? "page" : undefined}
            onMouseEnter={showTip("New post")}
            onMouseLeave={hideTip}
            onFocus={showTip("New post")}
            onBlur={hideTip}
            onClick={onNavClick}
          >
            <Icon name="plus" />
            <span>New post</span>
          </Link>
        )}
        <nav className="nav" aria-label="Main">
          {groups.map((g, gi) => {
            const items = g.items.filter(visible);
            if (!items.length) return null;
            const headId = `nav-g-${gi}`;
            return (
              <div key={gi} role={g.title ? "group" : undefined} aria-labelledby={g.title ? headId : undefined}>
                {g.title && (
                  <p className="nav-g" id={headId}>
                    {g.title}
                  </p>
                )}
                {items.map((i) => {
                  // Pages that belong under this item (the publish log under Reports) mark it current, for screen readers too.
                  const alsoHere = !!i.also?.some((p) => loc.pathname === p || loc.pathname.startsWith(`${p}/`));
                  // On a new post, "New post" is the current page, not Posts as well.
                  const exact = i.end || (i.to === "/posts" && loc.pathname === "/posts/new");
                  return (
                  <div key={i.to} className="nav-row">
                    <NavLink
                      to={i.to}
                      end={exact}
                      className={alsoHere ? "is-current" : undefined}
                      {...(alsoHere ? { "aria-current": "page" as const } : {})}
                      onMouseEnter={showTip(i.label)}
                      onMouseLeave={hideTip}
                      onFocus={showTip(i.label)}
                      onBlur={hideTip}
                      onClick={onNavClick}
                    >
                      <Icon name={i.icon} />
                      <span className="grow">{i.label}</span>
                    </NavLink>
                    {!!i.count &&
                      (i.countTo ? (
                        <Link to={i.countTo} className="count" onClick={onNavClick} aria-label={`${i.count} ${i.countLabel ?? ""}`.trim()} title={`${i.count} ${i.countLabel ?? ""}`.trim()}>
                          {i.count}
                        </Link>
                      ) : (
                        <span className="count">{i.count}</span>
                      ))}
                  </div>
                  );
                })}
              </div>
            );
          })}
        </nav>
      </aside>
      {mini && tip && (
        <div className="side-tip" style={{ top: tip.top, left: tip.left }} aria-hidden="true">
          {tip.label}
        </div>
      )}
      <div className="app-col" ref={colRef}>
        <TopBar
          org={status?.businessName ?? BRAND.org}
          start={
            narrow && (
              <>
                <button
                  ref={menuBtn}
                  type="button"
                  className="btn btn-icon"
                  aria-label="Open menu"
                  aria-expanded={open}
                  aria-controls="side-nav"
                  onClick={() => setOpen(true)}
                >
                  <Icon name="menu" />
                </button>
                <span className="appbar-brand">
                  <img className="mark mark-logo" src={logoMark} alt="" />
                  {BRAND.name}
                </span>
              </>
            )
          }
        />
        <main className="main" id="main" ref={mainRef} tabIndex={-1}>
          <ConnectionBanner />
          <PauseBanner pause={pause} canResume={can("posts.schedule")} />
          <StatusBanner status={status} isAdmin={user?.role === "admin"} />
          <Outlet />
        </main>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- scroll memory

const SCROLL_STORE = "scroll-positions";
const SCROLL_KEEP = 50;
/** react-router's key for an entry loaded fresh by the browser: shared by all of them, so never stored. */
const FRESH_KEY = "default";

function readScrolls(): Record<string, number> {
  try {
    const v = JSON.parse(sessionStorage.getItem(SCROLL_STORE) ?? "{}");
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/**
 * Back and Forward return to where the person was on a page. Most lists load after the page appears, so the browser's
 * own restoring (done at once, on a page that's still short) lands near the top. Instead, the position is kept for each
 * history entry (this tab's sessionStorage, so it survives a reload too), and on Back/Forward it's restored once the
 * page is tall enough: tried again on each frame for up to 1.5 seconds, and given up as soon as the person scrolls,
 * clicks or types themselves. A new page (a link) still starts at the top (the effect in Layout).
 */
function useScrollMemory(key: string, navType: string) {
  // Read once (lazy init, not on every render). react-router gives every entry the browser loaded fresh (a bookmark, a
  // link from an email, a reload of such an entry) the same key "default", so that key is never taken from storage
  // or saved there: it's only remembered for this visit, or every fresh load would jump to some other page's position.
  const [positions] = useState(() => {
    const all = readScrolls();
    delete all[FRESH_KEY];
    return { current: all };
  });
  const keyRef = useRef(key);
  // Updated before the browser can fire a scroll event for the new page (e.g. a shorter page clamping the position),
  // so that can't overwrite where the person was on the page they left.
  useLayoutEffect(() => {
    keyRef.current = key;
  }, [key]);

  // Remember the position as the person scrolls (once a frame), and save it a moment later.
  useEffect(() => {
    if ("scrollRestoration" in history) history.scrollRestoration = "manual";
    let frame = 0;
    let saveTimer = 0;
    const save = () => {
      const all = positions.current;
      const keys = Object.keys(all);
      // Only the most recent entries: older ones are dropped.
      for (const k of keys.slice(0, Math.max(0, keys.length - SCROLL_KEEP))) delete all[k];
      const kept = { ...all };
      delete kept[FRESH_KEY];
      try {
        sessionStorage.setItem(SCROLL_STORE, JSON.stringify(kept));
      } catch {
        // Storage full or blocked: positions are still kept for this visit.
      }
    };
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const k = keyRef.current;
        delete positions.current[k];
        positions.current[k] = Math.round(window.scrollY);
        window.clearTimeout(saveTimer);
        saveTimer = window.setTimeout(save, 250);
      });
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pagehide", save);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("pagehide", save);
      cancelAnimationFrame(frame);
      window.clearTimeout(saveTimer);
      save();
      if ("scrollRestoration" in history) history.scrollRestoration = "auto";
    };
  }, []);

  // Back or Forward (or a reload): go back to the remembered position once the page has grown tall enough.
  useEffect(() => {
    if (navType !== "POP") return;
    const target = positions.current[key];
    if (!target) return;
    let stopped = false;
    let frame = 0;
    const started = performance.now();
    const stop = () => {
      stopped = true;
      cancelAnimationFrame(frame);
      for (const ev of USER_SCROLL_EVENTS) window.removeEventListener(ev, stop);
    };
    for (const ev of USER_SCROLL_EVENTS) window.addEventListener(ev, stop, { passive: true });
    const attempt = () => {
      if (stopped) return;
      const room = document.documentElement.scrollHeight - window.innerHeight;
      const timeUp = performance.now() - started > 1500;
      if (room >= target || timeUp) {
        window.scrollTo(0, Math.min(target, Math.max(0, room)));
        stop();
        return;
      }
      frame = requestAnimationFrame(attempt);
    };
    attempt();
    return stop;
  }, [key, navType]);
}

/** The person moving the page themselves: restoring the old position stops. */
const USER_SCROLL_EVENTS = ["wheel", "touchstart", "keydown", "mousedown"] as const;
