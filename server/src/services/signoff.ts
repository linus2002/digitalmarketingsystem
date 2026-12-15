import { one, q, type Row } from "../lib/db.js";
import { getBrand } from "../lib/settings.js";
import { notOwnWorkSql, rolesWith } from "./fourEyes.js";
import { checkCompliance, complianceSig, type ComplianceIssue, topicDisclaimersFor } from "./guardrails.js";
import { getCreds, PLATFORM_LABEL, type PlatformId } from "./platforms/index.js";
import { composeMessage } from "./publisher.js";
import { isListening } from "./transcribe.js";

/**
 * The words a post's video will show as burned-in subtitles ("" when subtitles are off or there's no video), and
 * whether they're still being written (subtitles on, but the AI hasn't finished listening yet).
 */
export async function subtitlesOf(post: Row): Promise<{ text: string; pending: boolean }> {
  // (Already joined in when many posts are checked at once: sub_on / sub_cues / sub_pending.)
  const m =
    "sub_on" in post
      ? { on: !!post.sub_on, cues: (post.sub_cues ?? null) as { text: string }[] | null, pending: !!post.sub_pending }
      : post.media_id
        ? await one<{ on: boolean; cues: { text: string }[] | null; pending: boolean }>(
            `SELECT subtitles_on AS on, COALESCE(subtitles, transcript_segments) AS cues,
                    (subtitles IS NULL AND transcribed_at IS NULL AND transcript_error IS NULL) AS pending
             FROM media WHERE id=$1 AND kind='video'`,
            [post.media_id],
          )
        : null;
  if (!m?.on) return { text: "", pending: false };
  const text = (m.cues ?? []).map((cue) => cue.text).join(" ").trim();
  // Pending only while the video really is being (or waiting to be) listened to. With listening off, failed or cut short
  // by a restart, nothing more will come: there are no subtitles to burn in, so nothing to wait for.
  return { text, pending: !text && m.pending && !!post.media_id && isListening(Number(post.media_id)) };
}

export const PENDING_TEXT = "The video's subtitles are still being written, so nobody has checked them yet. Wait a few minutes until they're ready, or turn subtitles off.";

/** The signature a sign-off covers: the wording, each platform's caption and the burned-in subtitles. */
export async function signatureOf(post: Row): Promise<string> {
  return complianceSig(post, (await subtitlesOf(post)).text);
}

/** Rules whose "is it there?" test a title only satisfies on platforms that publish the title. */
const DISCLAIMER_RULES = new Set(["topic_disclaimer", "disclaimer"]);
/**
 * Platforms that publish the title where people see it with the post (YouTube's video title). LinkedIn uses it only as
 * the title of a video or link card, so a disclaimer that's only in the title isn't counted there.
 */
const TITLE_SHOWN = new Set(["youtube"]);

/** What a sign-off covers of one blocking issue: its rule and the words that triggered it. */
export const issueKey = (i: Pick<ComplianceIssue, "rule" | "match">) => `${i.rule}|${(i.match ?? "").toLowerCase()}`;

/**
 * The compliance check on the post as it would be published, and whether the pharmaceutical team signed off this exact
 * wording (subtitles included). Blocking problems stop approval and scheduling unless they're signed off; so do
 * subtitles that are still being written (nobody has seen them yet). A sign-off covers only the problems it was given
 * for: a new one (a platform added, an Instagram Story, TikTok drafts, a new brand rule) needs its own.
 */
export async function complianceOf(post: Row, pre: { brand?: Awaited<ReturnType<typeof getBrand>>; platforms?: string[]; tiktokInbox?: boolean } = {}) {
  const brand = pre.brand ?? (await getBrand());
  // The plain words (checkCompliance also takes off **bold** markers and folds styled letters back), so bold text is
  // checked like any other.
  const full = composeMessage(post as { message: string; hashtags: string[] });
  const captions = (post.captions as Record<string, string> | null) ?? {};
  // Subtitles burned into the video are published words too.
  const subs = await subtitlesOf(post);
  // Each platform publishes only its own text (its own caption, or the main text), so each is checked on its own: a
  // disclaimer in one caption doesn't cover another.
  const platforms: string[] =
    pre.platforms ??
    (post.id ? (await q<{ platform: string }>("SELECT platform FROM post_targets WHERE post_id=$1 ORDER BY platform", [post.id])).map((r) => r.platform) : []);
  // published text (and whether its title is seen with it) -> the platforms that publish it
  const units = new Map<string, { text: string; titled: boolean; ps: string[] }>();
  const addUnit = (text: string, titled: boolean, p?: string) => {
    const k = `${titled ? 1 : 0}\u0000${text}`;
    const u = units.get(k) ?? { text, titled, ps: [] };
    if (p) u.ps.push(p);
    units.set(k, u);
  };
  const textFor = (p: string) => captions[p]?.trim() || full;
  if (platforms.length) for (const p of platforms) addUnit(textFor(p), TITLE_SHOWN.has(p), p);
  else {
    addUnit(full, false);
    for (const [p, c] of Object.entries(captions)) if (c.trim()) addUnit(c.trim(), false, p);
  }
  const label = (ps: string[]) => ps.map((p) => PLATFORM_LABEL[p as PlatformId] ?? p).join(", ");
  const found = new Map<string, { issue: ComplianceIssue; where: string[][] }>();
  for (const u of units.values()) {
    // The title is always checked for wording (it's published on some platforms), but a disclaimer that's only in the
    // title doesn't count where the title isn't shown.
    const withTitle = checkCompliance([post.title, u.text, subs.text].filter(Boolean).join("\n"), brand);
    let list = withTitle;
    if (!u.titled && post.title) {
      const body = checkCompliance([u.text, subs.text].filter(Boolean).join("\n"), brand).filter((i) => DISCLAIMER_RULES.has(i.rule));
      list = [...withTitle, ...body.filter((b) => !withTitle.some((w) => w.rule === b.rule && (w.match ?? "") === (b.match ?? "")))];
    }
    for (const i of list) {
      const k = `${i.rule}|${i.level}|${i.match ?? ""}|${i.text}`;
      const f = found.get(k) ?? { issue: i, where: [] };
      f.where.push(u.ps);
      found.set(k, f);
    }
  }
  const issues: (ComplianceIssue & { signedOff?: boolean })[] = [...found.values()].map(({ issue, where }) =>
    where.length === units.size || where.some((w) => !w.length) ? issue : { ...issue, text: `${label(where.flat())}: ${issue.text}` },
  );
  // Formats that publish no caption at all: a disclaimer the topic needs would never be seen (Instagram Story), or the
  // caption is typed in the TikTok app where nothing here checks it (TikTok drafts).
  const needs = topicDisclaimersFor([post.title, ...[...units.values()].map((u) => u.text), subs.text].filter(Boolean).join("\n"), brand);
  if (needs.length) {
    const what = needs.map((n) => `"${n.text}"`).join(" and ");
    if (platforms.includes("instagram") && post.ig_format === "story")
      issues.push({ rule: "story_caption", level: "block", match: needs[0].topic, text: `Instagram Stories go out without a caption, so the required ${what} won't be on it.`, fix: "Post it to the Instagram feed instead, or ask the pharmaceutical team to sign it off." });
    if (platforms.includes("tiktok") && (pre.tiktokInbox ?? (await getCreds("tiktok")).mode === "inbox"))
      issues.push({ rule: "tiktok_drafts", level: "block", match: needs[0].topic, text: `TikTok is set to "Send to TikTok drafts": the caption is typed in the TikTok app and isn't checked here, so the required ${what} could be left out.`, fix: "Ask the pharmaceutical team to sign it off, and make sure whoever finishes it in TikTok adds the disclaimer." });
  }
  issues.sort((a, b) => (a.level === b.level ? 0 : a.level === "block" ? -1 : 1));
  const s = post.compliance_signoff as { sig?: string; blocks?: string[]; issues?: string[] } | null;
  const signoff = s ? { ...s, valid: s.sig === complianceSig(post, subs.text) } : null;
  // A sign-off covers the problems it was given for (by rule and wording; older sign-offs by the problem's text).
  for (const i of issues)
    if (i.level === "block") i.signedOff = !!signoff?.valid && (s!.blocks ? s!.blocks.includes(issueKey(i)) : (s!.issues ?? []).includes(i.text));
  const blocking = issues.filter((i) => i.level === "block");
  const open = blocking.filter((i) => !i.signedOff);
  // Subtitles still being written: not a wording problem (nothing for the pharmaceutical team to sign off yet), but the
  // post waits until they're there and checked.
  return {
    issues,
    blocking: blocking.length,
    /** Blocking problems no valid sign-off covers: these stop approval, scheduling and publishing. */
    open: open.length,
    signoff,
    pending: subs.pending,
    pendingText: subs.pending ? PENDING_TEXT : null,
    cleared: !subs.pending && !open.length,
  };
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
    `SELECT p.*, COALESCE(m.subtitles_on, false) AS sub_on, COALESCE(m.subtitles, m.transcript_segments) AS sub_cues,
            COALESCE(m.subtitles IS NULL AND m.transcribed_at IS NULL AND m.transcript_error IS NULL, false) AS sub_pending,
            ARRAY(SELECT t.platform FROM post_targets t WHERE t.post_id = p.id ORDER BY t.platform) AS tgt
     FROM posts p LEFT JOIN media m ON m.id = p.media_id AND m.kind = 'video'
     -- In review, or held back at publish time (failed) because the wording now needs a sign-off.
     WHERE p.status IN ('in_review','failed') AND ${notOwnWorkSql("$1::int", "posts.compliance_signoff")}
       -- Nor a post this person approved (a held one keeps its approval), unless nobody else could sign it off.
       AND (p.status = 'in_review' OR p.approved_by IS DISTINCT FROM $1::int
            OR NOT EXISTS (SELECT 1 FROM users x WHERE x.is_active AND x.role IN (${rolesWith("posts.compliance_signoff").map((r) => `'${r}'`).join(",")})
                           AND x.id <> $1::int AND x.id IS DISTINCT FROM p.created_by AND x.id IS DISTINCT FROM p.last_edited_by))
     ORDER BY p.updated_at DESC LIMIT 500`,
    [userId],
  );
  // One query in all: the brand rules are read once, and each post's subtitles came with it.
  const brand = await getBrand();
  const tiktokInbox = (await getCreds("tiktok")).mode === "inbox";
  const out: number[] = [];
  for (const p of rows) {
    const c = await complianceOf(p, { brand, platforms: p.tgt ?? [], tiktokInbox });
    // Only wording that needs them (pending subtitles aren't theirs to clear), including new problems since a sign-off.
    if (c.open > 0) out.push(p.id as number);
  }
  return out;
}
