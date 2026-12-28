import { queueTranscript } from "./transcribe.js";
import { env } from "../config/env.js";
import { errMsg, log } from "../lib/logger.js";
import { getMetaPage, getSetting } from "../lib/settings.js";
import { exclusiveSync, syncAnalytics } from "./analyticsSync.js";
import { syncPlatformStats } from "./platformStats.js";
import { publishDuePosts } from "./publisher.js";
import { reviewTeamPosts } from "./teamReview.js";
import { runRetention } from "./retention.js";
import { warmUp } from "./ai.js";
import { syncComments } from "./comments.js";
import { maybeWeeklyDigest } from "./digest.js";
import { maybeEmailDigest } from "./digestEmail.js";
import { maybeMorningBrief } from "./brief.js";
import { schedulingTick } from "./schedule.js";
import { processWebhookInbox } from "../routes/webhooks.js";
import { isRefreshing, isSummarising, refreshTrends } from "./trends.js";
import { one, q } from "../lib/db.js";
import { assignWaitingInquiries } from "./leads.js";

const timers: NodeJS.Timeout[] = [];
// One-off startup runs, kept so stopJobs can cancel them if the app shuts down early.
const startupTimers: NodeJS.Timeout[] = [];
const later = (fn: () => unknown, ms: number) => {
  const t = setTimeout(() => {
    const i = startupTimers.indexOf(t);
    if (i >= 0) startupTimers.splice(i, 1);
    fn();
  }, ms);
  startupTimers.push(t);
};

async function maybeSyncAnalytics() {
  if (!env.ANALYTICS_SYNC_HOURS) return;
  const due = async (key: string) => {
    const last = await getSetting<{ at?: string } | null>(key, null);
    return !last?.at || Date.now() - new Date(last.at).getTime() >= env.ANALYTICS_SYNC_HOURS * 3_600_000;
  };
  const page = await getMetaPage();
  // Never alongside a sync someone started with the button.
  await exclusiveSync(async () => {
    if (page.token && (await due("meta.lastSync"))) await syncAnalytics();
    // Every other platform's post numbers (after Facebook's, which they reuse).
    if (await due("stats.lastSync")) await syncPlatformStats();
  });
}

/**
 * A reply left in "sending" means the server stopped while it was being sent. It goes back to the review queue with a
 * note, so a person checks Messenger (it may have arrived) before sending it again; it's never re-sent on its own.
 */
async function releaseStuckReplies() {
  const rows = await q(
    `UPDATE lead_messages SET status='pending_review', reviewed_by=NULL, reviewed_at=NULL,
       error='Sending was interrupted. Check the conversation in Messenger before sending it again; it may have arrived.'
     WHERE status='sending' AND reviewed_at < now() - interval '5 minutes' RETURNING id`,
  );
  if (rows.length) log.warn("Replies stuck in sending were returned to the review queue", { count: rows.length });
}

/** New comments on recent posts, every 10 minutes (also catches what the webhook missed, or all of it without one). */
async function maybeSyncComments() {
  const page = await getMetaPage();
  if (!page.pageId || !page.token) return;
  await syncComments();
}

async function maybeRunRetention() {
  const last = await getSetting<{ at?: string } | null>("retention.lastRun", null);
  if (last?.at && Date.now() - new Date(last.at).getTime() < 24 * 3_600_000) return;
  await runRetention();
}

async function maybeRefreshTrends() {
  if (!env.TRENDS_AUTO_REFRESH_MINUTES || isSummarising() || isRefreshing()) return;
  const last = await one<{ created_at: Date }>("SELECT created_at FROM trend_snapshots ORDER BY created_at DESC LIMIT 1");
  if (last && Date.now() - new Date(last.created_at).getTime() < env.TRENDS_AUTO_REFRESH_MINUTES * 60_000) return;
  await refreshTrends(null, { useAi: true });
  // Automatic scans add up: keep 30 days of history.
  await q("DELETE FROM trend_snapshots WHERE created_at < now() - interval '30 days'");
}

export function startJobs() {
  if (!env.SCHEDULER_ENABLED) {
    log.info("Background jobs are off (SCHEDULER_ENABLED=false)");
    return;
  }
  // Videos with subtitles on that were still being listened to when the server stopped: listened to again (the queue
  // lives in memory, so a restart would otherwise leave them waiting for nothing).
  void q("SELECT id FROM media WHERE kind='video' AND subtitles_on AND subtitles IS NULL AND transcribed_at IS NULL AND transcript_error IS NULL")
    .then((rows) => rows.forEach((r) => queueTranscript(r.id as number)))
    .catch((err) => log.warn("Couldn't restart listening to videos", { error: errMsg(err) }));
  const safe = (name: string, fn: () => Promise<unknown>) => () => fn().catch((err) => log.error(`${name} failed`, { error: errMsg(err) }));
  timers.push(setInterval(safe("publisher", publishDuePosts), env.SCHEDULER_INTERVAL_SECONDS * 1000));
  // The Editor and Checker Bots look at new or changed team posts.
  timers.push(setInterval(safe("team post checks", reviewTeamPosts), 15_000));
  timers.push(setInterval(safe("analytics", maybeSyncAnalytics), 15 * 60_000));
  timers.push(setInterval(safe("retention", maybeRunRetention), 60 * 60_000));
  timers.push(setInterval(safe("weekly digest", maybeWeeklyDigest), 15 * 60_000));
  later(safe("weekly digest", maybeWeeklyDigest), 60_000);
  // The digest by email to the chosen managers, once it's written (Settings → Email reports).
  timers.push(setInterval(safe("digest email", maybeEmailDigest), 5 * 60_000));
  later(safe("digest email", maybeEmailDigest), 90_000);
  timers.push(setInterval(safe("morning brief", maybeMorningBrief), 5 * 60_000));
  later(safe("morning brief", maybeMorningBrief), 75_000);
  later(safe("publisher", publishDuePosts), 3000);
  // Recurring series, approval deadlines, expiring posts and reminders before awareness dates.
  timers.push(setInterval(safe("scheduling", schedulingTick), 5 * 60_000));
  later(safe("scheduling", schedulingTick), 45_000);
  later(safe("retention", maybeRunRetention), 20_000);
  timers.push(setInterval(safe("comments", maybeSyncComments), 10 * 60_000));
  later(safe("comments", maybeSyncComments), 40_000);
  timers.push(setInterval(safe("stuck replies", releaseStuckReplies), 5 * 60_000));
  // Website and staff-entered inquiries that never got an owner (a restart, or nobody active at the time).
  timers.push(setInterval(safe("inquiry assignment", assignWaitingInquiries), 5 * 60_000));
  // Messenger and comment deliveries the server didn't finish (it restarted mid-way): handled again.
  timers.push(setInterval(safe("webhook inbox", processWebhookInbox), 60_000));
  later(safe("stuck replies", releaseStuckReplies), 25_000);
  later(safe("team post checks", reviewTeamPosts), 8000);
  if (env.TRENDS_AUTO_REFRESH_MINUTES) {
    timers.push(setInterval(safe("trends", maybeRefreshTrends), 60_000));
    later(safe("trends", maybeRefreshTrends), 30_000);
  }
  // Load the local AI model in the background so the first generation doesn't wait for it.
  later(safe("ai warm-up", warmUp), 5_000);
  log.info("Background jobs started", { publishEverySeconds: env.SCHEDULER_INTERVAL_SECONDS, dryRun: env.PUBLISH_DRY_RUN, trendsEveryMinutes: env.TRENDS_AUTO_REFRESH_MINUTES });
}

export function stopJobs() {
  timers.forEach(clearInterval);
  timers.length = 0;
  startupTimers.forEach(clearTimeout);
  startupTimers.length = 0;
}
