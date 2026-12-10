import { one, q, type Row } from "../lib/db.js";
import { toFacebookText } from "../lib/fbText.js";
import { getBrand } from "../lib/settings.js";
import { notOwnWorkSql } from "./fourEyes.js";
import { checkCompliance, complianceSig } from "./guardrails.js";
import { composeMessage } from "./publisher.js";

/**
 * The compliance check on the post as it would be published, and whether the pharmaceutical team signed off this exact
 * wording. Blocking problems stop approval and scheduling unless it's signed off.
 */
export async function complianceOf(post: Row, pre: { brand?: Awaited<ReturnType<typeof getBrand>> } = {}) {
  const brand = pre.brand ?? (await getBrand());
  const full = toFacebookText(composeMessage(post as { message: string; hashtags: string[] }));
  // Every platform's own caption is checked too: each one goes out as written.
  const own = Object.values((post.captions as Record<string, string> | null) ?? {}).filter((v) => v.trim());
  // Subtitles burned into the video are published words too.
  // (Already joined in when many posts are checked at once: sub_on / sub_cues.)
  const subs =
    "sub_on" in post
      ? { on: !!post.sub_on, cues: (post.sub_cues ?? null) as { text: string }[] | null }
      : post.media_id
    ? await one<{ on: boolean; cues: { text: string }[] | null }>("SELECT subtitles_on AS on, COALESCE(subtitles, transcript_segments) AS cues FROM media WHERE id=$1 AND kind='video'", [post.media_id])
    : null;
  const subText = subs?.on ? (subs.cues ?? []).map((cue) => cue.text).join(" ") : "";
  const issues = checkCompliance([post.title, full, ...own, subText].filter(Boolean).join("\n"), brand);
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
  // Someone outside the pharmaceutical team (an administrator) only has a queue when there's nobody on that team.
  const me = await one<{ role: string }>("SELECT role FROM users WHERE id=$1", [userId]);
  if (me && me.role !== "pharma_team" && (await one("SELECT 1 FROM users WHERE is_active AND role='pharma_team' AND id <> $1 LIMIT 1", [userId]))) return [];
  const rows = await q(
    `SELECT p.*, COALESCE(m.subtitles_on, false) AS sub_on, COALESCE(m.subtitles, m.transcript_segments) AS sub_cues
     FROM posts p LEFT JOIN media m ON m.id = p.media_id AND m.kind = 'video'
     WHERE p.status='in_review' AND ${notOwnWorkSql("$1::int", "posts.compliance_signoff")} ORDER BY p.updated_at DESC LIMIT 500`,
    [userId],
  );
  // One query in all: the brand rules are read once, and each post's subtitles came with it.
  const brand = await getBrand();
  const out: number[] = [];
  for (const p of rows) if (!(await complianceOf(p, { brand })).cleared) out.push(p.id as number);
  return out;
}
