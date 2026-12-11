// Which permission opens which page (as the routes in App.tsx guard them), so links can be offered only to people
// who can open them, instead of leading to "This area isn't part of your role".

const NEEDS: [prefix: string, perms: string[]][] = [
  // (More specific first.)
  ["/posts/new", ["posts.edit"]],
  ["/posts", ["posts.view"]],
  ["/calendar", ["posts.view"]],
  ["/campaigns", ["posts.view"]],
  ["/studio", ["content.generate"]],
  ["/bots", ["content.generate"]],
  ["/trends", ["trends.view"]],
  ["/analytics", ["analytics.view"]],
  ["/reports", ["reports.view"]],
  ["/brief", ["reports.view"]],
  ["/logs/publishing", ["logs.view"]],
  ["/logs/audit", ["audit.view"]],
  ["/leads", ["leads.view"]],
  ["/comments", ["comments.view"]],
  ["/templates", ["templates.view"]],
  ["/settings", ["settings.manage", "settings.brand", "posts.compliance_signoff"]],
  ["/users", ["users.manage"]],
];

/** Whether this person can open the page at `to` (any of the listed permissions will do). */
export function canOpen(to: string, can: (perm: string) => boolean): boolean {
  const path = to.split(/[?#]/)[0];
  // Settings tabs other than Compliance rules need the settings permissions themselves.
  if (path === "/settings") {
    const tab = new URLSearchParams(to.split("?")[1] ?? "").get("tab");
    if (tab === "compliance") return can("posts.compliance_signoff") || can("settings.manage");
    if (tab && ["facebook", "social", "privacy", "system"].includes(tab)) return can("settings.manage");
    if (tab) return can("settings.manage") || can("settings.brand");
  }
  const rule = NEEDS.find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`));
  return !rule || rule[1].some((p) => can(p));
}

/** Who to leave a task to when this person can't open its page. */
export function teamFor(to: string): string {
  const path = to.split(/[?#]/)[0];
  if (path.startsWith("/leads") || path.startsWith("/comments")) return "the inquiry team";
  if (path.startsWith("/bots") || path.startsWith("/studio")) return "the marketing team";
  return "the team";
}
