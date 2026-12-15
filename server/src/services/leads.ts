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

/** Pharmacist team for review cases, inquiry agents otherwise; picks whoever has the fewest open inquiries. */
export async function autoAssign(leadId: number, needsReview: boolean, db: Db = pool, opts: { quiet?: boolean } = {}): Promise<number | null> {
  const roles = needsReview ? ["pharma_team"] : ["lead_agent", "pharma_team"];
  const pick = await one<{ id: number; name: string }>(
    `SELECT u.id, u.name FROM users u
     LEFT JOIN leads l ON l.assigned_to = u.id AND l.status IN ('new','in_progress','waiting_customer')
     WHERE u.is_active AND u.role = ANY($1)
     GROUP BY u.id ORDER BY array_position($1, u.role), count(l.id), u.id LIMIT 1`,
    [roles],
    db,
  );
  if (!pick) return null;
  const changed = await q("UPDATE leads SET assigned_to=$2, updated_at=now() WHERE id=$1 AND assigned_to IS NULL RETURNING id", [leadId, pick.id], db);
  if (!changed.length) return null; // someone already owns it: nothing changed, nothing to log
  await addActivity(leadId, "assign", `Assigned automatically to ${pick.name}`, null, db);
  // No personal details in the notification: just where to look.
  if (!opts.quiet)
    await notify([pick.id], { kind: "lead.assigned", title: "A new inquiry was assigned to you", body: `INQ-${String(leadId).padStart(6, "0")} is waiting for a reply.`, link: `/leads/${leadId}` });
  return pick.id;
}

/**
 * Assigns a new inquiry straight away. When nobody can take it (no active inquiry agent or pharmaceutical team
 * member), administrators are told once, so it doesn't sit unseen.
 */
export async function assignNewInquiry(leadId: number, needsReview: boolean, opts: { quiet?: boolean } = {}): Promise<number | null> {
  const who = await autoAssign(leadId, needsReview, pool, opts);
  if (who != null) return who;
  const still = await one("SELECT 1 FROM leads WHERE id=$1 AND assigned_to IS NULL AND unassigned_alert_at IS NULL", [leadId]);
  if (!still) return null;
  await q("UPDATE leads SET unassigned_alert_at=now() WHERE id=$1", [leadId]);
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
 * them then). Only website and staff-entered inquiries that have never had an owner: one a manager unassigned on
 * purpose is left alone. Run it every few minutes from the job runner.
 */
export async function assignWaitingInquiries(): Promise<void> {
  const rows = await q<{ id: number; needs_review: boolean }>(
    `SELECT l.id, l.needs_review FROM leads l
     WHERE l.assigned_to IS NULL AND l.source IN ('website','manual') AND l.status IN ('new','in_progress','waiting_customer')
       AND l.consent_given AND l.anonymized_at IS NULL AND l.created_at < now() - interval '5 minutes'
       AND NOT EXISTS (SELECT 1 FROM lead_activities a WHERE a.lead_id=l.id AND a.type='assign')
     ORDER BY l.created_at LIMIT 50`,
  );
  for (const r of rows) {
    await assignNewInquiry(r.id, r.needs_review).catch((err) => log.warn("Catch-up inquiry assignment failed", { leadId: r.id, error: errMsg(err) }));
  }
  // The duplicate-submission check only needs a day; the hash is derived from contact details, so it isn't kept.
  await q("UPDATE leads SET submit_hash=NULL WHERE submit_hash IS NOT NULL AND created_at < now() - interval '2 days'").catch(() => undefined);
}

/**
 * The slower AI classification, after the inquiry was saved, assigned and answered. If it newly needs the
 * pharmaceutical team and is with someone outside it who hasn't replied yet, it moves to the team.
 */
export function classifyInBackground(leadId: number, opts: { moveIfFlagged: boolean }): void {
  void (async () => {
    try {
      const before = await one<{ needs_review: boolean }>("SELECT needs_review FROM leads WHERE id=$1", [leadId]);
      const cls = await reclassifyLead(leadId, true);
      if (!opts.moveIfFlagged || !cls?.needsReview || before?.needs_review) return;
      const moved = await q(
        `UPDATE leads l SET assigned_to=NULL, updated_at=now() FROM users u
         WHERE l.id=$1 AND u.id=l.assigned_to AND u.role <> 'pharma_team' AND l.last_outbound_at IS NULL RETURNING l.id`,
        [leadId],
      );
      if (moved.length) {
        await addActivity(leadId, "assign", "Moved to the pharmaceutical team: it needs their review");
        await assignNewInquiry(leadId, true);
      }
    } catch (err) {
      log.error("Inquiry AI classification failed", { leadId, error: errMsg(err) });
    }
  })();
}

/** Removes emails and phone numbers so contact details never reach the AI. */
export const stripContact = (text: string) => redactContactData(text);

/**
 * Replaces the person's name (in full, and each part of it) with `replacement`, case-insensitively and as whole
 * words. Sent replies have {{name}} filled in, so their text holds the first name.
 */
export function stripName(text: string, name: string | null | undefined, replacement = "{{name}}"): string {
  if (!name) return text;
  const parts = [name.trim(), ...name.split(/\s+/)].filter((x) => x.length >= 2).sort((a, b) => b.length - a.length);
  if (!parts.length) return text;
  const alts = parts.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const re = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:` + alts + String.raw`)(?![\p{L}\p{N}])`, "giu");
  return text.replace(re, replacement);
}

/** Keyword rules first; the local AI may refine a "general" category and may add (never remove) review. */
export async function classify(text: string, useAi: boolean) {
  const c = classifyInquiry(text);
  // Inquiry text is health-related personal data: it only reaches the AI if aiAllowedForInquiries(),
  // and never with email addresses or phone numbers in it.
  const forAi = stripContact(text);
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
  const c = await classify(text, useAi);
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
