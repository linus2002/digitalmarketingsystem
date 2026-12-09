import { log } from "../../lib/logger.js";
import { freshToken, http, n, PlatformError, type Connector, type Creds, type Ctx, type PostStats } from "./core.js";

// YouTube Data API v3. Sign-in with Google (OAuth) gives a refresh token, so the connection keeps working.
// Until Google verifies the app, videos uploaded through the API are locked to private.

const errorOf = (b: unknown) => {
  const d = b as { error?: { message?: string } | string; error_description?: string };
  return typeof d?.error === "object" ? d.error.message : (d?.error_description ?? (typeof d?.error === "string" ? d.error : undefined));
};

async function refresh(c: Creds) {
  const r = await http<{ access_token: string; expires_in: number }>("https://oauth2.googleapis.com/token", {
    form: { client_id: c.clientId, client_secret: c.clientSecret, refresh_token: c.refreshToken, grant_type: "refresh_token" },
    who: "Google",
    errorOf,
  }).catch((e) => {
    // A failed refresh never posts anything, so it's fine to try again later.
    if (e instanceof PlatformError) throw new PlatformError(e.message.replace(/ It may have been posted.*$/, ""), e.transient || e.uncertain, false, e.raw);
    throw e;
  });
  return r.data;
}
const token = (ctx: Ctx) => freshToken(ctx, () => refresh(ctx.creds));

// ---------------------------------------------------------------- comments (Comments inbox)

const YT = "https://www.googleapis.com/youtube/v3";
const scopeHint = (e: unknown) =>
  e instanceof PlatformError && /insufficient|permission|scope/i.test(e.message)
    ? new PlatformError("YouTube needs permission to read and answer comments: press Connect again in Settings → Social accounts → YouTube.")
    : e;

export interface YoutubeComment {
  id: string;
  videoId: string;
  parentId: string | null;
  authorId: string | null;
  authorName: string | null;
  text: string;
  at: string;
}

/** The newest comments (and replies) on the channel's videos, newest first. 1 unit of the daily quota per page. */
export async function youtubeComments(ctx: Ctx): Promise<YoutubeComment[]> {
  const t = await token(ctx);
  const auth = { Authorization: `Bearer ${t}` };
  try {
    const ch = await http<{ items?: { id: string }[] }>(`${YT}/channels?part=id&mine=true`, { headers: auth, who: "YouTube", errorOf });
    const channelId = ch.data.items?.[0]?.id;
    if (!channelId) return [];
    type Snip = { authorChannelId?: { value?: string }; authorDisplayName?: string; textOriginal?: string; textDisplay?: string; publishedAt?: string; videoId?: string; parentId?: string };
    const r = await http<{ items?: { snippet?: { videoId?: string; topLevelComment?: { id: string; snippet?: Snip } }; replies?: { comments?: { id: string; snippet?: Snip }[] } }[] }>(
      `${YT}/commentThreads?part=snippet,replies&allThreadsRelatedToChannelId=${channelId}&maxResults=50&order=time&textFormat=plainText`,
      { headers: auth, who: "YouTube", errorOf },
    );
    const out: YoutubeComment[] = [];
    const add = (id: string, s: Snip | undefined, videoId: string, parentId: string | null) => {
      if (!s) return;
      out.push({
        id,
        videoId,
        parentId,
        authorId: s.authorChannelId?.value ?? null,
        authorName: s.authorDisplayName ?? null,
        text: s.textOriginal ?? s.textDisplay ?? "",
        at: s.publishedAt ?? new Date().toISOString(),
      });
    };
    for (const th of r.data.items ?? []) {
      const top = th.snippet?.topLevelComment;
      const videoId = th.snippet?.videoId ?? top?.snippet?.videoId ?? "";
      if (!top) continue;
      add(top.id, top.snippet, videoId, null);
      for (const rep of th.replies?.comments ?? []) add(rep.id, rep.snippet, videoId, top.id);
    }
    return out;
  } catch (e) {
    throw scopeHint(e);
  }
}

/** The channel's own id, so our own replies aren't put in the inbox. */
export async function youtubeChannelId(ctx: Ctx): Promise<string | null> {
  const t = await token(ctx);
  const ch = await http<{ items?: { id: string }[] }>(`${YT}/channels?part=id&mine=true`, { headers: { Authorization: `Bearer ${t}` }, who: "YouTube", errorOf });
  return ch.data.items?.[0]?.id ?? null;
}

/** Answers under a comment (replies always go under the thread's top comment). */
export async function youtubeReply(ctx: Ctx, parentId: string, text: string) {
  const t = await token(ctx);
  await http(`${YT}/comments?part=snippet`, {
    method: "POST",
    headers: { Authorization: `Bearer ${t}` },
    json: { snippet: { parentId, textOriginal: text.slice(0, 10000) } },
    who: "YouTube",
    errorOf,
  }).catch((e) => {
    throw scopeHint(e);
  });
}

/** Holds a comment for review: it disappears from the video until approved in YouTube Studio. */
export async function youtubeHide(ctx: Ctx, commentId: string) {
  const t = await token(ctx);
  await http(`${YT}/comments/setModerationStatus?id=${encodeURIComponent(commentId)}&moderationStatus=heldForReview`, {
    method: "POST",
    headers: { Authorization: `Bearer ${t}` },
    who: "YouTube",
    errorOf,
  }).catch((e) => {
    throw scopeHint(e);
  });
}

export const youtube: Connector = {
  id: "youtube",
  label: "YouTube",
  fields: [
    { key: "clientId", label: "OAuth client ID" },
    { key: "clientSecret", label: "OAuth client secret", secret: true },
    {
      key: "privacy",
      label: "New videos are",
      optional: true,
      options: [
        { value: "public", label: "Public" },
        { value: "unlisted", label: "Unlisted" },
        { value: "private", label: "Private" },
      ],
    },
  ],
  setupHelp:
    "In Google Cloud Console, turn on the YouTube Data API v3 and create an OAuth client (type: Web application) with the redirect address shown below. Save the client ID and secret, then press Connect and sign in with the channel's Google account. Until Google verifies the app, uploaded videos stay private.",
  oauth: {
    authorizeUrl(c, redirectUri, state) {
      const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      u.search = new URLSearchParams({
        client_id: c.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        // force-ssl: reading and answering comments (the Comments inbox).
        scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.force-ssl",
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "true",
        state,
      }).toString();
      return u.toString();
    },
    async exchange(c, code, redirectUri) {
      const r = await http<{ access_token: string; refresh_token?: string; expires_in: number }>("https://oauth2.googleapis.com/token", {
        form: { code, client_id: c.clientId, client_secret: c.clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" },
        who: "Google",
        errorOf,
      });
      return {
        accessToken: r.data.access_token,
        expiresAt: String(Date.now() + r.data.expires_in * 1000),
        ...(r.data.refresh_token ? { refreshToken: r.data.refresh_token } : {}),
      };
    },
  },
  configured: (c) => !!(c.clientId && c.clientSecret && c.refreshToken),
  async check(ctx) {
    const t = await token(ctx);
    const r = await http<{ items?: { snippet: { title: string } }[] }>("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
      headers: { Authorization: `Bearer ${t}` },
      who: "YouTube",
      errorOf,
    });
    const ch = r.data.items?.[0];
    if (!ch) throw new PlatformError("This Google account has no YouTube channel.");
    return ch.snippet.title;
  },
  async publish(ctx, input) {
    const m = input.media;
    if (m?.kind !== "video") throw new PlatformError("YouTube needs a video.");
    const t = await token(ctx);
    const data = await m.read();
    const clean = (s: string) => s.replace(/[<>]/g, "");
    const meta = {
      snippet: {
        title: clean(input.title).slice(0, 100) || "Video",
        description: clean(input.text).slice(0, 5000),
        tags: input.hashtags.map((h) => h.replace(/^#/, "")).filter(Boolean).slice(0, 15),
        categoryId: "22",
      },
      status: { privacyStatus: ctx.creds.privacy || "public", selfDeclaredMadeForKids: false },
    };
    // Resumable upload: first ask for an upload address (nothing is posted yet), then send the file.
    const start = await http("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
      method: "POST",
      headers: { Authorization: `Bearer ${t}`, "X-Upload-Content-Length": String(data.length), "X-Upload-Content-Type": m.mime },
      json: meta,
      who: "YouTube",
      errorOf,
    }).catch((e) => {
      if (e instanceof PlatformError && e.uncertain) throw new PlatformError(e.message.replace(/ It may have been posted.*$/, ""), true, false, e.raw);
      throw e;
    });
    const location = start.headers.get("location");
    if (!location) throw new PlatformError("YouTube didn't give an upload address.", true);
    const r = await http<{ id: string }>(location, {
      method: "PUT",
      headers: { Authorization: `Bearer ${t}`, "Content-Type": m.mime },
      raw: data,
      timeoutMs: 15 * 60_000,
      who: "YouTube",
      errorOf,
    });
    // The video is posted at this point: a cover that fails (e.g. the channel isn't verified for custom
    // thumbnails) is noted, never thrown, so the post isn't sent again.
    let cover: string | undefined;
    if (m.cover) {
      try {
        await http(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(r.data.id)}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${t}`, "Content-Type": "image/jpeg" },
          raw: await m.cover.jpeg(),
          timeoutMs: 120_000,
          who: "YouTube",
          errorOf,
        });
        cover = "set";
      } catch (err) {
        cover = `not set: ${(err as Error).message}`;
        log.warn("YouTube cover wasn't set", { videoId: r.data.id, error: (err as Error).message });
      }
    }
    return { id: r.data.id, url: `https://www.youtube.com/watch?v=${r.data.id}`, raw: cover ? { ...r.data, cover } : r.data };
  },
  async stats(ctx, ids) {
    const t = await token(ctx);
    const out = new Map<string, PostStats>();
    // 50 videos per request, 1 unit of the daily quota each.
    for (let i = 0; i < ids.length; i += 50) {
      const u = new URL("https://www.googleapis.com/youtube/v3/videos");
      u.search = new URLSearchParams({ part: "statistics", id: ids.slice(i, i + 50).join(","), maxResults: "50" }).toString();
      const r = await http<{ items?: { id: string; statistics?: Record<string, string> }[] }>(u.toString(), {
        headers: { Authorization: `Bearer ${t}` },
        who: "YouTube",
        errorOf,
      });
      for (const it of r.data.items ?? []) {
        const s = it.statistics ?? {};
        out.set(it.id, { views: n(s.viewCount), likes: n(s.likeCount), comments: n(s.commentCount) });
      }
    }
    return out;
  },
};
