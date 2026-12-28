import path from "node:path";
import dotenv from "dotenv";
import { z } from "zod";

// The .env file lives at the project root (two levels above src/ or dist/).
dotenv.config({ path: path.resolve(import.meta.dirname, "../../../.env") });
dotenv.config();

const bool = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? fallback : ["1", "true", "yes", "on"].includes(v.trim().toLowerCase())));

const csv = (fallback: string) =>
  z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? v : fallback).split(",").map((s) => s.trim()).filter(Boolean));

/**
 * A web address: trimmed, without a trailing slash, and with https:// added when no scheme is given (Coolify's
 * SERVICE_FQDN_* is a bare host name in newer versions and a full URL in older ones).
 */
const webAddress = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((v) => {
      const s = v.trim().replace(/\/+$/, "");
      return s && !/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? `https://${s}` : s;
    });

/** Origins for the website form: like webAddress, but a comma-separated list (CORS compares them exactly). */
const origins = (fallback: string) =>
  csv(fallback).transform((list) => list.map((s) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`).replace(/\/+$/, "")));

const schema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().default(4000),
  DATABASE_URL: z.string({ error: "DATABASE_URL is required" }).min(1, "DATABASE_URL is required"),
  JWT_SECRET: z.string({ error: "JWT_SECRET is required (run: npm run gen:keys)" }).min(32, "JWT_SECRET must be at least 32 characters (run: npm run gen:keys)"),
  DATA_ENCRYPTION_KEY: z.string({ error: "DATA_ENCRYPTION_KEY is required (run: npm run gen:keys)" }).regex(/^[0-9a-fA-F]{64}$/, "DATA_ENCRYPTION_KEY must be 64 hex characters (run: npm run gen:keys)"),
  // Base for keyed hashes (lib/crypto.ts). Empty: the data key. When changing the data key, set this to the old one.
  DATA_HMAC_KEY: z.union([z.literal(""), z.string().regex(/^[0-9a-fA-F]{64}$/, "DATA_HMAC_KEY must be 64 hex characters")]).default(""),
  // Previous encryption keys, comma-separated, while changing the key (see lib/crypto.ts). Empty normally.
  DATA_ENCRYPTION_KEY_OLD: z
    .string()
    .optional()
    .transform((v) => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean))
    .refine((list) => list.every((x) => /^[0-9a-fA-F]{64}$/.test(x)), "each old key must be 64 hex characters"),
  SESSION_HOURS: z.coerce.number().positive().default(10),
  COOKIE_SECURE: bool(false),
  // How many reverse proxies are in front of the app: true = 1, false = 0, or a number (e.g. 2 behind Cloudflare's
  // proxy plus Coolify's). The visitor's address is read that many hops back in X-Forwarded-For.
  TRUST_PROXY: z
    .string()
    .optional()
    .transform((v, ctx) => {
      const s = (v ?? "").trim().toLowerCase();
      if (!s || ["0", "false", "no", "off"].includes(s)) return 0;
      if (["true", "yes", "on"].includes(s)) return 1;
      if (/^\d+$/.test(s)) return Number(s);
      ctx.addIssue({ code: "custom", message: "TRUST_PROXY must be true, false or the number of proxies in front of the app (e.g. 2)" });
      return z.NEVER;
    }),
  CLIENT_ORIGIN: webAddress("http://localhost:5190"),
  PUBLIC_FORM_ORIGINS: origins("http://localhost:5190"),
  PRIVACY_POLICY_URL: z.string().default("https://www.example.com/privacy").transform((v) => v.trim()),
  BUSINESS_NAME: z.string().default("GetMeds"),

  ADMIN_EMAIL: z.string().default(""),
  ADMIN_PASSWORD: z.string().default(""),
  ADMIN_NAME: z.string().default("Administrator"),

  // Which AI writes content: "anthropic" (Claude, cloud) or "ollama" (local model). Defaults to "anthropic";
  // it needs ANTHROPIC_API_KEY. Inquiry text is not sent to a cloud provider unless AI_FOR_INQUIRIES=true.
  AI_PROVIDER: z.enum(["anthropic", "ollama"]).default("anthropic"),
  ANTHROPIC_API_KEY: z.string().default(""),
  CLAUDE_MODEL: z.string().default("claude-opus-5-5"),
  AI_TIMEOUT_MS: z.coerce.number().default(120_000),
  // Whether inquiry text (health-related personal data) may be sent to the AI provider.
  // Unset: allowed for the local Ollama model, NOT allowed for a cloud provider.
  AI_FOR_INQUIRIES: z.enum(["true", "false", ""]).default(""),
  OLLAMA_URL: z.string().default("http://127.0.0.1:11434"),
  OLLAMA_MODEL: z.string().default("llama3.1:8b"),
  OLLAMA_TIMEOUT_MS: z.coerce.number().default(180_000),
  // Optional: key from ollama.com for Ollama's web search, used to look up live Google trends
  OLLAMA_API_KEY: z.string().default(""),

  META_GRAPH_VERSION: z.string().default("v23.0"),
  META_APP_SECRET: z.string().default(""),
  META_VERIFY_TOKEN: z.string().default(""),
  META_PAGE_ID: z.string().default(""),
  META_PAGE_ACCESS_TOKEN: z.string().default(""),
  META_ENABLE_HUMAN_AGENT_TAG: bool(false),
  META_POST_METRICS: csv("post_impressions,post_impressions_unique,post_clicks,post_media_view,post_total_media_view_unique"),
  META_PAGE_METRICS: csv("page_impressions_unique,page_post_engagements,page_follows,page_media_view,page_total_media_view_unique,page_views_total"),
  // Test mode: log instead of calling Facebook. On unless explicitly turned off, so live sending is always a deliberate choice.
  PUBLISH_DRY_RUN: bool(true),
  // Web address the platforms can reach this server at (e.g. https://marketing.example.com). Instagram and TikTok
  // download uploaded images/videos from it, and it's where Google, TikTok and LinkedIn send people back after
  // "Connect". Defaults to CLIENT_ORIGIN (the dev server forwards /api to this server).
  PUBLIC_BASE_URL: webAddress(""),
  // ffmpeg converts uploaded videos to TikTok's format (vertical 1080x1920, 30 fps) before posting. A full path, or
  // "ffmpeg" when it's on the PATH. Without it, TikTok gets the original file.
  FFMPEG_PATH: z.string().default("ffmpeg"),
  TIKTOK_CONVERT_VIDEO: bool(true),
  // The Caption Bot listens to uploaded videos (speech to text on this computer: ffmpeg 8+ with whisper.cpp; nothing is
  // sent to the cloud). Download the models once with: npm run whisper:model. Paths are relative to the project folder.
  WHISPER_ENABLED: bool(true),
  WHISPER_MODEL: z.string().default("server/models/ggml-small-q5_1.bin"),
  WHISPER_VAD_MODEL: z.string().default("server/models/ggml-silero-v5.1.2.bin"),
  // "auto" detects the language (English, Filipino/Tagalog, Taglish). Set e.g. "tl" or "en" to force one.
  WHISPER_LANGUAGE: z.string().default("auto"),
  MESSENGER_DRY_RUN: bool(true),

  SCHEDULER_ENABLED: bool(true),
  SCHEDULER_INTERVAL_SECONDS: z.coerce.number().min(5).default(30),
  ANALYTICS_SYNC_HOURS: z.coerce.number().min(0).default(6),
  // How often trends (including live Google trends) are rescanned automatically. 0 = only when someone presses "Scan now".
  TRENDS_AUTO_REFRESH_MINUTES: z.coerce.number().min(0).default(30),

  // Weekly performance digest: written every Monday from 8:00 AM Philippine time for last week.
  WEEKLY_DIGEST: bool(true),
  // Morning brief: written every day from 7:00 AM Philippine time (what's working, what's waiting, what to do next).
  MORNING_BRIEF: bool(true),

  // Email (the weekly digest as a PDF to managers, every Monday). Off until SMTP_HOST and MAIL_FROM are set; who gets
  // it, and whether it's sent at all, is chosen under Settings → Email reports. SMTP_SECURE: true for port 465 (TLS
  // from the start); leave it off for 587 (STARTTLS). EMAIL_DRY_RUN: emails are built and logged but not sent.
  SMTP_HOST: z.string().default(""),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? undefined : ["1", "true", "yes", "on"].includes(v.trim().toLowerCase()))),
  SMTP_USER: z.string().default(""),
  SMTP_PASS: z.string().default(""),
  MAIL_FROM: z.string().default(""),
  EMAIL_DRY_RUN: bool(false),

  NEWSAPI_KEY: z.string().default(""),
  NCBI_API_KEY: z.string().default(""),

  // On stop (redeploy), how long the API waits for a post that's being sent to finish before it quits anyway (the
  // post is then marked for checking). Keep it below the container's stop timeout (5 minutes in docker-compose.yml);
  // scripts/supervise.mjs force-stops 45 seconds after this.
  SHUTDOWN_WAIT_SECONDS: z.coerce.number().int().min(0).default(240),
});

// An empty value means "not set", for every setting: `KEY=` in .env and Docker Compose's ${KEY:-} both give "",
// and the defaults above only apply when a value is missing. (Every "" default above equals unset anyway.)
const given = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined && v.trim() !== ""));
const parsed = schema.safeParse(given);
if (!parsed.success) {
  console.error("\nThe configuration in .env is incomplete:\n");
  for (const issue of parsed.error.issues) console.error(`  - ${issue.path.join(".")}: ${issue.message}`);
  console.error("\nCopy .env.example to .env and fill it in.\n");
  process.exit(1);
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === "production";

/**
 * Production refuses to start with settings that are only safe on a developer's computer: they would send the
 * session cookie over plain HTTP, put every visitor in one rate-limit bucket behind the proxy, send OAuth and the
 * website form to localhost, or collect consent against a placeholder privacy policy.
 */
if (isProd) {
  const local = (u: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(u.trim());
  const problems: string[] = [];
  if (!env.COOKIE_SECURE) problems.push("COOKIE_SECURE must be true (the session cookie must only travel over HTTPS).");
  if (!env.TRUST_PROXY) problems.push("TRUST_PROXY must be true (or the number of proxies) behind the HTTPS proxy, or every visitor shares one rate limit and the logs show the proxy's address.");
  if (local(env.CLIENT_ORIGIN) || !env.CLIENT_ORIGIN.startsWith("https://")) problems.push("CLIENT_ORIGIN must be the app's https:// address, not localhost.");
  if (!env.PUBLIC_FORM_ORIGINS.length || env.PUBLIC_FORM_ORIGINS.some(local))
    problems.push("PUBLIC_FORM_ORIGINS must be set to your website's address(es), comma-separated, not localhost: the public inquiry form only works there.");
  if (env.PUBLIC_BASE_URL && (local(env.PUBLIC_BASE_URL) || !env.PUBLIC_BASE_URL.startsWith("https://"))) problems.push("PUBLIC_BASE_URL must be the app's public https:// address.");
  if (/example\.(com|org|net)/i.test(env.PRIVACY_POLICY_URL)) problems.push("PRIVACY_POLICY_URL is still the placeholder: set your real privacy policy.");
  else if (!/^https:\/\/[^\s/]+\.[^\s]+$/i.test(env.PRIVACY_POLICY_URL)) problems.push("PRIVACY_POLICY_URL must be your privacy policy's full https:// address.");
  if (problems.length) {
    console.error("\nRefusing to start in production with unsafe settings in .env:\n");
    for (const p of problems) console.error(`  - ${p}`);
    console.error("\nFix them, or run with NODE_ENV=development on a developer's computer.\n");
    process.exit(1);
  }
}
