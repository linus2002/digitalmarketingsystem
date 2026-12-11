import { one, q } from "../lib/db.js";
import { HttpError } from "../lib/http.js";
import { errMsg, log } from "../lib/logger.js";
import { getBrand } from "../lib/settings.js";
import { checkCompliance } from "./guardrails.js";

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

/** Public answers go out with nobody checking them, so they must pass the same compliance check as posts. */
async function checkWording(r: RuleInput) {
  const keywords = r.keywords.map((k) => k.trim()).filter(Boolean);
  if (!keywords.length) throw new HttpError(400, "Add at least one word to look for.");
  if (!r.public_reply?.trim() && !r.private_reply) throw new HttpError(400, "Choose how to answer: a public reply, a private message, or both.");
  if (r.public_reply?.trim()) {
    const blocking = checkCompliance(r.public_reply, await getBrand(), { brandDisclaimer: false }).filter((i) => i.level === "block");
    if (blocking.length) throw new HttpError(422, `The public reply can't be used as it is: ${blocking.map((i) => i.text).join(" ")}`);
  }
  return { ...r, keywords, public_reply: r.public_reply?.trim() || null };
}

export async function createRule(input: RuleInput, userId: number) {
  const r = await checkWording(input);
  return one<CommentRule>(
    `INSERT INTO comment_rules (name, keywords, platforms, public_reply, private_reply, enabled, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [r.name, r.keywords, r.platforms, r.public_reply, r.private_reply, r.enabled, userId],
  );
}

export async function updateRule(id: number, input: RuleInput) {
  const r = await checkWording(input);
  const row = await one<CommentRule>(
    `UPDATE comment_rules SET name=$2, keywords=$3, platforms=$4, public_reply=$5, private_reply=$6, enabled=$7, updated_at=now()
     WHERE id=$1 RETURNING *`,
    [id, r.name, r.keywords, r.platforms, r.public_reply, r.private_reply, r.enabled],
  );
  if (!row) throw new HttpError(404, "That rule no longer exists.");
  return row;
}

export const deleteRule = (id: number) => q("DELETE FROM comment_rules WHERE id=$1", [id]);

/** The first name, for "{name}" in a public reply. */
const firstName = (name: string | null | undefined) => (name ?? "").trim().split(/\s+/)[0]?.replace(/^@/, "") ?? "";

export interface Answerers {
  publicReply(commentId: number, text: string, userId: number | null): Promise<unknown>;
  privateReply(commentId: number, userId: number | null): Promise<unknown>;
}

/**
 * Answers a newly arrived comment when a rule matches. Never throws: a failure is noted on the comment, which then
 * simply stays open for the team.
 */
export async function autoAnswer(
  comment: { id: number; platform: string; text: string; authorName?: string | null; needsReview: boolean; at: Date },
  answer: Answerers,
): Promise<void> {
  try {
    if (comment.needsReview) return; // prescriptions, medical, regulatory: the pharmaceutical team answers
    if (Date.now() - comment.at.getTime() > 86_400_000) return; // only fresh comments
    // A comment naming one of the brand's restricted medicines is also for the team.
    const brand = await getBrand();
    const restricted = brand.restrictedMedicines ?? [];
    if (restricted.length && matchesRule(comment.text, restricted)) return;
    const rules = (await listRules()).filter((r) => r.enabled && r.platforms.includes(comment.platform) && new Date(r.created_at) <= comment.at);
    for (const rule of rules) {
      const word = matchesRule(comment.text, rule.keywords);
      if (!word) continue;
      // Claim the comment first, so two arrivals of the same comment (webhook and regular check) answer once.
      const claimed = await one("UPDATE social_comments SET auto_rule_id=$2 WHERE id=$1 AND auto_rule_id IS NULL AND status='open' RETURNING id", [comment.id, rule.id]);
      if (!claimed) return;
      const done: string[] = [];
      const failed: string[] = [];
      if (rule.public_reply) {
        const text = rule.public_reply.replace(/\{name\}/gi, firstName(comment.authorName)).replace(/\s+([,.!?])/g, "$1").trim();
        // Checked as it will go out (with the commenter's name in), against today's rules: they may have changed
        // since the rule was saved.
        const blocked = checkCompliance(text, brand, { brandDisclaimer: false }).filter((i) => i.level === "block");
        if (blocked.length) failed.push(`public reply: the compliance check blocks it now (${blocked[0].text})`);
        else
          await answer.publicReply(comment.id, text, null).then(
            () => done.push("answered in public"),
            (e) => failed.push(`public reply: ${errMsg(e)}`),
          );
      }
      // Private messages only exist on Facebook and Instagram.
      if (rule.private_reply && comment.platform !== "youtube") {
        await answer.privateReply(comment.id, null).then(
          () => done.push("sent the private message"),
          (e) => failed.push(`private message: ${errMsg(e)}`),
        );
      }
      const note = `Auto-reply "${rule.name}" (matched "${word}"): ${[...done, ...failed.map((f) => `couldn't send the ${f}`)].join("; ")}.`;
      await q("UPDATE social_comments SET auto_note=$2 WHERE id=$1", [comment.id, note.slice(0, 600)]);
      if (done.length) await q("UPDATE comment_rules SET uses=uses+1, last_used_at=now() WHERE id=$1", [rule.id]);
      else await q("UPDATE social_comments SET status='open' WHERE id=$1", [comment.id]);
      log.info("Comment auto-reply", { commentId: comment.id, rule: rule.id, done, failed });
      return;
    }
  } catch (err) {
    log.warn("Comment auto-reply failed", { commentId: comment.id, error: errMsg(err) });
  }
}
