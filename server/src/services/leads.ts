import { env } from "../config/env.js";
import { encrypt, safeDecrypt } from "../lib/crypto.js";
import { one, q, type Db, pool, type Row } from "../lib/db.js";
import { errMsg, log } from "../lib/logger.js";
import { fillTemplate, getConsent } from "../lib/settings.js";
import { SYSTEM_TEMPLATES } from "../db/templates.js";
import { notify, usersWithPerm } from "./notifications.js";
import { classifyInquiry, INQUIRY_CATEGORIES, type InquiryCategory, REVIEW_CATEGORIES, CATEGORY_LABELS, redactContactData } from "./guardrails.js";
import { sendMessengerText } from "./meta.js";
import { aiAllowedForInquiries, chatJson } from "./ai.js";

export const leadRef = (id: number) => `INQ-${String(id).padStart(6, "0")}`;

export async function addActivity(leadId: number, type: string, note: string | null, userId: number | null = null, db: Db = pool) {
  await q("INSERT INTO lead_activities (lead_id, user_id, type, note) VALUES ($1,$2,$3,$4)", [leadId, userId, type, note], db);
}

/**
 * Approved template text by key. While an edit is awaiting approval, the last approved wording from the database
 * is used; the built-in default is only a last resort (e.g. a template that was never approved).
 */
export async function systemText(key: string, lead: Row | null, extra: Record<string, string> = {}): Promise<{ text: string; templateId: number | null }> {
  const row = await one<{ id: number; body: string; status: string; approved_body: string | null }>(
    "SELECT id, body, status, approved_body FROM response_templates WHERE key=$1",
    [key],
  );
  const fallback = SYSTEM_TEMPLATES.find((t) => t.key === key)?.body ?? "";
  const approved = row ? (row.status === "approved" ? row.body : row.approved_body) : null;
  const body = approved ?? fallback;
  const consent = await getConsent();
  const vars = {
    business: env.BUSINESS_NAME,
    privacyUrl: env.PRIVACY_POLICY_URL,
    ref: lead ? leadRef(lead.id) : "",
    medicine: lead?.medicine_name || "your medicine",
    country: lead?.destination_country || "your country",
    ...extra,
  };
  const consentText = fillTemplate(consent.text, vars);
  return { text: fillTemplate(body, { ...vars, consentText }), templateId: approved != null && row ? row.id : null };
}

export function templateVars(lead: Row): Record<string, string> {
  return {
    business: env.BUSINESS_NAME,
    ref: leadRef(lead.id),
    medicine: lead.medicine_name || "the medicine",
    country: lead.destination_country || "your country",
    name: safeDecrypt(lead.name_enc)?.split(" ")[0] ?? "",
  };
}

/** Whoever on these roles has the fewest open inquiries (the first role listed comes first). */
async function pickAssignee(roles: string[], db: Db = pool): Promise<{ id: number; name: string } | null> {
  return one<{ id: number; name: string }>(
    `SELECT u.id, u.name FROM users u
     LEFT JOIN leads l ON l.assigned_to = u.id AND l.status IN ('new','in_progress','waiting_customer')
     WHERE u.is_active AND u.role = ANY($1)
     GROUP BY u.id ORDER BY array_position($1, u.role), count(l.id), u.id LIMIT 1`,
    [roles],
    db,
  );
}

/** Pharmacist team for review cases, inquiry agents otherwise; picks whoever has the fewest open inquiries. */
export async function autoAssign(leadId: number, needsReview: boolean, db: Db = pool, opts: { quiet?: boolean } = {}): Promise<number | null> {
  const pick = await pickAssignee(needsReview ? ["pharma_team"] : ["lead_agent", "pharma_team"], db);
  if (!pick) return null;
  const changed = await q("UPDATE leads SET assigned_to=$2, updated_at=now() WHERE id=$1 AND assigned_to IS NULL RETURNING id", [leadId, pick.id], db);
  if (!changed.length) return null; // someone already owns it: nothing changed, nothing to log
  await addActivity(leadId, "assign", `Assigned automatically to ${pick.name}`, null, db);
  // No personal details in the notification: just where to look.
  if (!opts.quiet)
    await notify([pick.id], { kind: "lead.assigned", title: "A new inquiry was assigned to you", body: `INQ-${String(leadId).padStart(6, "0")} is waiting for a reply.`, link: `/leads/${leadId}` });
  return pick.id;
}

/** During a flood, "nobody can take it" is said once an hour in total, not once per inquiry. */
let lastQuietUnassignedAlert = 0;

/**
 * Assigns a new inquiry straight away. When nobody can take it (no active inquiry agent or pharmaceutical team
 * member), administrators are told once, so it doesn't sit unseen. `quiet` (a flood of website inquiries): no
 * notice per inquiry; at most one summary an hour.
 */
export async function assignNewInquiry(leadId: number, needsReview: boolean, opts: { quiet?: boolean } = {}): Promise<number | null> {
  const who = await autoAssign(leadId, needsReview, pool, opts);
  if (who != null) return who;
  const still = await one("SELECT 1 FROM leads WHERE id=$1 AND assigned_to IS NULL AND unassigned_alert_at IS NULL", [leadId]);
  if (!still) return null;
  await q("UPDATE leads SET unassigned_alert_at=now() WHERE id=$1", [leadId]);
  if (opts.quiet) {
    if (Date.now() - lastQuietUnassignedAlert < 60 * 60_000) return null;
    lastQuietUnassignedAlert = Date.now();
    await notify(await usersWithPerm("users.manage"), {
      kind: "lead.unassigned",
      level: "warn",
      title: "New inquiries have nobody to take them",
      body: `Nobody active is on the ${needsReview ? "pharmaceutical team" : "inquiry team"}, so new inquiries are waiting without an owner. Add someone on the Users page, or take them from the Unassigned tab.`,
      link: "/leads?filter=unassigned",
    });
    return null;
  }
  await notify(await usersWithPerm("users.manage"), {
    kind: "lead.unassigned",
    level: "warn",
    title: "A new inquiry has nobody to take it",
    body: `${leadRef(leadId)} couldn't be assigned: nobody active is on the ${needsReview ? "pharmaceutical team" : "inquiry team"}. Add someone on the Users page, or take it yourself.`,
    link: `/leads/${leadId}`,
  });
  return null;
}

/**
 * Catch-up for inquiries that were never assigned (the server restarted before it happened, or nobody could take
 * them then). Only recent (2 days), open website and staff-entered inquiries that have never had an owner: one a
 * manager unassigned on purpose, and the old backlog from before automatic assignment, are left alone. Ones
 * administrators were already told about are tried again only after an hour, and the newest come first, so a
 * stuck batch can't hold the rest back.
 */
export async function assignWaitingInquiries(): Promise<void> {
  const rows = await q<{ id: number; needs_review: boolean }>(
    `SELECT l.id, l.needs_review FROM leads l
     WHERE l.assigned_to IS NULL AND l.source IN ('website','manual') AND l.status IN ('new','in_progress','waiting_customer')
       AND l.consent_given AND l.anonymized_at IS NULL
       AND l.created_at < now() - interval '5 minutes' AND l.created_at > now() - interval '2 days'
       AND (l.unassigned_alert_at IS NULL OR l.unassigned_alert_at < now() - interval '1 hour')
       AND NOT EXISTS (SELECT 1 FROM lead_activities a WHERE a.lead_id=l.id AND a.type='assign')
     ORDER BY (l.unassigned_alert_at IS NOT NULL), l.created_at DESC LIMIT 50`,
  );
  for (const r of rows) {
    await assignNewInquiry(r.id, r.needs_review).catch((err) => log.warn("Catch-up inquiry assignment failed", { leadId: r.id, error: errMsg(err) }));
  }
  // The duplicate-submission check only needs a day; the hash is derived from contact details, so it isn't kept.
  await q("UPDATE leads SET submit_hash=NULL WHERE submit_hash IS NOT NULL AND created_at < now() - interval '2 days'").catch(() => undefined);
}

/**
 * An inquiry the AI newly flagged for a pharmacist, while it's with someone outside the pharmaceutical team.
 * Assigned automatically (or taken by an agent): it moves to the team member with the fewest open inquiries, and both
 * people are told. A manager assigned it by hand: it stays, and the pharmaceutical team is asked to review it.
 */
export async function routeFlaggedToPharma(leadId: number): Promise<void> {
  const lead = await one<{ assigned_to: number | null; role: string | null; owner_name: string | null }>(
    "SELECT l.assigned_to, u.role, u.name AS owner_name FROM leads l LEFT JOIN users u ON u.id=l.assigned_to WHERE l.id=$1",
    [leadId],
  );
  if (!lead || lead.role === "pharma_team") return;
  const ref = leadRef(leadId);
  if (lead.assigned_to == null) {
    await assignNewInquiry(leadId, true);
    return;
  }
  const team = await q<{ id: number }>("SELECT id FROM users WHERE is_active AND role='pharma_team'");
  // Who gave it to the current owner: nobody (automatic) or the owner themselves (they took it) can be moved on;
  // a manager's choice is left as it is.
  const last = await one<{ user_id: number | null }>("SELECT user_id FROM lead_activities WHERE lead_id=$1 AND type='assign' ORDER BY id DESC LIMIT 1", [leadId]);
  const byHand = last?.user_id != null && last.user_id !== lead.assigned_to;
  const pick = byHand ? null : await pickAssignee(["pharma_team"]);
  if (!pick) {
    await addActivity(leadId, "review", `Needs a pharmacist: it stays with ${lead.owner_name ?? "its owner"}, and replies wait for pharmaceutical team approval`);
    const notice = {
      kind: "lead.review",
      level: "warn" as const,
      title: "An inquiry needs a pharmacist",
      body: byHand
        ? `${ref} was assigned by hand to ${lead.owner_name ?? "someone"}, so it stays with them. Please review it: their replies wait for your approval.`
        : `${ref} needs a pharmacist, but nobody active is on the pharmaceutical team. Add someone on the Users page.`,
      link: `/leads/${leadId}`,
    };
    await notify(byHand ? team.map((t) => t.id) : await usersWithPerm("users.manage"), notice);
    await notify([lead.assigned_to], {
      kind: "lead.review",
      level: "warn",
      title: "Your inquiry needs a pharmacist",
      body: `${ref} mentions something the pharmaceutical team must check. Your replies now wait for their approval.`,
      link: `/leads/${leadId}`,
    });
    return;
  }
  const moved = await q("UPDATE leads SET assigned_to=$2, updated_at=now() WHERE id=$1 AND assigned_to=$3 RETURNING id", [leadId, pick.id, lead.assigned_to]);
  if (!moved.length) return; // someone changed the owner meanwhile: their choice stands
  await addActivity(leadId, "assign", `Moved to ${pick.name} on the pharmaceutical team: it needs a pharmacist`);
  // No personal details in the notifications: just where to look.
  await notify([lead.assigned_to], {
    kind: "lead.assigned",
    level: "warn",
    title: "An inquiry was moved to the pharmaceutical team",
    body: `${ref} was moved to ${pick.name} on the pharmaceutical team: it needs a pharmacist. Nothing more to do on it.`,
    link: "/leads",
  });
  await notify([pick.id], { kind: "lead.assigned", title: "An inquiry was assigned to you", body: `${ref} needs a pharmacist and is waiting for a reply.`, link: `/leads/${leadId}` });
}

/**
 * The slower AI classification, after the inquiry was saved, assigned and answered. If it newly needs a pharmacist
 * and is with someone outside the pharmaceutical team, it goes to the team (see routeFlaggedToPharma).
 */
export function classifyInBackground(leadId: number): void {
  void (async () => {
    try {
      const before = await one<{ needs_review: boolean }>("SELECT needs_review FROM leads WHERE id=$1", [leadId]);
      const cls = await reclassifyLead(leadId, true);
      if (!cls?.needsReview || before?.needs_review) return;
      await routeFlaggedToPharma(leadId);
    } catch (err) {
      log.error("Inquiry AI classification failed", { leadId, error: errMsg(err) });
    }
  })();
}

/** Removes emails and phone numbers so contact details never reach the AI. */
export const stripContact = (text: string) => redactContactData(text);

/**
 * Particles of longer names ("de la Cruz", "Jr") and function words: never replaced on their own, only as part of
 * the full name. Given names that are also words (Joy, Hope, Mark, Rose…) are NOT here: privacy comes first.
 */
const NAME_PARTICLES = new Set(
  [
    "de", "la", "del", "dela", "delos", "los", "las", "san", "sta", "sto", "ma", "jr", "sr", "ii", "iii",
    "van", "von", "der", "den", "di", "da", "le", "du", "bin", "al", "el", "mac", "mc", "st",
    "the", "and", "for", "you", "not", "but", "are", "has", "her", "him", "his", "our", "new", "one", "all", "any", "how", "who", "why",
    "ako", "ang", "mga", "ng", "po", "sa", "si", "na", "ito", "yung", "lang", "din", "rin", "pag", "kung",
  ],
);

/**
 * Names that are also very common words ("Do you have it?", "Will it ship?", "May I order?", "I can"): replaced
 * only when capitalised and not where a sentence starts. Two-letter name parts are treated the same way.
 */
const NAME_COMMON_WORDS = new Set(["will", "may", "can", "do", "an"]);

/**
 * Replaces the person's name with `replacement`. The full name is matched anywhere, case-insensitively, and so is
 * each part of it of 3+ letters ("maria" for "MARIA SANTOS"), except particles (see NAME_PARTICLES). Parts that are
 * also common words (see NAME_COMMON_WORDS) go only when capitalised mid-sentence ("Hi Will," goes, "I will" and
 * "Will it ship?" stay). Sent replies have {{name}} filled in, so their text holds the first name.
 */
export function stripName(text: string, name: string | null | undefined, replacement = "{{name}}"): string {
  const full = (name ?? "").trim().replace(/\s+/g, " ");
  if (full.length < 2) return text;
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const edge = (alts: string, flags: string, before = "") =>
    new RegExp(before + String.raw`(?<![\p{L}\p{N}])(?:` + alts + String.raw`)(?![\p{L}\p{N}])`, flags);
  const longestFirst = (a: string, b: string) => b.length - a.length;
  const words = full.split(" ");
  // A one-word name is treated like a single part below (so the name "Will" doesn't take the verb "will" with it).
  let out = words.length > 1 ? text.replace(edge(esc(full).replace(/ /g, "\\s+"), "giu"), replacement) : text;
  const usable = words.filter((x) => x.length >= 2 && !NAME_PARTICLES.has(x.toLowerCase()));
  const isCommon = (x: string) => x.length < 3 || NAME_COMMON_WORDS.has(x.toLowerCase());
  const plain = [...new Set(usable.filter((x) => !isCommon(x)).map((x) => x.toLowerCase()))].sort(longestFirst);
  if (plain.length) out = out.replace(edge(plain.map(esc).join("|"), "giu"), replacement);
  // Capitalised, and not at the start of a sentence (after any opening quote or bracket).
  const common = [...new Set(usable.filter(isCommon).map((x) => x[0].toUpperCase() + x.slice(1).toLowerCase()))].sort(longestFirst);
  if (common.length) out = out.replace(edge(common.map(esc).join("|"), "gu", String.raw`(?<!(?:^|[.!?\n])[\s"'(\u201C\u2018]*)`), replacement);
  return out;
}

/** Keyword rules first; the local AI may refine a "general" category and may add (never remove) review. */
export async function classify(text: string, useAi: boolean, personName: string | null = null) {
  const c = classifyInquiry(text);
  // Inquiry text is health-related personal data: it only reaches the AI if aiAllowedForInquiries(),
  // and never with email addresses, phone numbers or the person's name in it.
  const forAi = stripName(stripContact(text), personName);
  if (useAi && aiAllowedForInquiries() && c.category === "general" && forAi.trim().length > 15) {
    try {
      const out = await chatJson<{ category?: string; needs_pharmacist?: boolean }>({
        system:
          "You sort incoming inquiries for a pharmaceutical distributor. Reply in JSON only. " +
          `Categories: ${INQUIRY_CATEGORIES.join(", ")}. needs_pharmacist is true for anything about prescriptions, ` +
          "doses, side effects, symptoms, treatment choices, regulations/import rules or whether a product is available.",
        prompt: `Inquiry: """${forAi.slice(0, 1500)}"""\nReturn {"category":"...","needs_pharmacist":true|false}`,
        temperature: 0,
        effort: "low",
        timeoutMs: 60_000,
      });
      if (out.category && (INQUIRY_CATEGORIES as readonly string[]).includes(out.category)) c.category = out.category as InquiryCategory;
      if (REVIEW_CATEGORIES.includes(c.category) && !c.reviewReasons.includes(CATEGORY_LABELS[c.category])) c.reviewReasons.push(CATEGORY_LABELS[c.category]);
      if (out.needs_pharmacist && !c.reviewReasons.length) c.reviewReasons.push("Flagged by AI for pharmacist review");
      c.needsReview = c.reviewReasons.length > 0;
    } catch (err) {
      log.debug("AI classification skipped", { error: errMsg(err) });
    }
  }
  return c;
}

/** Re-classifies a lead from all its inbound text, merging flags (review is sticky). */
export async function reclassifyLead(leadId: number, useAi = true) {
  const lead = await one("SELECT * FROM leads WHERE id=$1", [leadId]);
  if (!lead) return;
  // Skip the messages where the person typed their email/phone for the assistant.
  const msgs = await q<{ body_enc: string | null }>("SELECT body_enc FROM lead_messages WHERE lead_id=$1 AND direction='in' AND NOT contains_contact ORDER BY id", [leadId]);
  const text = [lead.medicine_name, safeDecrypt(lead.inquiry_enc), ...msgs.map((m) => safeDecrypt(m.body_enc))].filter(Boolean).join("\n");
  const c = await classify(text, useAi, safeDecrypt(lead.name_enc));
  const reasons = [...new Set([...(lead.review_reasons as string[]), ...c.reviewReasons])];
  const category = lead.category !== "general" && c.category === "general" ? lead.category : c.category;
  await q(
    `UPDATE leads SET category=$2, needs_review = needs_review OR $3, review_reasons=$4,
       priority = CASE WHEN $5='high' AND priority IN ('low','normal') THEN 'high' ELSE priority END, updated_at=now() WHERE id=$1`,
    [leadId, category, reasons.length > 0, reasons, c.priority],
  );
  if (category !== lead.category) await addActivity(leadId, "category", `Categorised as ${CATEGORY_LABELS[category as InquiryCategory] ?? category}`);
  return { ...c, needsReview: reasons.length > 0 || !!lead.needs_review, reviewReasons: reasons };
}

export const isOptedOut = (lead: Row) => lead.status === "opted_out" || !!lead.opted_out_at;

export type WindowCheck = { ok: true; messagingType: "RESPONSE" | "MESSAGE_TAG"; tag?: "HUMAN_AGENT" } | { ok: false; reason: string };

/**
 * Meta's standard messaging window: reply within 24h of the person's last message; HUMAN_AGENT tag (7 days) only if approved.
 * `systemAck` is only for the assistant's confirmation of a STOP/DELETE request, which must still go out.
 */
export function messengerWindow(lead: Row, byHuman: boolean, systemAck = false): WindowCheck {
  if (isOptedOut(lead) && !systemAck) return { ok: false, reason: "This person opted out of messages." };
  if (!lead.psid) return { ok: false, reason: `This inquiry has no ${chatLabel(lead.source)} conversation.` };
  if (!lead.last_inbound_at) return { ok: false, reason: "We can only reply after the person messages the Page." };
  const hours = (Date.now() - new Date(lead.last_inbound_at).getTime()) / 3_600_000;
  if (hours < 24) return { ok: true, messagingType: "RESPONSE" };
  if (byHuman && env.META_ENABLE_HUMAN_AGENT_TAG && hours < 24 * 7) return { ok: true, messagingType: "MESSAGE_TAG", tag: "HUMAN_AGENT" };
  return {
    ok: false,
    reason: env.META_ENABLE_HUMAN_AGENT_TAG
      ? "More than 7 days since their last message. Contact them by their preferred method instead."
      : `More than 24 hours since their last message, so ${chatLabel(lead.source)} won't allow a reply. Use their preferred contact method instead.`,
  };
}

/** Inquiries that came in by Messenger or Instagram direct message: replies go back in that app. */
export const isChatLead = (lead: Row) => lead.source === "messenger" || lead.source === "instagram";
export const chatLabel = (source: string) => (source === "instagram" ? "Instagram" : "Messenger");

/** Sends (Messenger) or logs (website/manual) an outbound message and records it. */
export async function deliver(
  lead: Row,
  text: string,
  opts: {
    senderType: "bot" | "agent";
    userId?: number | null;
    templateId?: number | null;
    quickReplies?: { title: string; payload: string }[];
    existingMessageId?: number;
    /** The assistant's acknowledgement of STOP/DELETE: allowed even though the person opted out. */
    systemAck?: boolean;
  },
): Promise<{ status: "sent" | "logged" | "blocked" | "failed"; error?: string; uncertain?: boolean }> {
  const save = async (status: string, error: string | null, mid: string | null) => {
    if (opts.existingMessageId) {
      await q(`UPDATE lead_messages SET status=$2, error=$3, meta_mid=$4, sent_at=CASE WHEN $2 IN ('sent','logged') THEN now() END WHERE id=$1`, [
        opts.existingMessageId,
        status,
        error,
        mid,
      ]);
    } else {
      await q(
        `INSERT INTO lead_messages (lead_id, direction, sender_type, sender_user_id, body_enc, status, template_id, meta_mid, error, sent_at)
         VALUES ($1,'out',$2,$3,$4,$5,$6,$7,$8, CASE WHEN $5 IN ('sent','logged') THEN now() END)`,
        [lead.id, opts.senderType, opts.userId ?? null, encrypt(text), status, opts.templateId ?? null, mid, error],
      );
    }
  };

  // Nothing goes to someone who opted out, whatever the channel (except the STOP/DELETE confirmation itself). Read
  // again now, not from when the request started: a STOP that arrived meanwhile (say, while a reviewer was approving)
  // must stop this reply too.
  const now = await one<{ status: string; opted_out_at: Date | null; bot_state: string | null }>("SELECT status, opted_out_at, bot_state FROM leads WHERE id=$1", [lead.id]);
  if (now) Object.assign(lead, now);
  if (isOptedOut(lead) && !opts.systemAck) {
    const reason = "This person opted out of messages.";
    await save("blocked", reason, null);
    return { status: "blocked", error: reason };
  }

  if (!isChatLead(lead)) {
    // Website/manual inquiries: the team replies by email/phone outside this system; we keep the record.
    await save("logged", null, null);
    await q("UPDATE leads SET last_outbound_at=now(), last_activity_at=now(), updated_at=now() WHERE id=$1", [lead.id]);
    return { status: "logged" };
  }
  const w = messengerWindow(lead, opts.senderType === "agent", !!opts.systemAck);
  if (!w.ok) {
    await save("blocked", w.reason, null);
    return { status: "blocked", error: w.reason };
  }
  let sent: { messageId: string | null };
  try {
    // Instagram direct messages are sent the same way, through the Page (the id says which app it goes to).
    const r = await sendMessengerText(lead.psid, text, { messagingType: w.messagingType, tag: w.tag, quickReplies: opts.quickReplies });
    sent = { messageId: r.messageId ?? null };
  } catch (err) {
    // No answer from Facebook (a timeout, a server error): it may have been delivered. Said so, and not offered for
    // sending again, so the person doesn't get the same message twice.
    const uncertain = !!(err as { uncertain?: boolean }).uncertain;
    const error = uncertain ? `${errMsg(err)} It may have reached them: check the conversation in Meta Business Suite before sending it again.` : errMsg(err);
    await save("failed", error, null);
    log.warn("Messenger send failed", { leadId: lead.id, error: errMsg(err), uncertain });
    return { status: "failed", error, uncertain };
  }
  // It's delivered. A database error from here on must never put it back for approval (it would be sent twice):
  // try saving once more, and otherwise only log it.
  try {
    await save("sent", null, sent.messageId);
  } catch (err) {
    log.error("Message sent, but saving that failed; trying again", { leadId: lead.id, error: errMsg(err) });
    await save("sent", null, sent.messageId).catch((e) => log.error("Message sent but not recorded as sent", { leadId: lead.id, error: errMsg(e) }));
  }
  await q("UPDATE leads SET last_outbound_at=now(), last_activity_at=now(), updated_at=now() WHERE id=$1", [lead.id]).catch(() => undefined);
  return { status: "sent" };
}
