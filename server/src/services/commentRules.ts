import { one, q } from "../lib/db.js";
import { HttpError } from "../lib/http.js";
import { errMsg, log } from "../lib/logger.js";
import { getBrand } from "../lib/settings.js";
import { checkCompliance } from "./guardrails.js";
import { systemText } from "./leads.js";

// Automatic answers to comments. Each rule lists words; the first enabled rule whose words appear in a new comment
// answers it: in public (the rule's text), privately (the approved private reply, which starts the inquiry assistant
// in the person's inbox, so the comment becomes a lead), or both.
//
// Safety: a comment the guardrails flag (prescriptions, medical, regulatory topics) is never answered automatically;
// it stays open for the pharmaceutical team. Only comments newer than the rule are answered (turning a rule on never
// answers last month's comments), and each comment gets at most one automatic answer.

export interface CommentRule {
  id: number;
  name: string;
  keywords: string[];
  platforms: string[];
  public_reply: string | null;
  private_reply: boolean;
  enabled: boolean;
  uses: number;
  last_used_at: string | null;
  created_at: string;
  /** Set when an automatic answer was skipped because the wording fails today's compliance check. */
  compliance_issue: string | null;
}

export const RULE_PLATFORMS = ["facebook", "instagram", "youtube"] as const;

const norm = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether one of the words (or phrases) appears in the comment as a whole word. */
export function matchesRule(text: string, keywords: string[]): string | null {
  const t = norm(text);
  for (const k of keywords) {
    const w = norm(k.trim());
    if (!w) continue;
    if (new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(w)}($|[^\\p{L}\\p{N}])`, "u").test(t)) return k.trim();
  }
  return null;
}

export const listRules = () => q<CommentRule>("SELECT * FROM comment_rules ORDER BY id");

export interface RuleInput {
  name: string;
  keywords: string[];
  platforms: string[];
  public_reply: string | null;
  private_reply: boolean;
  enabled: boolean;
}

/** A private message goes out only on Facebook and Instagram (YouTube can't send one). */
const sendsPrivate = (r: { private_reply: boolean; platforms: string[] }) => r.private_reply && r.platforms.some((p) => p !== "youtube");

/**
 * What today's compliance check says about a rule's wording: both what it posts in public and, if it sends one, the
 * approved private message. Null when both pass.
 */
async function wordingIssue(r: { public_reply: string | null; private_reply: boolean; platforms: string[] }, privateText?: string): Promise<string | null> {
  const brand = await getBrand();
  const issues: string[] = [];
  if (r.public_reply?.trim()) {
    const text = r.public_reply.replace(/\{name\}/gi, "").replace(/\s+([,.!?])/g, "$1").trim();
    const blocked = checkCompliance(text, brand, { brandDisclaimer: false }).filter((i) => i.level === "block");
    if (blocked.length) issues.push(`the public reply: ${blocked[0].text}`);
  }
  if (sendsPrivate(r)) {
    const text = privateText ?? (await systemText("comment.private_reply", null)).text;
    const blocked = checkCompliance(text, brand, { brandDisclaimer: false }).filter((i) => i.level === "block");
    if (blocked.length) issues.push(`the private message: ${blocked[0].text}`);
  }
  return issues.length ? `The compliance check blocks ${issues.join("; ")}`.slice(0, 600) : null;
}

/**
 * Public answers go out with nobody checking them, so they must pass the same compliance check as posts. A rule
 * being switched off sends nothing, so it is never held back by the check (wording blocked by a newer brand rule
 * must still be possible to turn off); it is checked again when it's switched on. The private message isn't edited
 * here (it's a reply template), so a problem with it is noted on the rule rather than refusing the save.
 */
async function checkWording(r: RuleInput) {
  const keywords = r.keywords.map((k) => k.trim()).filter(Boolean);
  if (!keywords.length) throw new HttpError(400, "Add at least one word to look for.");
  if (!r.public_reply?.trim() && !r.private_reply) throw new HttpError(400, "Choose how to answer: a public reply, a private message, or both.");
  if (r.enabled && r.public_reply?.trim()) {
    const blocking = checkCompliance(r.public_reply, await getBrand(), { brandDisclaimer: false }).filter((i) => i.level === "block");
    if (blocking.length) throw new HttpError(422, `The public reply can't be used as it is: ${blocking.map((i) => i.text).join(" ")}`);
  }
  const clean = { ...r, keywords, public_reply: r.public_reply?.trim() || null };
  return { ...clean, issue: await wordingIssue(clean) };
}

export async function createRule(input: RuleInput, userId: number) {
  const r = await checkWording(input);
  return one<CommentRule>(
    `INSERT INTO comment_rules (name, keywords, platforms, public_reply, private_reply, enabled, created_by, compliance_issue)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [r.name, r.keywords, r.platforms, r.public_reply, r.private_reply, r.enabled, userId, r.issue],
  );
}

export async function updateRule(id: number, input: RuleInput) {
  const r = await checkWording(input);
  const row = await one<CommentRule>(
    `UPDATE comment_rules SET name=$2, keywords=$3, platforms=$4, public_reply=$5, private_reply=$6, enabled=$7, updated_at=now(),
       compliance_issue=$8
     WHERE id=$1 RETURNING *`,
    [id, r.name, r.keywords, r.platforms, r.public_reply, r.private_reply, r.enabled, r.issue],
  );
  if (!row) throw new HttpError(404, "That rule no longer exists.");
  return row;
}

/**
 * The rules as the settings screen shows them: each switched-on (or already flagged) rule is checked against
 * today's compliance rules and reply template, so a warning appears when brand rules change and clears once the
 * wording passes again, without waiting for a comment to come in.
 */
export async function listRulesChecked(): Promise<CommentRule[]> {
  const rules = await listRules();
  let privateText: string | undefined;
  for (const rule of rules) {
    if (!rule.enabled && !rule.compliance_issue) continue;
    if (sendsPrivate(rule)) privateText ??= (await systemText("comment.private_reply", null)).text;
    const issue = await wordingIssue(rule, privateText);
    if (issue === rule.compliance_issue) continue;
    await q("UPDATE comment_rules SET compliance_issue=$2 WHERE id=$1", [rule.id, issue]);
    rule.compliance_issue = issue;
  }
  return rules;
}

export const deleteRule = (id: number) => q("DELETE FROM comment_rules WHERE id=$1", [id]);

/** The first name, for "{name}" in a public reply. */
const firstName = (name: string | null | undefined) => (name ?? "").trim().split(/\s+/)[0]?.replace(/^@/, "") ?? "";

export interface Answerers {
  publicReply(commentId: number, text: string, userId: number | null): Promise<unknown>;
  privateReply(commentId: number, userId: number | null): Promise<unknown>;
}

export interface CommentForRules {
  platform: string;
  text: string;
  authorName?: string | null;
  /** The guardrails flagged it (prescriptions, medical, regulatory topics). */
  needsReview: boolean;
  at: Date;
}

export type AutoDecision =
  | { answer: false; reason: string; skipped: { rule: CommentRule; issue: string }[] }
  | { answer: true; rule: CommentRule; word: string; publicText: string | null; sendPrivate: boolean; skipped: { rule: CommentRule; issue: string }[] };

/**
 * What the automatic answer would do with a comment: the one decision used both for real comments and for
 * "Try a comment", so the test shows exactly what would happen. Each rule's wording is checked against today's
 * compliance rules (they may have changed since the rule was saved); a rule that fails is skipped.
 */
export async function decideAutoAnswer(comment: CommentForRules, opts: { ignoreAge?: boolean } = {}): Promise<AutoDecision> {
  const skipped: { rule: CommentRule; issue: string }[] = [];
  if (comment.needsReview)
    return { answer: false, reason: "It mentions prescriptions, medical, regulatory or availability topics, so it stays in the inbox for the pharmaceutical team.", skipped };
  if (!opts.ignoreAge && Date.now() - comment.at.getTime() > 86_400_000) return { answer: false, reason: "It's more than a day old: only fresh comments are answered.", skipped };
  // A comment naming one of the brand's restricted medicines is also for the team.
  const brand = await getBrand();
  const restricted = brand.restrictedMedicines ?? [];
  const named = restricted.length ? matchesRule(comment.text, restricted) : null;
  if (named) return { answer: false, reason: `It names "${named}", one of the brand's restricted medicines, so it stays in the inbox for the team.`, skipped };
  const rules = (await listRules()).filter((r) => r.enabled && r.platforms.includes(comment.platform) && new Date(r.created_at) <= comment.at);
  let privateText: string | null | undefined;
  for (const rule of rules) {
    const word = matchesRule(comment.text, rule.keywords);
    if (!word) continue;
    const issues: string[] = [];
    let publicText: string | null = null;
    if (rule.public_reply) {
      // Checked as it will go out (with the commenter's name in).
      publicText = rule.public_reply.replace(/\{name\}/gi, firstName(comment.authorName)).replace(/\s+([,.!?])/g, "$1").trim();
      const blocked = checkCompliance(publicText, brand, { brandDisclaimer: false }).filter((i) => i.level === "block");
      if (blocked.length) issues.push(`the public reply: ${blocked[0].text}`);
    }
    // Private messages only exist on Facebook and Instagram.
    const sendPrivate = rule.private_reply && comment.platform !== "youtube";
    if (sendPrivate) {
      privateText ??= (await systemText("comment.private_reply", null)).text;
      const blocked = checkCompliance(privateText, brand, { brandDisclaimer: false }).filter((i) => i.level === "block");
      if (blocked.length) issues.push(`the private message: ${blocked[0].text}`);
    }
    if (issues.length) {
      skipped.push({ rule, issue: `The compliance check blocks ${issues.join("; ")}` });
      continue;
    }
    if (!publicText && !sendPrivate) continue; // a private-only rule on YouTube: nothing it can send
    return { answer: true, rule, word, publicText, sendPrivate, skipped };
  }
  const reason = skipped.length
    ? `${skipped.map((x) => `"${x.rule.name}"`).join(", ")} matched, but ${skipped.length === 1 ? "its wording fails" : "their wording fails"} the compliance check now, so nothing would be sent.`
    : "No switched-on rule for this platform has a word that appears in it.";
  return { answer: false, reason, skipped };
}

/** Marks rules whose wording failed the check when a comment came in, so the team sees why they stopped answering. */
async function flagRules(skipped: { rule: CommentRule; issue: string }[]) {
  for (const { rule, issue } of skipped) {
    if (rule.compliance_issue === issue) continue;
    await q("UPDATE comment_rules SET compliance_issue=$2 WHERE id=$1", [rule.id, issue.slice(0, 600)]);
    log.warn("Comment auto-reply skipped: wording fails the compliance check", { rule: rule.id });
  }
}

/**
 * Answers a newly arrived comment when a rule matches. Never throws: a failure is noted on the comment, which then
 * simply stays open for the team.
 */
export async function autoAnswer(comment: { id: number } & CommentForRules, answer: Answerers): Promise<void> {
  try {
    const d = await decideAutoAnswer(comment);
    await flagRules(d.skipped);
    if (!d.answer) {
      if (d.skipped.length)
        await q("UPDATE social_comments SET auto_note=$2 WHERE id=$1 AND auto_rule_id IS NULL", [comment.id, `Not answered automatically: ${d.reason}`.slice(0, 600)]);
      return;
    }
    const { rule, word } = d;
    // Claim the comment first, so two arrivals of the same comment (webhook and regular check) answer once.
    const claimed = await one("UPDATE social_comments SET auto_rule_id=$2 WHERE id=$1 AND auto_rule_id IS NULL AND status='open' RETURNING id", [comment.id, rule.id]);
    if (!claimed) return;
    const done: string[] = [];
    const failed: string[] = [];
    if (d.publicText) {
      await answer.publicReply(comment.id, d.publicText, null).then(
        () => done.push("answered in public"),
        (e) => failed.push(`public reply: ${errMsg(e)}`),
      );
    }
    if (d.sendPrivate) {
      await answer.privateReply(comment.id, null).then(
        () => done.push("sent the private message"),
        (e) => failed.push(`private message: ${errMsg(e)}`),
      );
    }
    const note = `Auto-reply "${rule.name}" (matched "${word}"): ${[...done, ...failed.map((f) => `couldn't send the ${f}`)].join("; ")}.`;
    await q("UPDATE social_comments SET auto_note=$2 WHERE id=$1", [comment.id, note.slice(0, 600)]);
    if (done.length) await q("UPDATE comment_rules SET uses=uses+1, last_used_at=now(), compliance_issue=NULL WHERE id=$1", [rule.id]);
    else await q("UPDATE social_comments SET status='open' WHERE id=$1", [comment.id]);
    log.info("Comment auto-reply", { commentId: comment.id, rule: rule.id, done, failed });
  } catch (err) {
    log.warn("Comment auto-reply failed", { commentId: comment.id, error: errMsg(err) });
  }
}
