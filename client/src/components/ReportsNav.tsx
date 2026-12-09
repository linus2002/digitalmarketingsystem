import { NavLink } from "react-router-dom";
import { useAuth } from "../lib/auth";

// The reports in one place: the overview, the morning briefs, the weekly digests and the publish log share these
// tabs, so each is one click from the others (the sidebar has one "Reports" entry for all of them).
const TABS = [
  { to: "/reports", label: "Overview", perm: "reports.view", end: true },
  { to: "/brief", label: "Morning briefs", perm: "reports.view", end: false },
  { to: "/reports/digest", label: "Weekly digests", perm: "reports.view", end: false },
  { to: "/logs/publishing", label: "Publish log", perm: "logs.view", end: false },
] as const;

export function ReportsNav() {
  const { can } = useAuth();
  const tabs = TABS.filter((t) => can(t.perm));
  if (tabs.length < 2) return null;
  return (
    <nav className="tabs tabs-links" aria-label="Reports" style={{ marginBottom: 20 }}>
      {tabs.map((t) => (
        <NavLink key={t.to} to={t.to} end={t.end}>
          {t.label}
        </NavLink>
      ))}
    </nav>
  );
}
