import { createHash } from "node:crypto";
import { one, q, type Row } from "../lib/db.js";
import { getBrand } from "../lib/settings.js";
import { notOwnWorkSql, rolesWith } from "./fourEyes.js";
import { checkCompliance, complianceSig, type ComplianceIssue, plainText, topicDisclaimersFor } from "./guardrails.js";
import { getCreds, PLATFORM_LABEL, type PlatformId } from "./platforms/index.js";
import { composeMessage, DEFAULT_TARGETS } from "./publisher.js";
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

/** One blocking issue by its rule and the words that triggered it (any case: "Cancer" and "cancer" are one issue). */
export const issueKey = (i: Pick<ComplianceIssue, "rule" | "match">) => `${i.rule}|${(i.match ?? "").toLowerCase()}`;

/** Rules about a disclaimer the post must carry: a sign-off covers them only for the disclaimer wording it saw. */
const NEEDS_DISCLAIMER = new Set(["topic_disclaimer", "disclaimer", "story_caption", "tiktok_drafts"]);
const SEP = "\u001f";
const fold = (t: string) => plainText(t).toLowerCase().replace(/\s+/g, " ").trim();
const shortHash = (t: string) => createHash("sha256").update(fold(t)).digest("hex").slice(0, 16);

/**
 * What a sign-off covers of one blocking issue: the issue (issueKey), the platforms it applies to (a sign-off doesn't
 * cover a platform added later) and, for disclaimer rules, the disclaimer wording required (a changed disclaimer in
 * the brand rules needs a new sign-off).
 */
function coverKey(i: ComplianceIssue, platforms: string[], need: string): string {
  const parts = [issueKey(i), `p=${[...new Set(platforms)].sort().join(",")}`];
  if (NEEDS_DISCLAIMER.has(i.rule)) parts.push(`d=${shortHash(need)}`);
  return parts.join(SEP);
}

/** "Facebook, Instagram: Uses …" -> the platforms named (null: none named, so it was every platform) and the text. */
function splitLabel(text: string): { ps: string[] | null; body: string } {
  const m = /^([^:"]+): (.*)$/s.exec(text);
  const labels = new Map(Object.entries(PLATFORM_LABEL).map(([id, l]) => [String(l).toLowerCase(), id]));
  const ps = m ? m[1].split(", ").map((l) => labels.get(l.trim().toLowerCase())) : null;
  if (!m || !ps || ps.some((p) => !p)) return { ps: null, body: fold(text) };
  return { ps: ps as string[], body: fold(m[2]) };
}

/** A sign-off from before platforms were recorded with each problem it covers. */
const isLegacy = (s: { blocks?: string[] }) => !s.blocks || s.blocks.some((e) => !e.split(SEP)[1]?.startsWith("p="));

/**
 * The platforms a post had when an old sign-off (one that didn't record them) was given, from the audit log: the last
 * platform list saved at or before the sign-off. With no platform change recorded at all, the post still has the
 * platforms it had then. null: can't tell (a change is recorded since, but not what it was before).
 */
async function platformsWhenSigned(postId: unknown, at: unknown, now: string[]): Promise<string[] | null> {
  if (!postId || typeof at !== "string") return null;
  const rows = await q<{ ps: unknown; after: boolean }>(
    `SELECT meta->'platforms' AS ps, created_at > $2::timestamptz AS after FROM audit_logs
     WHERE action IN ('post.created','post.updated') AND entity='post' AND entity_id=$1 AND meta ? 'platforms'
     ORDER BY created_at DESC`,
    [String(postId), at],
  );
  const before = rows.find((r) => !r.after);
  if (before) return Array.isArray(before.ps) ? before.ps.map(String) : null;
  return rows.length ? null : now;
}

/**
 * Whether a sign-off's record covers one blocking issue now. Sign-offs from before platforms and disclaimer wording were
 * recorded are read as tolerantly as is safe: by rule and wording in any case, or by the problem's text (any case);
 * disclaimer problems only by their text, which quotes the disclaimer and names the platforms it was for. For those,
 * `signedFor` is the platforms the post had when it was signed off (null: unknown), and a platform added since isn't
 * covered; when that can't be told, only a problem whose text named its platforms then counts.
 */
function covers(s: { blocks?: string[]; issues?: string[] }, i: ComplianceIssue, cover: string, signedFor: string[] | null = null): boolean {
  const [base, pPart, dPart] = cover.split(SEP);
  const nowFor = pPart.slice(2).split(",").filter(Boolean);
  const withinSigned = !!signedFor && nowFor.every((p) => signedFor.includes(p));
  const byText = () => {
    const now = splitLabel(i.text);
    return (s.issues ?? []).some((t) => {
      const was = splitLabel(t);
      if (was.body !== now.body) return false;
      // Signed off for the platforms the post had then (no names), or for at least the platforms it applies to now.
      return !was.ps ? withinSigned : !!now.ps && now.ps.every((p) => was.ps!.includes(p));
    });
  };
  if (!s.blocks) return byText();
  return s.blocks.some((e) => {
    const [eBase, ePart, eD] = e.split(SEP);
    if (eBase.toLowerCase() !== base) return false;
    // A sign-off made before platforms were recorded: other rules by rule and wording on the platforms the post had
    // then (or by their text, when that can't be told); disclaimer rules by their text.
    if (ePart === undefined) return NEEDS_DISCLAIMER.has(i.rule) || !signedFor ? byText() : withinSigned;
    const signedP = ePart.slice(2).split(",").filter(Boolean);
    // A platform added since needs a new sign-off.
    if (!nowFor.every((p) => signedP.includes(p))) return false;
    return dPart === undefined || dPart === eD;
  });
}

/**
 * The compliance check on the post as it would be published, and whether the pharmaceutical team signed off this exact
 * wording (subtitles included). Blocking problems stop approval and scheduling unless they're signed off; so do
 * subtitles that are still being written (nobody has seen them yet). A sign-off covers only the problems it was given
 * for: a new one (a platform added, an Instagram Story, TikTok drafts, a new brand rule) needs its own.
 */
export async function complianceOf(
  post: Row,
  pre: {
    brand?: Awaited<ReturnType<typeof getBrand>>;
    platforms?: string[];
    tiktokInbox?: boolean;
    /**
     * Only the platforms still to be sent (not the ones it's already published on): for deciding whether it may go out
     * (publishing, retry, scheduling). A problem only on a platform it's already on can't be fixed there and doesn't stop the rest.
     */
    unsentOnly?: boolean;
  } = {},
) {
  const brand = pre.brand ?? (await getBrand());
  // The plain words (checkCompliance also takes off **bold** markers and folds styled letters back), so bold text is
  // checked like any other.
  const full = composeMessage(post as { message: string; hashtags: string[] });
  const captions = (post.captions as Record<string, string> | null) ?? {};
  // Subtitles burned into the video are published words too.
  const subs = await subtitlesOf(post);
  // Each platform publishes only its own text (its own caption, or the main text), so each is checked on its own: a
  // disclaimer in one caption doesn't cover another.
  const targets: { platform: string; status: string }[] | null =
    pre.platforms || !post.id ? null : await q<{ platform: string; status: string }>("SELECT platform, status FROM post_targets WHERE post_id=$1 ORDER BY platform", [post.id]);
  let platforms: string[] = pre.platforms ?? (targets ?? []).filter((t) => !pre.unsentOnly || t.status !== "published").map((t) => t.platform);
  // Already published everywhere it goes: nothing left for the check to stop.
  if (pre.unsentOnly && targets?.length && !platforms.length)
    return { issues: [] as (ComplianceIssue & { signedOff?: boolean })[], blocking: 0, open: 0, covers: [] as string[], signoff: null, pending: false, pendingText: null as string | null, cleared: true };
  // A saved post with no platforms goes where ensureTargets sends it when published, so it's checked (and signed off) for that.
  if (!platforms.length && post.id) platforms = [...DEFAULT_TARGETS];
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
      // (Same problem: same rule, words and disclaimer asked for. One word can need two topic disclaimers.)
      list = [...withTitle, ...body.filter((b) => !withTitle.some((w) => issueKey(w) === issueKey(b) && w.add === b.add))];
    }
    for (const i of list) {
      const k = `${issueKey(i)}|${i.level}|${i.text.toLowerCase()}`;
      const f = found.get(k) ?? { issue: i, where: [] };
      f.where.push(u.ps);
      found.set(k, f);
    }
  }
  // The platforms each issue applies to and, for disclaimer rules, the disclaimer wording it asks for: what a sign-off covers.
  const scope = new Map<ComplianceIssue, { ps: string[]; need: string }>();
  const issues: (ComplianceIssue & { signedOff?: boolean })[] = [...found.values()].map(({ issue, where }) => {
    const all = where.length === units.size || where.some((w) => !w.length);
    const out = all ? issue : { ...issue, text: `${label(where.flat())}: ${issue.text}` };
    scope.set(out, { ps: where.flat(), need: issue.add ?? issue.text });
    return out;
  });
  // Formats that publish no caption at all: a disclaimer the topic needs would never be seen (Instagram Story), or the
  // caption is typed in the TikTok app where nothing here checks it (TikTok drafts).
  const needs = topicDisclaimersFor([post.title, ...[...units.values()].map((u) => u.text), subs.text].filter(Boolean).join("\n"), brand);
  if (needs.length) {
    const what = needs.map((n) => `"${n.text}"`).join(" and ");
    const need = needs.map((n) => n.text).join("\n");
    const add = (i: ComplianceIssue, p: string) => {
      issues.push(i);
      scope.set(i, { ps: [p], need });
    };
    if (platforms.includes("instagram") && post.ig_format === "story")
      add({ rule: "story_caption", level: "block", match: needs[0].topic, text: `Instagram Stories go out without a caption, so the required ${what} won't be on it.`, fix: "Post it to the Instagram feed instead, or ask the pharmaceutical team to sign it off." }, "instagram");
    if (platforms.includes("tiktok") && (pre.tiktokInbox ?? (await getCreds("tiktok")).mode === "inbox"))
      add({ rule: "tiktok_drafts", level: "block", match: needs[0].topic, text: `TikTok is set to "Send to TikTok drafts": the caption is typed in the TikTok app and isn't checked here, so the required ${what} could be left out.`, fix: "Ask the pharmaceutical team to sign it off, and make sure whoever finishes it in TikTok adds the disclaimer." }, "tiktok");
  }
  issues.sort((a, b) => (a.level === b.level ? 0 : a.level === "block" ? -1 : 1));
  const s = post.compliance_signoff as { sig?: string; blocks?: string[]; issues?: string[] } | null;
  const signoff = s ? { ...s, valid: s.sig === complianceSig(post, subs.text) } : null;
  const blocking = issues.filter((i) => i.level === "block");
  const keys = blocking.map((i) => coverKey(i, scope.get(i)?.ps ?? platforms, scope.get(i)?.need ?? i.text));
  // An old sign-off that didn't record platforms: the platforms the post had then (looked up only for those).
  const signedFor = signoff?.valid && blocking.length && isLegacy(s!) ? await platformsWhenSigned(post.id, (s as { at?: unknown }).at, platforms) : null;
  // A sign-off covers the problems it was given for, on the platforms and with the disclaimer wording it saw.
  blocking.forEach((i, n) => (i.signedOff = !!signoff?.valid && covers(s!, i, keys[n], signedFor)));
  const open = blocking.filter((i) => !i.signedOff);
  // Subtitles still being written: not a wording problem (nothing for the pharmaceutical team to sign off yet), but the
  // post waits until they're there and checked.
  return {
    issues,
    blocking: blocking.length,
    /** Blocking problems no valid sign-off covers: these stop approval, scheduling and publishing. */
    open: open.length,
    /** What a sign-off given now would cover (one entry per blocking problem): stored with the sign-off. */
    covers: keys,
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
