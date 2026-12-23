import fs from "node:fs";
import path from "node:path";
import express from "express";
import helmet from "helmet";
import cors from "cors";
import cookieParser from "cookie-parser";
import { env, isProd } from "./config/env.js";
import { pool } from "./lib/db.js";
import { log, errMsg, LOG_DIR } from "./lib/logger.js";
import { notify, usersWithPerm } from "./services/notifications.js";
import { authenticate } from "./middleware/auth.js";
import { errorHandler } from "./middleware/error.js";
import { migrate } from "./db/migrate.js";
import { startJobs, stopJobs } from "./services/jobs.js";
import { stopPublisher } from "./services/publisher.js";
import { clearDeadRunsAtBoot } from "./services/bots.js";
import { authRouter } from "./routes/auth.js";
import { usersRouter } from "./routes/users.js";
import { dashboardRouter } from "./routes/dashboard.js";
import { trendsRouter } from "./routes/trends.js";
import { analyticsRouter } from "./routes/analytics.js";
import { studioRouter } from "./routes/studio.js";
import { postsRouter } from "./routes/posts.js";
import { campaignsRouter } from "./routes/campaigns.js";
import { scheduleRouter } from "./routes/schedule.js";
import { reportsRouter } from "./routes/reports.js";
import { briefsRouter } from "./routes/briefs.js";
import { logsRouter } from "./routes/logs.js";
import { leadsRouter } from "./routes/leads.js";
import { templatesRouter } from "./routes/templates.js";
import { settingsRouter } from "./routes/settings.js";
import { publicRouter } from "./routes/public.js";
import { metaWebhookRouter } from "./routes/webhooks.js";
import { botsRouter } from "./routes/bots.js";
import { notesRouter, notificationsRouter } from "./routes/notifications.js";
import { mediaRouter } from "./routes/media.js";
import { commentsRouter } from "./routes/comments.js";
import { editorRouter } from "./routes/editor.js";
import { statusRouter } from "./routes/status.js";
import { oauthCallbackRouter, platformsRouter, publicMediaRouter } from "./routes/platforms.js";
import { redirectRouter } from "./routes/redirect.js";

const app = express();
// The number of proxies in front of the app (TRUST_PROXY: true = 1, or e.g. 2 behind Cloudflare plus Coolify's proxy).
if (env.TRUST_PROXY) app.set("trust proxy", env.TRUST_PROXY);
app.disable("x-powered-by");
app.use(
  helmet({
    contentSecurityPolicy: isProd
      ? {
          directives: {
            "default-src": ["'self'"],
            "img-src": ["'self'", "data:", "https:"],
            "style-src": ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
            "font-src": ["'self'", "https://fonts.gstatic.com"],
            "connect-src": ["'self'"],
          },
        }
      : false,
  }),
);

// The public inquiry form may be shown inside your website (README: "Put the form on your website"), but only there:
// every other page keeps the clickjacking protection (no framing by other sites).
app.use((req, res, next) => {
  if (req.path === "/inquire" || req.path.startsWith("/inquire/")) {
    res.removeHeader("X-Frame-Options");
    const allowed = `frame-ancestors 'self' ${env.PUBLIC_FORM_ORIGINS.join(" ")}`;
    const csp = res.getHeader("Content-Security-Policy");
    res.setHeader("Content-Security-Policy", typeof csp === "string" && /frame-ancestors/.test(csp) ? csp.replace(/frame-ancestors[^;]*/, allowed) : typeof csp === "string" ? `${csp};${allowed}` : allowed);
  }
  next();
});

// Messenger webhook needs the raw body for signature checks, so it's mounted before the JSON parser.
app.use("/api/webhooks/meta", express.raw({ type: "*/*", limit: "1mb" }), metaWebhookRouter);

app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());

// Files Instagram/TikTok download when posting, and the sign-in callbacks: no sign-in, checked inside.
app.use("/api/public/media", publicMediaRouter);
// Tracked short links in published posts: no sign-in (people click them on Facebook, X, LinkedIn…).
app.use("/r", redirectRouter);
app.use("/api/oauth", oauthCallbackRouter);
app.use("/api/public", cors({ origin: env.PUBLIC_FORM_ORIGINS, methods: ["GET", "POST"] }), publicRouter);

app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, db: "up" });
  } catch {
    res.status(503).json({ ok: false, db: "down" });
  }
});

app.use("/api/auth", authRouter);

// Everything below requires a signed-in user.
app.use("/api", authenticate);
app.use("/api/status", statusRouter);
app.use("/api/dashboard", dashboardRouter);
app.use("/api/users", usersRouter);
app.use("/api/trends", trendsRouter);
app.use("/api/analytics", analyticsRouter);
app.use("/api/studio", studioRouter);
app.use("/api/posts", postsRouter);
app.use("/api/campaigns", campaignsRouter);
app.use("/api/schedule", scheduleRouter);
app.use("/api/reports", reportsRouter);
app.use("/api/briefs", briefsRouter);
app.use("/api/logs", logsRouter);
app.use("/api/leads", leadsRouter);
app.use("/api/comments", commentsRouter);
app.use("/api/templates", templatesRouter);
app.use("/api/settings", settingsRouter);
app.use("/api/platforms", platformsRouter);
app.use("/api/bots", botsRouter);
app.use("/api/notifications", notificationsRouter);
app.use("/api/notes", notesRouter);
app.use("/api/media", mediaRouter);
app.use("/api/editor", editorRouter);
app.use("/api", (_req, res) => {
  res.status(404).json({ error: "No such API endpoint." });
});

// In production the API also serves the built React app.
const clientDist = path.resolve(import.meta.dirname, "../../client/dist");
if (isProd && fs.existsSync(clientDist)) {
  app.use(express.static(clientDist, { index: false, maxAge: "1h" }));
  app.get("/{*splat}", (req, res) => {
    // A file that isn't there (e.g. a script from the previous version, asked for by a tab opened before a redeploy)
    // is a 404, not the app's page: the browser then sees the failure and the app reloads itself (client/src/main.tsx).
    if (req.path.startsWith("/assets/") || path.extname(req.path)) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    res.sendFile(path.join(clientDist, "index.html"), { headers: { "Cache-Control": "no-cache" } });
  });
}

app.use(errorHandler);

async function main() {
  // The database may still be starting (e.g. `npm run db:local` launched at the same time): wait up to 30 seconds.
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query("SELECT 1");
      break;
    } catch (err) {
      if (attempt >= 15) {
        log.error("Can't connect to PostgreSQL. Check DATABASE_URL in .env and that PostgreSQL is running (npm run db:local).", { error: errMsg(err) });
        process.exit(1);
      }
      if (attempt === 1) log.warn("Waiting for PostgreSQL to accept connections…", { error: errMsg(err) });
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  await migrate();
  // Bot runs a previous server process left behind can't still be running: free them so nobody waits 3 minutes.
  await clearDeadRunsAtBoot().catch(() => undefined);
  // On a restart the previous process can hold the port for a moment: try again for a while instead of dying.
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    let tries = 0;
    const attempt = () => {
      const s = app.listen(env.PORT, env.HOST, () => {
        log.info(`API listening on http://${env.HOST}:${env.PORT}`, { env: env.NODE_ENV });
        resolve(s);
      });
      s.once("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE" && ++tries < 20) {
          if (tries === 1) log.warn(`Port ${env.PORT} is busy; waiting for it to be free (another copy of the API may still be running)…`);
          setTimeout(attempt, 1500);
          return;
        }
        log.error(err.code === "EADDRINUSE" ? `Port ${env.PORT} is still in use. Stop the other copy of the API, or set PORT in .env.` : "The API couldn't start", {
          error: errMsg(err),
        });
        process.exit(1);
      });
    };
    attempt();
  });
  startJobs();
  void reportCrash().catch(() => undefined);
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    log.info("Shutting down");
    stopJobs(); // also cancels the one-off startup runs that haven't fired yet
    // The platform being sent to right now finishes first (its other platforms wait for the next start), so an upload
    // isn't cut off mid-send, for up to SHUTDOWN_WAIT_SECONDS (default 4 minutes, inside the container's stop timeout).
    const finished = await stopPublisher(env.SHUTDOWN_WAIT_SECONDS * 1000);
    if (!finished) log.warn("Stopped while a post was still being sent; it will be marked for checking");
    server.close(() => pool.end().then(() => process.exit(0)));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  // On Windows a signal can't be delivered to a child process (it would be killed outright), so the supervisor asks
  // over its IPC channel instead (scripts/supervise.mjs).
  process.on("message", (m) => {
    if (m && typeof m === "object" && (m as { type?: string }).type === "shutdown") void shutdown();
  });
}

/** After a crash and restart (scripts/supervise.mjs left a note): tell the administrators, once. */
async function reportCrash() {
  const file = path.join(LOG_DIR, ".crashed");
  let note: { at?: string; reason?: string } | null = null;
  try {
    note = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.rmSync(file, { force: true });
  } catch {
    return;
  }
  log.error("The API was restarted after stopping unexpectedly", { at: note?.at, reason: note?.reason });
  await notify(await usersWithPerm("settings.manage"), {
    kind: "system.crash",
    level: "bad",
    title: "The app stopped unexpectedly and restarted",
    body: `At ${note?.at ?? "an unknown time"} (${note?.reason ?? "no reason given"}). Check the log in ${LOG_DIR} and the publish log for any post that was being sent.`,
    link: "/logs/publishing",
  });
}

process.on("unhandledRejection", (err) => log.error("Unhandled promise rejection", { error: errMsg(err) }));
// A crash is always logged (never a silent stop). The process then exits, because its state can't be trusted;
// `npm start` restarts it (scripts/supervise.mjs) and in development tsx restarts it on the next save.
process.on("uncaughtException", (err) => {
  log.error("The API crashed", { error: errMsg(err), stack: (err as Error)?.stack?.split("\n").slice(0, 6).join(" | ") });
  setTimeout(() => process.exit(1), 200).unref();
});

void main();
