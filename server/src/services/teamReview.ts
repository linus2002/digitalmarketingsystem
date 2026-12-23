import { one, q, type Row } from "../lib/db.js";
import { errMsg, log } from "../lib/logger.js";
import { getBrand } from "../lib/settings.js";
import { aiStatus } from "./ai.js";
import { activity, addedContacts, brandGivesSite, brandSource, DEFAULT_SCHEDULE, fmtPh, isPhoneLike, mediaProblem, reviewContacts, withoutNews, type Issue } from "./bots.js";
import { evaluate, failing, getStandards, meetsStandards, revise, type RuleResult } from "./editor.js";
import { complianceOf } from "./signoff.js";
import { notify } from "./notifications.js";
import { composeMessage } from "./publisher.js";
import { toFacebookText } from "../lib/fbText.js";

// The bots also look after posts the team writes by hand. Once a post is sent for review (or approved, or scheduled),
// the Editor Bot scores it against the standards and, if it misses some, prepares a suggested revision for a person to
// accept; the Checker Bot looks for problems (wording, disclaimer, media, clashing times). Neither bot changes the post:
// a person approved what will be published. The Posting Bot (the publisher) then posts it at its scheduled time.

/** Statuses the bots watch. Drafts are still being written; published and cancelled posts are finished. */
export const WATCHED = ["in_review", "approved", "scheduled"];

/**
 * Fingerprint of everything the bots check. A post whose fingerprint differs from the saved one is checked again: its
 * wording, media, platforms, Instagram format, per-platform captions, carousel, the video's subtitles, the sign-off,
 * its status and time, and the brand's compliance rules.
 */
export const SIG = `md5(concat_ws('|', p.title, p.message, p.hashtags::text, coalesce(p.image_url,''), coalesce(p.video_url,''),
  coalesce(p.media_id::text,''), coalesce(p.link_url,''), coalesce(p.scheduled_at::text,''), coalesce(p.compliance_signoff::text,''),
  coalesce(p.captions::text,''), coalesce(p.ig_format,''), coalesce(p.extra_media_ids::text,''), p.status,
  coalesce((SELECT string_agg(t.platform, ',' ORDER BY t.platform) FROM post_targets t WHERE t.post_id = p.id), ''),
  coalesce((SELECT concat_ws('/', m.subtitles_on::text, coalesce(m.subtitles, m.transcript_segments)::text, m.transcribed_at::text, m.transcript_error)
            FROM media m WHERE m.id = p.media_id), ''),
  coalesce((SELECT md5(st.value::text) FROM settings st WHERE st.key = 'brand'), '')))`;

export interface LiveWork {
  bot: "editor" | "checker";
  postId: number;
  title: string;
  task: string;
  since: string;
}
let live: LiveWork | null = null;
/** What the Editor or Checker Bot is doing on a team post right now (null when idle). */
export const teamLive = () => live;

const setLive = (bot: LiveWork["bot"], post: Row, task: string) => {
  live = { bot, postId: post.id, title: String(post.title), task, since: new Date().toISOString() };
};

/**
 * Links, emails and phone numbers in what's published (title, text with hashtags, each platform's own caption, the
 * attached link) that the post's notes and the brand settings don't give. A bot post's notes are its batch item's
 * (news-feed text taken out); a team post has none, so only the brand settings count. Look-alikes of the brand's own
 * address are problems; the rest are warnings for a person to open and check. These keep being checked after hand-off,
 * so a link added while editing the post is caught too.
 */
async function contactIssues(post: Row, full: string, brand: Awaited<ReturnType<typeof getBrand>>): Promise<Issue[]> {
  const item = await one<{ brief: string | null; transcript: string | null }>(
    `SELECT i.brief, (SELECT m.transcript FROM media m WHERE m.id = i.media_id AND m.kind = 'video') AS transcript
     FROM bot_items i WHERE i.post_id=$1 ORDER BY i.id LIMIT 1`,
    [post.id],
  );
  const source = `${item ? withoutNews(`${item.brief ?? ""}\n${item.transcript ?? ""}`) : ""}\n${brandSource(brand)}`;
  const captions = post.captions && typeof post.captions === "object" ? Object.values(post.captions as Record<string, unknown>).filter((v) => typeof v === "string") : [];
  const text = [post.title ?? "", full, ...captions, post.link_url ?? ""].join("\n");
  const { unsourced, checkPage, lookalike } = reviewContacts(text, source, brand.name);
  const quote = (l: string[]) => l.map((c) => `"${c}"`).join(", ");
  const where = item ? "the notes or brand settings" : "the brand settings";
  const out: Issue[] = [];
  const links = unsourced.filter((c) => !isPhoneLike(c) && !lookalike.includes(c));
  const phones = unsourced.filter(isPhoneLike);
  // A problem when the brand settings give the real address; without one, the brand's real site can't be told apart.
  if (lookalike.length)
    out.push({
      level: brandGivesSite(brand) ? "bad" : "warn",
      text: `Has ${quote(lookalike)}, which looks like ${brand.name}'s address but isn't one ${where} give. Make sure it really is the brand's, or add the real address to the brand settings.`,
    });
  if (links.length) out.push({ level: "warn", text: `Has ${quote(links)}, which isn't in ${where}. Open it to make sure it's right before approving.` });
  if (checkPage.length) out.push({ level: "warn", text: `Has ${quote(checkPage)}. The site is right, but open it to make sure this exact page or address exists.` });
  if (phones.length) out.push({ level: "warn", text: `Has ${quote(phones)}, which looks like a phone number and isn't in ${where}. Check it's right.` });
  return out;
}

async function checkerIssues(post: Row): Promise<Issue[]> {
  const brand = await getBrand();
  const full = composeMessage(post as { message: string; hashtags: string[] });
  const issues: Issue[] = [];
  if (full.length > 4800) issues.push({ level: "warn", text: "The text (with its hashtags) is very long for a Facebook post. Shorter posts get read." });
  // Blocking compliance problems stop approval, unless the pharmaceutical team signed this exact wording off.
  // The same check as approval: the text, each platform's own caption and the video's subtitles.
  const comp = await complianceOf(post, { brand });
  if (comp.pending) issues.push({ level: "warn", text: comp.pendingText! });
  // A sign-off covers only the problems it was given for: a new one still blocks.
  for (const c of comp.issues)
    issues.push(
      c.level === "block" && !c.signedOff
        ? { level: "bad", text: `${c.text} This blocks approval until it's fixed or the pharmaceutical team signs it off.` }
        : { level: "warn", text: c.level === "block" ? `${c.text} (Signed off by the pharmaceutical team.)` : c.text },
    );
  // **bold** is turned into bold letters when publishing; a ** left over after that has no partner and shows as typed.
  if (toFacebookText(full).includes("**")) issues.push({ level: "warn", text: 'A "**" mark has no partner, so it will show as typed. Bold text needs ** on both sides, like **this**.' });
  issues.push(...(await contactIssues(post, full, brand)));
  // An uploaded file is sent to Facebook directly, so there's no link to check.
  if (!post.media_id) {
    const media = post.video_url ? mediaProblem(post.video_url, "video") : post.image_url ? mediaProblem(post.image_url, "image") : null;
    if (media) issues.push(media);
  }
  if (post.status === "scheduled" && post.scheduled_at) {
    const at = new Date(post.scheduled_at).getTime();
    const gap = DEFAULT_SCHEDULE.minGapMinutes * 60_000;
    const near = await q<{ title: string; scheduled_at: Date }>(
      `SELECT title, scheduled_at FROM posts WHERE id<>$1 AND status IN ('scheduled','publishing') AND scheduled_at BETWEEN $2 AND $3 ORDER BY abs(extract(epoch FROM scheduled_at - $4::timestamptz)) LIMIT 1`,
      [post.id, new Date(at - gap), new Date(at + gap), new Date(at)],
    );
    if (near[0]) {
      const mins = Math.round(Math.abs(new Date(near[0].scheduled_at).getTime() - at) / 60_000);
      issues.push(
        mins < 1
          ? { level: "bad", text: `Goes out at the same time as "${near[0].title}". Move one of them.` }
          : { level: "warn", text: `Only ${mins} minutes from "${near[0].title}". Posts spaced apart reach more people.` },
      );
    }
  }
  return issues;
}

async function reviewOne(post: Row) {
  const title = String(post.title);
  // ---- Editor Bot: score against the standards; suggest a revision if it misses some.
  setLive("editor", post, "Checking it against your standards");
  const [standards, brand] = await Promise.all([getStandards(), getBrand()]);
  const results: RuleResult[] = evaluate(String(post.message ?? ""), standards, brand);
  const misses = failing(results);
  let suggested = false;
  if (!meetsStandards(results)) {
    // A suggestion made from older wording doesn't count: the post's text has moved on since.
    const pending = await one("SELECT id FROM content_revisions WHERE post_id=$1 AND status='pending' AND regexp_replace(before_text, '^\\s+|\\s+$', '', 'g') = regexp_replace($2, '^\\s+|\\s+$', '', 'g') LIMIT 1", [post.id, post.message]);
    if (!pending && (await aiStatus()).ready) {
      setLive("editor", post, "Writing a suggested revision");
      try {
        const r = await revise(String(post.message), { tries: 2, newContacts: (t) => addedContacts(t, String(post.message), brand) });
        await q(
          "INSERT INTO content_revisions (post_id, before_text, after_text, results_before, results_after, status, created_by) VALUES ($1,$2,$3,$4,$5,'pending',NULL)",
          [post.id, post.message, r.text, JSON.stringify(r.before), JSON.stringify(r.after)],
        );
        suggested = true;
      } catch (err) {
        log.warn("Editor Bot couldn't suggest a revision for a team post", { postId: post.id, error: errMsg(err) });
      }
    }
  }

  // ---- Checker Bot
  setLive("checker", post, "Checking for problems");
  const issues = await checkerIssues(post);

  // Saved only if the post hasn't changed meanwhile; otherwise the next round checks the new version.
  const saved = await one(
    `UPDATE posts AS p SET bot_issues=$3, bot_standards=$4, bot_checked_at=now(), bot_check_sig=$2
     WHERE p.id=$1 AND ${SIG} = $2 RETURNING id`,
    [post.id, post.sig, JSON.stringify(issues), JSON.stringify(results)],
  );
  if (!saved) return;

  const bad = issues.filter((i) => i.level === "bad").length;
  const warn = issues.length - bad;
  const missed = (rs: RuleResult[]) => failing(rs).map((m) => m.key).join(",");
  if (misses.length && (suggested || missed((post.bot_standards ?? []) as RuleResult[]) !== missed(results))) {
    await activity(
      "editor",
      `"${title}" misses ${misses.length} of your standards (${misses.map((m) => m.label.toLowerCase()).join(", ")}).${suggested ? " I suggested a revision: open the post to review it." : ""}`,
      { level: "warn" },
    );
  }
  // Only what's worth reading goes in the bots' feed (a clean check isn't news, and would push real work out of it),
  // and only when it differs from what the last check found.
  const said = (xs: Issue[]) => xs.map((i) => `${i.level}:${i.text}`).join("\n");
  if ((bad || warn) && said((post.bot_issues ?? []) as Issue[]) !== said(issues))
    await activity(
      "checker",
      `Checked "${title}": ${[bad ? `${bad} problem${bad === 1 ? "" : "s"}` : "", warn ? `${warn} warning${warn === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ")}.`,
      { level: bad ? "bad" : "warn" },
    );
  // A problem on a post that will go out by itself: tell the people responsible for it (once, not again on every status
  // change while the problems stay the same).
  const news = post.status === "scheduled" || said((post.bot_issues ?? []) as Issue[]) !== said(issues);
  if (news && (bad || (post.status === "scheduled" && (warn || misses.length)))) {
    await notify([post.created_by, post.approved_by], {
      kind: "bot",
      bot: "checker",
      level: bad ? "bad" : "warn",
      title: "Checker Bot",
      body:
        `"${title}"${post.status === "scheduled" && post.scheduled_at ? ` (posts ${fmtPh(new Date(post.scheduled_at))})` : ""}: ` +
        [...issues.map((i) => i.text), ...(misses.length ? [`Misses ${misses.length} of your standards.`] : [])].slice(0, 3).join(" "),
      link: `/posts/${post.id}`,
    });
  }
}

let running = false;

/** Checks team posts that are new or changed since they were last checked. Runs from the background jobs. */
export async function reviewTeamPosts() {
  if (running) return;
  running = true;
  try {
    const posts = await q(
      `SELECT p.*, ${SIG} AS sig FROM posts p
       WHERE p.status = ANY($1::text[]) AND p.bot_check_sig IS DISTINCT FROM ${SIG}
       ORDER BY coalesce(p.next_attempt_at, p.scheduled_at, p.updated_at) LIMIT 5`,
      [WATCHED],
    );
    for (const post of posts) {
      try {
        await reviewOne(post);
      } catch (err) {
        log.warn("Bots couldn't check a team post", { postId: post.id, error: errMsg(err) });
      }
    }
  } finally {
    live = null;
    running = false;
  }
}

/** The bots' view of one post, for the post page. */
export async function postBotStatus(id: number) {
  const row = await one(
    `SELECT p.id, p.status, p.title, p.scheduled_at, p.next_attempt_at, p.published_at, p.last_error, p.attempts, p.max_attempts,
            p.bot_checked_at, p.bot_issues, p.bot_standards, (p.bot_check_sig IS NOT DISTINCT FROM ${SIG}) AS fresh,
            (SELECT r.id FROM content_revisions r WHERE r.post_id=p.id AND r.status='pending' AND regexp_replace(r.before_text, '^\\s+|\\s+$', '', 'g') = regexp_replace(p.message, '^\\s+|\\s+$', '', 'g') ORDER BY r.id DESC LIMIT 1) AS pending_revision_id
     FROM posts p WHERE p.id=$1`,
    [id],
  );
  if (!row) return null;
  const l = teamLive();
  return { ...row, watched: WATCHED.includes(row.status), live: l && l.postId === id ? l : null };
}

/** Everything the bots are doing on team posts, for the AI bots page. */
export async function teamOverview() {
  const [posts, queue] = await Promise.all([
    q(
      `SELECT p.id, p.title, p.status, p.scheduled_at, p.next_attempt_at, p.source_topic, p.bot_checked_at, p.bot_issues, p.bot_standards,
              (p.bot_check_sig IS NOT DISTINCT FROM ${SIG}) AS fresh, u.name AS created_by_name,
              (SELECT r.id FROM content_revisions r WHERE r.post_id=p.id AND r.status='pending' AND regexp_replace(r.before_text, '^\\s+|\\s+$', '', 'g') = regexp_replace(p.message, '^\\s+|\\s+$', '', 'g') ORDER BY r.id DESC LIMIT 1) AS pending_revision_id
       FROM posts p LEFT JOIN users u ON u.id=p.created_by
       WHERE p.status IN ('in_review','approved','scheduled','publishing','failed')
       ORDER BY (p.status='publishing') DESC, coalesce(p.next_attempt_at, p.scheduled_at, p.updated_at) LIMIT 30`,
    ),
    one<{ n: number }>(`SELECT count(*)::int AS n FROM posts p WHERE p.status = ANY($1::text[]) AND p.bot_check_sig IS DISTINCT FROM ${SIG}`, [WATCHED]),
  ]);
  return { live: teamLive(), queue: queue?.n ?? 0, posts };
}
