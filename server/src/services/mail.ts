import nodemailer, { type Transporter } from "nodemailer";
import { env } from "../config/env.js";
import { log } from "../lib/logger.js";

/**
 * Outgoing email (SMTP). Off until SMTP_HOST and MAIL_FROM are set. With EMAIL_DRY_RUN the message is built in full
 * (so a broken attachment still fails) but only logged, never sent.
 */
export interface MailStatus {
  configured: boolean;
  dryRun: boolean;
  /** The sender address people will see (empty when not set up). */
  from: string;
  /** What's missing, in words, when not configured. */
  problem?: string;
}

export function mailStatus(): MailStatus {
  const missing = [!env.SMTP_HOST && "SMTP_HOST", !env.MAIL_FROM && "MAIL_FROM"].filter(Boolean) as string[];
  if (env.SMTP_USER && !env.SMTP_PASS) missing.push("SMTP_PASS");
  return {
    configured: missing.length === 0,
    dryRun: env.EMAIL_DRY_RUN,
    from: env.MAIL_FROM,
    ...(missing.length ? { problem: `Email isn't set up on the server: add ${missing.join(", ")} to its settings and restart it.` } : {}),
  };
}

let transport: Transporter | null = null;
function getTransport(): Transporter {
  if (env.EMAIL_DRY_RUN) return nodemailer.createTransport({ streamTransport: true, buffer: true });
  if (!transport)
    transport = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      // Port 465 is TLS from the start; 587 and 25 upgrade with STARTTLS (required, so the password never goes in clear).
      secure: env.SMTP_SECURE ?? env.SMTP_PORT === 465,
      requireTLS: !(env.SMTP_SECURE ?? env.SMTP_PORT === 465),
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
      connectionTimeout: 20_000,
      greetingTimeout: 20_000,
      socketTimeout: 60_000,
    });
  return transport;
}

export interface Mail {
  /** One message per address, so recipients don't see each other's addresses. */
  to: string[];
  subject: string;
  html: string;
  text: string;
  attachments?: { filename: string; content: Buffer; contentType?: string }[];
}

/** Sends to each address in turn. Returns the addresses it reached; throws only when none got through. */
export async function sendMail(m: Mail): Promise<{ sent: string[]; failed: { to: string; error: string }[] }> {
  const status = mailStatus();
  if (!status.configured) throw new Error(status.problem);
  const t = getTransport();
  const sent: string[] = [];
  const failed: { to: string; error: string }[] = [];
  for (const to of m.to) {
    try {
      await t.sendMail({ from: env.MAIL_FROM, to, subject: m.subject, html: m.html, text: m.text, attachments: m.attachments });
      sent.push(to);
    } catch (err) {
      failed.push({ to, error: smtpError(err) });
    }
  }
  if (env.EMAIL_DRY_RUN) log.info("Email built but not sent (EMAIL_DRY_RUN)", { subject: m.subject, recipients: sent.length });
  if (!sent.length && failed.length) throw new Error(failed[0].error);
  return { sent, failed };
}

/** An SMTP failure in words (never the password; nodemailer doesn't include it, but the server's reply can be long). */
function smtpError(err: unknown): string {
  const e = err as { code?: string; responseCode?: number; message?: string };
  if (e.code === "EAUTH") return "The email server didn't accept the SMTP username or password.";
  if (e.code === "ECONNECTION" || e.code === "ETIMEDOUT" || e.code === "ESOCKET" || e.code === "EDNS")
    return `Couldn't reach the email server (${env.SMTP_HOST}:${env.SMTP_PORT}). Check SMTP_HOST, SMTP_PORT and SMTP_SECURE.`;
  if (e.code === "EENVELOPE") return `The email server refused the address: ${(e.message ?? "").slice(0, 200)}`;
  return `The email server refused the message${e.responseCode ? ` (${e.responseCode})` : ""}: ${(e.message ?? "unknown error").slice(0, 200)}`;
}
