import { q, type Row } from "../lib/db.js";
import { toFacebookText } from "../lib/fbText.js";
import { getBrand } from "../lib/settings.js";
import { notOwnWorkSql } from "./fourEyes.js";
import { checkCompliance, complianceSig } from "./guardrails.js";
import { composeMessage } from "./publisher.js";

/**
 * The compliance check on the post as it would be published, and whether the pharmaceutical team signed off this exact
 * wording. Blocking problems stop approval and scheduling unless it's signed off.
 */
export async function complianceOf(post: Row) {
  const brand = await getBrand();
  const full = toFacebookText(composeMessage(post as { message: string; hashtags: string[] }));
  // Every platform's own caption is checked too: each one goes out as written.
  const own = Object.values((post.captions as Record<string, string> | null) ?? {}).filter((v) => v.trim());
  const issues = checkCompliance([post.title, full, ...own].join("\n"), brand);
  const blocking = issues.filter((i) => i.level === "block");
  const s = post.compliance_signoff as { sig?: string } | null;
  const signoff = s ? { ...s, valid: s.sig === complianceSig(post) } : null;
  return { issues, blocking: blocking.length, signoff, cleared: !blocking.length || !!signoff?.valid };
}

/**
 * The pharmaceutical team's queue: posts in review whose wording the compliance check blocks and that have no valid
 * sign-off, newest first. Not this person's own work (the two-person rule), unless nobody else could sign it off.
 * The check runs on the text itself, so it's worked out here rather than in SQL (posts in review are few).
 */
export async function signoffQueue(userId: number): Promise<number[]> {
  const rows = await q(
    `SELECT p.* FROM posts p WHERE p.status='in_review' AND ${notOwnWorkSql("$1::int", "posts.compliance_signoff")} ORDER BY p.updated_at DESC LIMIT 500`,
    [userId],
  );
  const out: number[] = [];
  for (const p of rows) if (!(await complianceOf(p)).cleared) out.push(p.id as number);
  return out;
}
