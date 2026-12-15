import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { env } from "../config/env.js";
import { encrypt, hmac } from "../lib/crypto.js";
import { one, q, tx } from "../lib/db.js";
import { badRequest, conflict, parse } from "../lib/http.js";
import { errMsg, log } from "../lib/logger.js";
import { fillTemplate, getConsent } from "../lib/settings.js";
import { addActivity, assignNewInquiry, classifyInBackground, leadRef, reclassifyLead } from "../services/leads.js";
import { notify, usersWithPerm } from "../services/notifications.js";

// Endpoints for the website inquiry form. No sign-in; rate limited; CORS limited to PUBLIC_FORM_ORIGINS.
export const publicRouter = Router();

const formLimiter = rateLimit({ windowMs: 60 * 60_000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { error: "Too many submissions. Please try again later." } });

/** A person needs a few seconds to fill in the form; a script doesn't. */
const MIN_FILL_MS = 3_000;
/**
 * The same form sent again within this time (a double click, a reload, a bot) gets the first reference, not a new
 * inquiry. Short on purpose: anything later is treated as a new inquiry.
 */
const DUPLICATE_MINUTES = 10;
/** Above this many website inquiries an hour, new ones skip the AI and the per-inquiry notifications (a flood). */
const HOURLY_CAP = 30;
let lastFloodAlert = 0;

/** When the form was shown, signed so it can't be made up. Sites posting to the API themselves may leave it out. */
const formToken = () => {
  const ts = String(Date.now());
  return `${ts}.${hmac(`form:${ts}`).slice(0, 24)}`;
};
function formAgeMs(token: string | undefined): number | null {
  const [ts, sig] = (token ?? "").split(".");
  if (!ts || !sig || hmac(`form:${ts}`).slice(0, 24) !== sig) return null;
  return Date.now() - Number(ts);
}

publicRouter.get("/consent", async (_req, res) => {
  const c = await getConsent();
  res.json({ version: c.version, text: fillTemplate(c.text, { business: env.BUSINESS_NAME }), privacyUrl: env.PRIVACY_POLICY_URL, business: env.BUSINESS_NAME, formToken: formToken() });
});

publicRouter.post("/inquiries", formLimiter, async (req, res) => {
  const b = parse(
    z
      .object({
        name: z.string().trim().max(120).optional(),
        email: z.string().trim().email("Enter a valid email").optional().or(z.literal("")),
        phone: z.string().trim().max(40).optional().or(z.literal("")),
        contact_preference: z.enum(["email", "phone", "whatsapp"]),
        medicine_name: z.string().trim().min(1, "Tell us the medicine").max(120),
        destination_country: z.string().trim().min(1, "Tell us the country").max(80),
        message: z.string().trim().max(2000).optional(),
        consent: z.literal(true, { error: "Please tick the box to agree, so we can reply" }),
        consent_version: z.string().min(1, "Missing consent version").max(40),
        website: z.string().max(500).optional(), // honeypot: must stay empty (checked below, with a message people see)
        form_token: z.string().max(80).optional().catch(undefined),
        // The tracked link they arrived from (/r/<code> adds it), so the inquiry counts for that post.
        ref: z.string().regex(/^[A-Za-z0-9]{5,12}$/).optional().or(z.literal("")).catch(undefined),
      })
      .superRefine((v, ctx) => {
        if (v.contact_preference === "email" && !v.email) ctx.addIssue({ code: "custom", path: ["email"], message: "Enter your email address" });
        if (v.contact_preference !== "email" && !(v.phone && /\d{7,}/.test(v.phone.replace(/\D/g, ""))))
          ctx.addIssue({ code: "custom", path: ["phone"], message: "Enter your phone number with the country code" });
      }),
    req.body,
  );
  // The hidden anti-spam field is filled: usually a bot, sometimes a browser's autofill. Either way the person gets a
  // message they can see and act on (it isn't tied to a field, so the form shows it above the button).
  if (b.website?.trim()) throw badRequest("Your browser filled in a hidden field, so this couldn't be sent. Turn off autofill for this page, reload it and try again.");
  const age = formAgeMs(b.form_token);
  if (age != null && age < MIN_FILL_MS) throw badRequest("That was sent very quickly. Please check your details and press Send again.");
  const consent = await getConsent();
  // The visitor must have agreed to the wording we use now, not an older version cached in their browser.
  if (b.consent_version !== consent.version) throw conflict("The consent wording has been updated. Please reload the page, read it and tick the box again.");
  // Keep only the contact detail for the method they chose.
  const email = b.contact_preference === "email" ? b.email?.toLowerCase() : undefined;
  const phone = b.contact_preference === "email" ? undefined : b.phone;
  const thanks = "Thank you. Our team will contact you using the method you chose.";

  // Exactly the same form again (a double send, a reload): the first inquiry's reference, nothing new. Every field
  // counts, so a corrected country, another family member on the same email or a different contact method is a new
  // inquiry; and so is anything sent after the first was closed, opted out or erased.
  const contactKey = email ?? (phone ?? "").replace(/\D/g, "");
  const norm = (v: string | undefined) => (v ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  const submitHash = hmac(
    ["website", contactKey, norm(b.name), norm(b.medicine_name), norm(b.destination_country), b.contact_preference, norm(b.message)].join("|"),
  );
  const dup = await one<{ id: number }>(
    `SELECT id FROM leads WHERE submit_hash=$1 AND source='website' AND created_at > now() - make_interval(mins => $2)
       AND status IN ('new','in_progress','waiting_customer') AND opted_out_at IS NULL AND anonymized_at IS NULL ORDER BY id DESC LIMIT 1`,
    [submitHash, DUPLICATE_MINUTES],
  );
  if (dup) return void res.status(201).json({ ref: leadRef(dup.id), message: thanks });

  const id = await tx(async (c) => {
    const row = await one(
      `INSERT INTO leads (source, name_enc, email_enc, phone_enc, inquiry_enc, medicine_name, destination_country, contact_preference,
         status, consent_given, consent_at, consent_version, last_inbound_at, follow_up_at, link_id, submit_hash)
       VALUES ('website',$1,$2,$3,$4,$5,$6,$7,'new',true,now(),$8, now(), now() + interval '1 day', (SELECT id FROM short_links WHERE code=$9), $10) RETURNING id`,
      [encrypt(b.name), encrypt(email), encrypt(phone), encrypt(b.message), b.medicine_name, b.destination_country, b.contact_preference, consent.version, b.ref || null, submitHash],
      c,
    );
    await q(
      "INSERT INTO consent_records (lead_id, action, consent_version, channel, text_shown, ip_hash) VALUES ($1,'granted',$2,'website',$3,$4)",
      [row!.id, consent.version, fillTemplate(consent.text, { business: env.BUSINESS_NAME }), req.ip ? hmac(req.ip) : null],
      c,
    );
    await addActivity(row!.id, "created", "Submitted through the website form", null, c);
    return row!.id as number;
  });

  // Many website inquiries in the last hour (likely a flood): saved and assigned, but without the AI and without a
  // notification each; administrators are told once an hour instead.
  const recent = await one<{ n: number }>("SELECT count(*)::int AS n FROM leads WHERE source='website' AND created_at > now() - interval '1 hour'");
  const flood = (recent?.n ?? 0) > HOURLY_CAP;
  if (flood && Date.now() - lastFloodAlert > 60 * 60_000) {
    lastFloodAlert = Date.now();
    void usersWithPerm("users.manage").then((ids) =>
      notify(ids, {
        kind: "lead.flood",
        level: "warn",
        title: "Unusually many website inquiries",
        body: `More than ${HOURLY_CAP} came in during the last hour. New ones are still saved and assigned, but without AI sorting or a notification each. Check the Unassigned and All open tabs.`,
        link: "/leads?filter=all",
      }),
    );
  }

  // Keyword rules run now, so a sensitive inquiry is flagged for review before anyone can see it unflagged.
  const cls = await reclassifyLead(id, false).catch((err) => {
    log.error("Website inquiry keyword classification failed", { leadId: id, error: errMsg(err) });
    return undefined;
  });
  // Assigned (and the owner told) straight away; the catch-up job retries any that still have nobody. During a flood
  // nobody is told per inquiry, including the "nobody can take it" alert (one summary an hour instead).
  await assignNewInquiry(id, !!cls?.needsReview, { quiet: flood }).catch((err) => log.error("Website inquiry auto-assign failed", { leadId: id, error: errMsg(err) }));
  res.status(201).json({ ref: leadRef(id), message: thanks });
  // The AI may refine the category afterwards (it can be slow); a newly flagged one moves to the pharmaceutical team.
  if (!flood) classifyInBackground(id);
});
