import { q } from "../lib/db.js";
import { errMsg, log } from "../lib/logger.js";
import { setSetting } from "../lib/settings.js";
import { CONNECTORS, ctxFor, getCreds, PLATFORM_IDS, PLATFORM_LABEL, type PlatformId } from "./platforms/index.js";

// Numbers for posts on every platform: each connector reads its own platform's figures for what we posted there
// (YouTube views, TikTok plays, Instagram reach, ...), stored in post_stats. Runs with the analytics sync.

/** Posts older than this aren't refreshed (their numbers barely change, and it saves the platforms' quotas). */
const DAYS = 90;

export interface PlatformSyncResult {
  platform: PlatformId;
  label: string;
  /** Posted items checked. */
  items: number;
  /** Items the platform returned numbers for. */
  updated: number;
  error?: string;
}

export async function syncPlatformStats(): Promise<PlatformSyncResult[]> {
  const targets = await q<{ id: number; platform: PlatformId; external_id: string }>(
    `SELECT t.id, t.platform, t.external_id FROM post_targets t
     WHERE t.status='published' AND t.external_id IS NOT NULL AND t.external_id NOT LIKE 'dryrun_%'
       AND COALESCE(t.published_at, t.updated_at) >= now() - ($1 || ' days')::interval`,
    [String(DAYS)],
  );
  const results: PlatformSyncResult[] = [];
  for (const platform of PLATFORM_IDS) {
    const mine = targets.filter((t) => t.platform === platform);
    const connector = CONNECTORS[platform];
    if (!mine.length || !connector.stats) continue;
    const res: PlatformSyncResult = { platform, label: PLATFORM_LABEL[platform], items: mine.length, updated: 0 };
    try {
      const creds = await getCreds(platform);
      const stats = await connector.stats(ctxFor(platform, creds), [...new Set(mine.map((t) => t.external_id))]);
      for (const t of mine) {
        const s = stats.get(t.external_id);
        if (!s) continue;
        // A figure the platform left out this time keeps its last known value (not wiped to empty).
        await q(
          `INSERT INTO post_stats (target_id, platform, views, reach, likes, comments, shares, saves, clicks, fetched_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
           ON CONFLICT (target_id) DO UPDATE SET views=COALESCE(EXCLUDED.views, post_stats.views), reach=COALESCE(EXCLUDED.reach, post_stats.reach),
             likes=COALESCE(EXCLUDED.likes, post_stats.likes), comments=COALESCE(EXCLUDED.comments, post_stats.comments),
             shares=COALESCE(EXCLUDED.shares, post_stats.shares), saves=COALESCE(EXCLUDED.saves, post_stats.saves),
             clicks=COALESCE(EXCLUDED.clicks, post_stats.clicks), fetched_at=now()`,
          [t.id, platform, s.views ?? null, s.reach ?? null, s.likes ?? null, s.comments ?? null, s.shares ?? null, s.saves ?? null, s.clicks ?? null],
        );
        res.updated++;
      }
    } catch (err) {
      res.error = errMsg(err).slice(0, 300);
      log.warn("Couldn't read post numbers", { platform, error: res.error });
    }
    results.push(res);
  }
  await setSetting("stats.lastSync", { at: new Date().toISOString(), results }, null);
  return results;
}
