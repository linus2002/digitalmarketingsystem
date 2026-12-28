import { Router } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { badRequest, parse } from "../lib/http.js";
import { audit } from "../lib/audit.js";
import {
  getBrand,
  getConsent,
  getMetaPage,
  getRetention,
  getSetting,
  DEFAULT_BRAND,
  mergeSetting,
  saveMetaPage,
  setSetting,
} from "../lib/settings.js";
import { requirePerm } from "../middleware/auth.js";
import { graph, longLivedPageToken } from "../services/meta.js";
import { previewRetention, runRetention } from "../services/retention.js";
import { aiStatus } from "../services/ai.js";
import { getTracking, trackingBase, trackingProblem } from "../services/links.js";
import { DIGEST_EMAIL_KEY, emailDigestTo, getDigestEmailSettings, reportPeople } from "../services/digestEmail.js";
import { mailStatus } from "../services/mail.js";
import { one } from "../lib/db.js";
import rateLimit from "express-rate-limit";

export const settingsRouter = Router();

settingsRouter.get("/brand", async (_req, res) => {
  res.json({ brand: await getBrand() });
});

// Brand guidelines can be changed by brand managers (marketing managers) as well as administrators.
settingsRouter.put("/brand", requirePerm("settings.brand"), async (req, res) => {
  const list = z.array(z.string().max(200)).max(50);
  const b = parse(
    z.object({
      name: z.string().min(1).max(100),
      voice: z.string().max(1000),
      audience: z.string().max(1000),
      language: z.string().max(60),
      doList: list,
      dontList: list,
      bannedPhrases: list,
      requiredDisclaimer: z.string().max(400),
      alwaysHashtags: list,
      restrictedMedicines: z.array(z.string().trim().min(2).max(120)).max(300).default([]),
      topicDisclaimers: z
        .array(z.object({ when: z.array(z.string().trim().min(2).max(80)).min(1).max(30), text: z.string().trim().min(3).max(400) }))
        .max(20)
        .default([]),
    }),
    req.body,
  );
  // The compliance rules (banned words, disclaimers, restricted medicines) gate approval, so they're the pharmaceutical
  // team's to set (PUT /compliance), not the brand managers whose posts they gate: kept as saved here.
  const { bannedPhrases: _b, requiredDisclaimer: _r, restrictedMedicines: _m, topicDisclaimers: _t, ...brandOnly } = b;
  const kept = await mergeSetting("brand", brandOnly, DEFAULT_BRAND as unknown as Record<string, unknown>, req.user!.id);
  await audit(req, "settings.brand_updated", "settings", "brand");
  res.json({ brand: kept });
});

/** The compliance rules: set by the pharmaceutical team (or an administrator), read by everyone. */
settingsRouter.put("/compliance", requirePerm("posts.compliance_signoff"), async (req, res) => {
  const list = z.array(z.string().max(200)).max(50);
  const b = parse(
    z.object({
      bannedPhrases: list,
      requiredDisclaimer: z.string().max(400),
      restrictedMedicines: z.array(z.string().trim().min(2).max(120)).max(300).default([]),
      topicDisclaimers: z
        .array(z.object({ when: z.array(z.string().trim().min(2).max(80)).min(1).max(30), text: z.string().trim().min(3).max(400) }))
        .max(20)
        .default([]),
    }),
    req.body,
  );
  const next = await mergeSetting("brand", b, DEFAULT_BRAND as unknown as Record<string, unknown>, req.user!.id);
  await audit(req, "settings.compliance_updated", "settings", "brand", { restricted: b.restrictedMedicines.length, banned: b.bannedPhrases.length });
  res.json({ brand: next });
});

// Tracked links in published posts (short links with UTM tags). Brand managers decide, like the other posting rules.
settingsRouter.get("/tracking", requirePerm("settings.brand"), async (_req, res) => {
  res.json({ tracking: await getTracking(), problem: trackingProblem(), base: trackingBase(), testMode: env.PUBLISH_DRY_RUN });
});

settingsRouter.put("/tracking", requirePerm("settings.brand"), async (req, res) => {
  const b = parse(z.object({ enabled: z.boolean(), utm: z.boolean() }), req.body);
  await setSetting("tracking.links", b, req.user!.id);
  await audit(req, "settings.tracking_updated", "settings", "tracking.links", b);
  res.json({ tracking: b, problem: trackingProblem(), base: trackingBase(), testMode: env.PUBLISH_DRY_RUN });
});

settingsRouter.get("/retention", requirePerm("settings.manage"), async (_req, res) => {
  res.json({ retention: await getRetention(), lastRun: await getSetting("retention.lastRun", null) });
});

/** What a run would remove with the given (or saved) day limits, for the confirmation before Save or Run now. */
settingsRouter.get("/retention/preview", requirePerm("settings.manage"), async (req, res) => {
  const saved = await getRetention();
  const b = parse(
    z.object({
      leadDays: z.coerce.number().int().min(30).max(3650).default(saved.leadDays),
      unconsentedDays: z.coerce.number().int().min(1).max(90).default(saved.unconsentedDays),
    }),
    req.query,
  );
  res.json({ preview: await previewRetention(b) });
});

settingsRouter.put("/retention", requirePerm("settings.manage"), async (req, res) => {
  const b = parse(
    z.object({
      leadDays: z.number().int().min(30).max(3650),
      unconsentedDays: z.number().int().min(1).max(90),
      auditDays: z.number().int().min(90).max(3650),
      aiLogDays: z.number().int().min(7).max(3650),
    }),
    req.body,
  );
  await setSetting("retention", b, req.user!.id);
  await audit(req, "settings.retention_updated", "settings", "retention", b);
  res.json({ retention: b });
});

settingsRouter.post("/retention/run", requirePerm("settings.manage"), async (req, res) => {
  const result = await runRetention();
  await audit(req, "retention.run_manually", "settings", "retention", result);
  res.json({ result });
});

settingsRouter.get("/consent", requirePerm("settings.manage"), async (_req, res) => {
  res.json({ consent: await getConsent() });
});

settingsRouter.put("/consent", requirePerm("settings.manage"), async (req, res) => {
  const b = parse(z.object({ version: z.string().min(1).max(40), text: z.string().min(20).max(2000) }), req.body);
  // Changed wording needs a new version: consent records name the version a person agreed to, and the public form
  // only notices a change by its version, so the same version must always mean the same words.
  const current = await getConsent();
  if (b.text.trim() !== current.text.trim() && b.version.trim() === current.version.trim())
    throw badRequest("The wording changed, so give it a new version (for example today's date). People who agreed to the old wording keep that record.");
  await setSetting("consent", b, req.user!.id);
  await audit(req, "settings.consent_updated", "settings", "consent", { version: b.version });
  res.json({ consent: b });
});

settingsRouter.get("/meta", requirePerm("settings.manage"), async (_req, res) => {
  const page = await getMetaPage();
  res.json({
    pageId: page.pageId,
    pageName: page.pageName,
    source: page.source,
    hasToken: !!page.token,
    tokenSource: page.tokenSource,
    graphVersion: env.META_GRAPH_VERSION,
    webhookConfigured: !!env.META_APP_SECRET && !!env.META_VERIFY_TOKEN,
    humanAgentTag: env.META_ENABLE_HUMAN_AGENT_TAG,
    publishDryRun: env.PUBLISH_DRY_RUN,
    messengerDryRun: env.MESSENGER_DRY_RUN,
    lastSync: await getSetting("meta.lastSync", null),
    tokenInfo: page.tokenSource === "settings" ? await getSetting<{ expiresAt: string | null; checkedAt: string } | null>("meta.tokenInfo", null) : null,
  });
});

/** Saves the Page ID and Page access token (encrypted) after checking them against the Graph API. */
settingsRouter.put("/meta", requirePerm("settings.manage"), async (req, res) => {
  const b = parse(z.object({ pageId: z.string().regex(/^\d{5,25}$/, "A Page ID is a long number"), token: z.string().min(20).max(1000).optional() }), req.body);
  // Without a new token, the one already in use (saved here or from .env) is checked against the new Page ID,
  // and getMetaPage then uses the saved Page ID with that token.
  let token = b.token ?? (await getMetaPage()).token;
  if (!token) return void res.status(400).json({ error: "Add the Page access token." });
  let name: string | undefined;
  // A pasted token is swapped for a Page token that doesn't expire (a User token from the Graph API Explorer works too).
  let expiresAt: string | null = null;
  let swapped = false;
  try {
    if (b.token) ({ token, expiresAt, swapped } = await longLivedPageToken(b.token, b.pageId));
    const info = await graph<{ id: string; name: string }>(b.pageId, { token, params: { fields: "id,name" } });
    name = info.name;
  } catch (err) {
    return void res.status(400).json({ error: `Facebook didn't accept these details: ${(err as Error).message}` });
  }
  await saveMetaPage(b.pageId, b.token ? token : null, name, req.user!.id);
  if (b.token) await setSetting("meta.tokenInfo", { expiresAt, checkedAt: new Date().toISOString() }, req.user!.id);
  await audit(req, "settings.meta_connected", "settings", "meta.page", { pageId: b.pageId });
  res.json({ ok: true, pageName: name, expiresAt, swapped });
});

settingsRouter.get("/system", requirePerm("settings.manage"), async (_req, res) => {
  res.json({
    ai: await aiStatus(),
    scheduler: { enabled: env.SCHEDULER_ENABLED, intervalSeconds: env.SCHEDULER_INTERVAL_SECONDS },
    node: process.version,
    env: env.NODE_ENV,
  });
});

// ---------------------------------------------------------------- weekly digest by email

/** The Monday email: on or off, who gets it, whether the server can send email, and how the last one went. */
settingsRouter.get("/digest-email", requirePerm("settings.manage"), async (_req, res) => {
  const last = await one(
    `SELECT id, week_start, week_end, emailed_at, email_sent_to, email_error, email_attempts
     FROM digests WHERE emailed_at IS NOT NULL OR email_error IS NOT NULL ORDER BY week_start DESC LIMIT 1`,
  );
  const latest = await one<{ id: number; week_start: string; week_end: string }>("SELECT id, week_start, week_end FROM digests ORDER BY week_start DESC LIMIT 1");
  res.json({ settings: await getDigestEmailSettings(), mail: mailStatus(), people: await reportPeople(), last, latest });
});

settingsRouter.put("/digest-email", requirePerm("settings.manage"), async (req, res) => {
  const b = parse(z.object({ enabled: z.boolean(), recipients: z.array(z.number().int().positive()).max(100) }), req.body);
  const people = new Set((await reportPeople()).map((p) => p.id));
  const recipients = [...new Set(b.recipients)];
  const unknown = recipients.filter((id) => !people.has(id));
  if (unknown.length) throw badRequest("Some of the people chosen can't receive it: they've been switched off or can no longer see reports. Reload the page and choose again.");
  if (b.enabled && !recipients.length) throw badRequest("Choose at least one person to email the digest to, or switch the email off.");
  const value = { enabled: b.enabled, recipients };
  await setSetting(DIGEST_EMAIL_KEY, value, req.user!.id);
  await audit(req, "settings.digest_email_updated", "settings", DIGEST_EMAIL_KEY, { enabled: b.enabled, recipients: recipients.length });
  res.json({ settings: value });
});

// A test sends real email: a few a minute is plenty.
const testMailLimit = rateLimit({
  windowMs: 10 * 60_000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `user:${req.user?.id ?? "anon"}`,
  message: { error: "That's a lot of test emails. Wait a few minutes and try again." },
});

/** Sends the latest digest to the person asking only (it doesn't count as this week's email). */
settingsRouter.post("/digest-email/test", requirePerm("settings.manage"), testMailLimit, async (req, res) => {
  const status = mailStatus();
  if (!status.configured) throw badRequest(status.problem!);
  const latest = await one<{ id: number }>("SELECT id FROM digests ORDER BY week_start DESC LIMIT 1");
  if (!latest) throw badRequest("There's no digest to send yet. Write one under Reports → Weekly digest first.");
  let result;
  try {
    result = await emailDigestTo(latest.id, [req.user!.id]);
  } catch (err) {
    throw badRequest((err as Error).message);
  }
  await audit(req, "settings.digest_email_test", "digest", String(latest.id));
  res.json({ sentTo: result.sent, dryRun: status.dryRun });
});
