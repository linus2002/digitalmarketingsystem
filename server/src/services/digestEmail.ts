import { env } from "../config/env.js";
import { can, ROLE_LABELS, type Role } from "../auth/permissions.js";
import { one, q } from "../lib/db.js";
import { errMsg, log } from "../lib/logger.js";
import { getBrand, getSetting } from "../lib/settings.js";
import { lastWeekStart } from "./digest.js";
import { change, changeTone, digestPdfBuffer, weekLabel, type DigestData } from "./digestPdf.js";
import { mailStatus, sendMail } from "./mail.js";
import { notify, usersWithPerm } from "./notifications.js";

/** Settings → Email reports: whether the Monday email goes out, and to whom (users who can see reports). */
export interface DigestEmailSettings {
  enabled: boolean;
  recipients: number[];
}
export const DIGEST_EMAIL_KEY = "digest.email";
export const getDigestEmailSettings = () => getSetting<DigestEmailSettings>(DIGEST_EMAIL_KEY, { enabled: false, recipients: [] });

/** After this many failed tries for one week, it stops and tells the administrators (once). */
const MAX_TRIES = 3;

export interface Person {
  id: number;
  name: string;
  email: string;
  role: Role;
  roleLabel: string;
}

/** Active people who may see reports: the only ones the digest can be emailed to. */
export async function reportPeople(): Promise<Person[]> {
  const rows = await q<{ id: number; name: string; email: string; role: Role }>("SELECT id, name, email, role FROM users WHERE is_active ORDER BY name");
  return rows.filter((r) => can(r.role, "reports.view")).map((r) => ({ ...r, roleLabel: ROLE_LABELS[r.role] ?? r.role }));
}

interface DigestRow extends DigestData {
  email_attempts?: number;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const num = (v: number) => new Intl.NumberFormat("en").format(v);
const appUrl = () => (env.PUBLIC_BASE_URL || env.CLIENT_ORIGIN).replace(/\/+$/, "");

/** The email itself: a short summary in the body, the full digest as a PDF attachment, and a link to it in the app. */
export async function buildDigestEmail(d: DigestRow) {
  const brand = await getBrand().catch(() => null);
  const business = brand?.name || env.BUSINESS_NAME;
  const week = weekLabel(d.week_start, d.week_end);
  const link = `${appUrl()}/reports/digest/${d.id}`;
  const t = d.stats.totals;
  const p = d.stats.previous;
  const measured = d.stats.measured !== false;
  const kpis: [string, string, string][] = [
    ["Posts published", num(t.published), change(t.published, p.published)],
    ["People reached", measured ? num(t.reach) : "—", measured ? change(t.reach, p.reach) : "not measured yet"],
    ["Engagement", measured ? num(t.engagement) : "—", measured ? change(t.engagement, p.engagement) : "not measured yet"],
    ["Inquiries", num(t.inquiries), change(t.inquiries, p.inquiries)],
  ];
  const deltaText = (c: string) => (c === "No change" || c === "not measured yet" ? c : `${c} vs week before`);
  const tone = (c: string) => ({ up: "#157a43", down: "#b8261f" })[changeTone(c) as "up" | "down"] ?? "#6e6e6e";
  const todo = (d.summary.suggestions ?? []).slice(0, 3);

  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f4f6f9;font-family:Arial,Helvetica,sans-serif;color:#1d1d1f">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f9;padding:24px 0"><tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:10px;overflow:hidden">
<tr><td style="background:#1f5fd6;color:#ffffff;padding:22px 28px">
<div style="font-size:13px;opacity:.9">${esc(business)} · Digital Marketing</div>
<div style="font-size:22px;font-weight:bold;margin-top:6px">Weekly performance digest</div>
<div style="font-size:14px;margin-top:4px">${esc(week)}</div></td></tr>
<tr><td style="padding:22px 28px 6px;font-size:16px;font-weight:bold;line-height:1.4">${esc(d.summary.headline)}</td></tr>
<tr><td style="padding:10px 22px"><table role="presentation" width="100%" cellpadding="0" cellspacing="6"><tr>
${kpis
  .map(
    ([label, value, c]) => `<td width="25%" valign="top" style="background:#edf3fe;border-radius:8px;padding:10px">
<div style="font-size:12px;color:#5a5a5a">${esc(label)}</div>
<div style="font-size:20px;font-weight:bold;margin-top:4px">${esc(value)}</div>
<div style="font-size:11px;margin-top:4px;color:${tone(c)}">${esc(deltaText(c))}</div></td>`,
  )
  .join("")}
</tr></table></td></tr>
${
  todo.length
    ? `<tr><td style="padding:12px 28px 0;font-size:15px;font-weight:bold">Three things to do this week</td></tr>
<tr><td style="padding:6px 28px 0;font-size:14px;line-height:1.5"><ol style="margin:0;padding-left:20px">${todo.map((s) => `<li style="margin-bottom:6px">${esc(s)}</li>`).join("")}</ol></td></tr>`
    : ""
}
<tr><td style="padding:20px 28px"><a href="${esc(link)}" style="display:inline-block;background:#1f5fd6;color:#ffffff;text-decoration:none;font-weight:bold;padding:10px 18px;border-radius:6px">Open the digest</a></td></tr>
<tr><td style="padding:0 28px 22px;font-size:12px;color:#6e6e6e;line-height:1.5">The full report is attached as a PDF. You get this email because an administrator added you to the weekly digest list in ${esc(business)}'s marketing system; ask them to take you off it.</td></tr>
</table></td></tr></table></body></html>`;

  const text = [
    `${business} · Weekly performance digest`,
    week,
    "",
    d.summary.headline,
    "",
    ...kpis.map(([label, value, c]) => `${label}: ${value} (${deltaText(c)})`),
    ...(todo.length ? ["", "Three things to do this week:", ...todo.map((s, i) => `${i + 1}. ${s}`)] : []),
    "",
    `Open the digest: ${link}`,
    "The full report is attached as a PDF.",
  ].join("\n");

  return {
    subject: `Weekly digest, ${week}: ${business}`,
    html,
    text,
    attachments: [{ filename: `weekly-digest-${d.week_start}.pdf`, content: digestPdfBuffer(d, business), contentType: "application/pdf" }],
  };
}

const loadDigest = (id: number) => one<DigestRow>("SELECT * FROM digests WHERE id=$1", [id]);

/** Emails one digest to the given people (by user id; only active people who can see reports). Doesn't mark it sent. */
export async function emailDigestTo(digestId: number, userIds: number[]) {
  const d = await loadDigest(digestId);
  if (!d) throw new Error("That digest no longer exists.");
  const people = (await reportPeople()).filter((p) => userIds.includes(p.id));
  if (!people.length) throw new Error("None of the chosen people can receive it: they've been switched off or can no longer see reports.");
  const mail = await buildDigestEmail(d);
  return sendMail({ ...mail, to: people.map((p) => p.email) });
}

/**
 * Background job: once last week's digest is written (Monday from 8:00 AM Philippine time), emails it to the chosen
 * people, once. A claim in the row keeps two server copies from both sending it; a failed send is tried again 15
 * minutes later, up to 3 times, and then the administrators are told.
 */
export async function maybeEmailDigest() {
  const cfg = await getDigestEmailSettings();
  if (!cfg.enabled || !cfg.recipients.length || !mailStatus().configured) return;
  const claimed = await one<{ id: number; email_attempts: number }>(
    `UPDATE digests SET email_claimed_at=now(), email_attempts=email_attempts+1
     WHERE week_start=$1 AND emailed_at IS NULL AND email_attempts < $2
       AND (email_claimed_at IS NULL OR email_claimed_at < now() - interval '15 minutes')
     RETURNING id, email_attempts`,
    [lastWeekStart(), MAX_TRIES],
  );
  if (!claimed) return;
  try {
    const r = await emailDigestTo(claimed.id, cfg.recipients);
    const partly = r.failed.length ? `Not sent to ${r.failed.map((f) => f.to).join(", ")}: ${r.failed[0].error}` : null;
    await q("UPDATE digests SET emailed_at=now(), email_sent_to=$2, email_error=$3, email_claimed_at=NULL WHERE id=$1", [claimed.id, r.sent.length, partly]);
    log.info("Weekly digest emailed", { digest: claimed.id, sent: r.sent.length, failed: r.failed.length });
  } catch (err) {
    const error = errMsg(err);
    // email_claimed_at stays: the next try waits 15 minutes.
    await q("UPDATE digests SET email_error=$2 WHERE id=$1", [claimed.id, error]);
    log.warn("Weekly digest email failed", { digest: claimed.id, attempt: claimed.email_attempts, error });
    if (claimed.email_attempts >= MAX_TRIES) {
      await notify(await usersWithPerm("settings.manage"), {
        kind: "report.digest_email_failed",
        level: "warn",
        title: "The weekly digest email couldn't be sent",
        body: `Tried ${MAX_TRIES} times. ${error}`,
        link: "/settings?tab=email",
      });
    }
  }
}
