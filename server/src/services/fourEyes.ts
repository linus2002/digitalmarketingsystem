import { ROLES, can, type Permission } from "../auth/permissions.js";
import { one } from "../lib/db.js";
import { usersWithPerm } from "./notifications.js";

// The two-person rule ("four eyes"): whoever wrote or last edited a post doesn't approve it or sign off its wording,
// whatever their role, administrators included. The one exception is a team with nobody else who could do it (a
// one-person team), so a post is never stuck for want of a second person.

/** Roles that have a permission, for SQL (badges and filters). */
export const rolesWith = (perm: Permission) => ROLES.filter((r) => can(r, perm));

/** The people involved in the post's wording: its author and its last editor. */
const authorsOf = (post: { created_by?: number | null; last_edited_by?: number | null }) =>
  [post.created_by, post.last_edited_by].filter((u): u is number => typeof u === "number");

/**
 * Whether this person may approve (perm "posts.approve") or sign off (perm "posts.compliance_signoff") this post.
 * Their own work only when no one else active could.
 */
export async function mayDecide(
  post: { created_by?: number | null; last_edited_by?: number | null },
  userId: number,
  perm: "posts.approve" | "posts.compliance_signoff",
): Promise<{ ok: boolean; reason: string | null; onlyOne: boolean }> {
  const authors = authorsOf(post);
  if (!authors.includes(userId)) return { ok: true, reason: null, onlyOne: false };
  const others = await usersWithPerm(perm, authors, { strict: true });
  if (!others.length) return { ok: true, reason: null, onlyOne: true };
  const what = perm === "posts.approve" ? "approve this post" : "sign off this wording";
  return {
    ok: false,
    onlyOne: false,
    reason:
      post.created_by === userId
        ? `You wrote this post, so someone else needs to ${what}.`
        : `You made the latest changes to this post, so someone else needs to ${what}.`,
  };
}

/**
 * SQL condition: the post isn't this person's own work, or nobody else active could decide on it. $user is the
 * placeholder for their id.
 */
export function notOwnWorkSql(user: string, perm: Permission, alias = "p") {
  const roles = rolesWith(perm).map((r) => `'${r}'`).join(",");
  return `((${alias}.created_by IS DISTINCT FROM ${user} AND ${alias}.last_edited_by IS DISTINCT FROM ${user})
    OR NOT EXISTS (SELECT 1 FROM users x WHERE x.is_active AND x.role IN (${roles})
                   AND x.id IS DISTINCT FROM ${alias}.created_by AND x.id IS DISTINCT FROM ${alias}.last_edited_by))`;
}

/** Whether an active member of the pharmaceutical team (other than these people) exists. */
async function pharmaTeamExists(except: number[]): Promise<boolean> {
  const r = await one<{ n: number }>("SELECT count(*)::int AS n FROM users WHERE is_active AND role='pharma_team' AND NOT (id = ANY($1::int[]))", [except]);
  return (r?.n ?? 0) > 0;
}

/**
 * Signing off wording the compliance check blocks: the two-person rule, and it's the pharmaceutical team's call. Others
 * with the permission (administrators) sign off only when there's nobody on the pharmaceutical team to do it.
 */
export async function maySignOff(
  post: { created_by?: number | null; last_edited_by?: number | null; approved_by?: number | null; status?: string },
  user: { id: number; role: string },
) {
  const d = await mayDecide(post, user.id, "posts.compliance_signoff");
  if (!d.ok) return d;
  if (user.role !== "pharma_team" && (await pharmaTeamExists(authorsOf(post))))
    return { ok: false, onlyOne: false, reason: "The pharmaceutical team signs off this wording. They've been asked to look at it." };
  // The mirror of mayApprove: whoever approved the post (and the approval still stands) doesn't also sign off its
  // wording, unless nobody else could.
  if (post.approved_by === user.id && ["approved", "scheduled", "failed"].includes(post.status ?? "")) {
    const others = await usersWithPerm("posts.compliance_signoff", [...authorsOf(post), user.id], { strict: true });
    if (others.length) return { ok: false, onlyOne: false, reason: "You approved this post, so someone else needs to sign off its wording." };
  }
  return d;
}

/**
 * Approving: the two-person rule, and whoever signed off the wording doesn't also approve the post (or one person
 * would clear the compliance block and approve alone), unless nobody else could approve.
 */
export async function mayApprove(
  post: { created_by?: number | null; last_edited_by?: number | null; compliance_signoff?: unknown },
  userId: number,
) {
  const d = await mayDecide(post, userId, "posts.approve");
  if (!d.ok) return d;
  const signer = (post.compliance_signoff as { by?: number } | null)?.by;
  if (signer === userId) {
    const others = await usersWithPerm("posts.approve", [...authorsOf(post), userId], { strict: true });
    if (others.length) return { ok: false, onlyOne: false, reason: "You signed off this wording, so someone else needs to approve the post." };
  }
  return d;
}
