import { freshToken, http, n, PlatformError, sleep, type Connector, type Creds, type Ctx, type PostStats } from "./core.js";

// TikTok Content Posting API (direct post). Sign-in with TikTok (OAuth) gives the tokens.
// Until TikTok audits the app, posts can only be private ("Only me").

const API = "https://open.tiktokapis.com/v2";
const errorOf = (b: unknown) => {
  const d = b as { error?: { code?: string; message?: string } | string; error_description?: string };
  return typeof d?.error === "object" ? d.error.message || d.error.code : (d?.error_description ?? (typeof d?.error === "string" ? d.error : undefined));
};

/** TikTok answers 200 with error.code != "ok" for many failures. */
function ok<T extends { error?: { code?: string; message?: string } }>(d: T, what: string): T {
  if (d.error && d.error.code && d.error.code !== "ok") {
    const transient = d.error.code === "rate_limit_exceeded";
    throw new PlatformError(`TikTok couldn't ${what}: ${d.error.message || d.error.code}`, transient, false, d);
  }
  return d;
}

async function refresh(c: Creds) {
  const r = await http<{ access_token: string; expires_in: number; refresh_token?: string; error?: string; error_description?: string }>(`${API}/oauth/token/`, {
    form: { client_key: c.clientKey, client_secret: c.clientSecret, grant_type: "refresh_token", refresh_token: c.refreshToken },
    who: "TikTok",
    errorOf,
    // Refreshing the sign-in posts nothing: a timeout or 5xx here is just worth trying again.
    notPublic: true,
  });
  if (!r.data.access_token) throw new PlatformError(`TikTok sign-in expired: ${r.data.error_description ?? r.data.error ?? "reconnect in Settings → Social accounts"}`);
  return r.data;
}
const token = (ctx: Ctx) => freshToken(ctx, () => refresh(ctx.creds));

type Media = NonNullable<Parameters<Connector["publish"]>[1]["media"]>;

/** The video file as TikTok wants it, and how to cut it into upload pieces. */
async function videoFile(m: Media) {
  // Uploaded videos go as the TikTok-format copy (vertical, 30 fps); links, or when ffmpeg can't, as they are.
  const converted = m.tiktokReady ? await m.tiktokReady() : null;
  const data = converted ?? (await m.read());
  const size = data.length;
  // One piece up to 64 MB; otherwise 10 MB pieces with the remainder added to the last one.
  const chunk = size <= 64 * 1024 * 1024 ? size : 10 * 1024 * 1024;
  return { data, mime: converted ? "video/mp4" : m.mime, size, chunk, count: size <= chunk ? 1 : Math.floor(size / chunk) };
}

async function uploadPieces(url: string, f: Awaited<ReturnType<typeof videoFile>>) {
  for (let i = 0; i < f.count; i++) {
    const from = i * f.chunk;
    const to = i === f.count - 1 ? f.size - 1 : from + f.chunk - 1;
    await http(url, {
      method: "PUT",
      headers: { "Content-Type": f.mime, "Content-Range": `bytes ${from}-${to}/${f.size}` },
      raw: f.data.subarray(from, to + 1),
      timeoutMs: 10 * 60_000,
      who: "TikTok",
      // Only the last piece completes the upload (and can start publishing); the ones before it make nothing public.
      notPublic: i < f.count - 1,
    });
  }
}

/**
 * "Send to TikTok drafts": the video goes to the account's TikTok inbox, and someone finishes the post in the app
 * (caption, sound, who can see it). Allowed before TikTok audits the app, so posts can be public.
 */
async function sendToInbox(t: string, m: Media) {
  const f = await videoFile(m);
  const init = ok(
    (
      await http<{ data?: { publish_id: string; upload_url: string }; error?: { code?: string; message?: string } }>(`${API}/post/publish/inbox/video/init/`, {
        method: "POST",
        headers: auth(t),
        json: { source_info: { source: "FILE_UPLOAD", video_size: f.size, chunk_size: f.chunk, total_chunk_count: f.count } },
        who: "TikTok",
        errorOf,
        // Starting an upload makes nothing public.
        notPublic: true,
      })
    ).data,
    "start the upload",
  );
  const { publish_id, upload_url } = init.data!;
  await uploadPieces(upload_url, f);
  const deadline = Date.now() + 2 * 60_000;
  for (;;) {
    await sleep(5_000);
    const s = await http<{ data?: { status?: string; fail_reason?: string } }>(`${API}/post/publish/status/fetch/`, {
      method: "POST",
      headers: auth(t),
      json: { publish_id },
      who: "TikTok",
      errorOf,
    }).catch(() => null);
    const st = s?.data.data;
    if (st?.status === "FAILED") throw new PlatformError(`TikTok couldn't take the video: ${st.fail_reason ?? "unknown reason"}`);
    if (st?.status === "SEND_TO_USER_INBOX" || st?.status === "PUBLISH_COMPLETE" || Date.now() > deadline)
      return {
        id: publish_id,
        url: null,
        raw: { status: st?.status ?? "PROCESSING", note: "Sent to the TikTok app's inbox: open TikTok on the phone to add the caption and post it." },
      };
  }
}
const auth = (t: string) => ({ Authorization: `Bearer ${t}`, "Content-Type": "application/json; charset=UTF-8" });

export const tiktok: Connector = {
  id: "tiktok",
  label: "TikTok",
  fields: [
    { key: "clientKey", label: "Client key" },
    { key: "clientSecret", label: "Client secret", secret: true },
    {
      key: "mode",
      label: "How videos go to TikTok",
      optional: true,
      help: "Drafts: the video lands in the TikTok app's inbox and you post it from your phone (add a sound, choose who sees it). Works before TikTok audits the app, and posts can be public.",
      options: [
        { value: "direct", label: "Post directly" },
        { value: "inbox", label: "Send to TikTok drafts (finish in the app)" },
      ],
    },
    {
      key: "privacy",
      label: "Who can see new videos",
      optional: true,
      options: [
        { value: "PUBLIC_TO_EVERYONE", label: "Everyone" },
        { value: "FOLLOWER_OF_CREATOR", label: "Followers" },
        { value: "MUTUAL_FOLLOW_FRIENDS", label: "Friends" },
        { value: "SELF_ONLY", label: "Only me" },
      ],
    },
  ],
  setupHelp:
    "In the TikTok for Developers portal, create an app with Login Kit and the Content Posting API (Direct Post), scopes user.info.basic, video.upload, video.publish and video.list, and add the redirect address shown below. Save the client key and secret, then press Connect. Until TikTok audits the app, direct posts are private (Only me); choose 'Send to TikTok drafts' to post publicly from the TikTok app instead.",
  oauth: {
    authorizeUrl(c, redirectUri, state) {
      const u = new URL("https://www.tiktok.com/v2/auth/authorize/");
      u.search = new URLSearchParams({ client_key: c.clientKey, scope: "user.info.basic,video.upload,video.publish,video.list", response_type: "code", redirect_uri: redirectUri, state }).toString();
      return u.toString();
    },
    async exchange(c, code, redirectUri) {
      const r = await http<{ access_token?: string; refresh_token?: string; expires_in?: number; open_id?: string; error_description?: string }>(`${API}/oauth/token/`, {
        form: { client_key: c.clientKey, client_secret: c.clientSecret, code, grant_type: "authorization_code", redirect_uri: redirectUri },
        who: "TikTok",
        errorOf,
      });
      if (!r.data.access_token) throw new PlatformError(`TikTok sign-in failed: ${r.data.error_description ?? "no token returned"}`);
      return {
        accessToken: r.data.access_token,
        refreshToken: r.data.refresh_token ?? "",
        expiresAt: String(Date.now() + (r.data.expires_in ?? 86_400) * 1000),
        openId: r.data.open_id ?? "",
      };
    },
  },
  configured: (c) => !!(c.clientKey && c.clientSecret && c.accessToken),
  async check(ctx) {
    const t = await token(ctx);
    const r = await http<{ data?: { user?: { display_name?: string } }; error?: { code?: string; message?: string } }>(`${API}/user/info/?fields=display_name`, {
      headers: { Authorization: `Bearer ${t}` },
      who: "TikTok",
      errorOf,
    });
    return ok(r.data, "read the account").data?.user?.display_name ?? "TikTok account";
  },
  async publish(ctx, input) {
    const m = input.media;
    if (m?.kind !== "video") throw new PlatformError("TikTok needs a video.");
    const t = await token(ctx);
    if (ctx.creds.mode === "inbox") return sendToInbox(t, m);

    // Which audiences this account may post to right now (unaudited apps: only "Only me").
    const info = ok(
      (
        await http<{ data?: { privacy_level_options?: string[] }; error?: { code?: string; message?: string } }>(`${API}/post/publish/creator_info/query/`, {
          method: "POST",
          headers: auth(t),
          json: {},
          who: "TikTok",
          errorOf,
        }).catch((e) => {
          if (e instanceof PlatformError && e.uncertain) throw new PlatformError(e.message.replace(/ It may have been posted.*$/, ""), true);
          throw e;
        })
      ).data,
      "check the account",
    );
    const options = info.data?.privacy_level_options ?? ["SELF_ONLY"];
    const wanted = ctx.creds.privacy || "PUBLIC_TO_EVERYONE";
    const privacy = options.includes(wanted) ? wanted : options.includes("SELF_ONLY") ? "SELF_ONLY" : options[0];

    const f = await videoFile(m);
    const init = ok(
      (
        await http<{ data?: { publish_id: string; upload_url: string }; error?: { code?: string; message?: string } }>(`${API}/post/publish/video/init/`, {
          method: "POST",
          headers: auth(t),
          json: {
            post_info: {
              title: input.text.slice(0, 2200),
              privacy_level: privacy,
              disable_comment: false,
              disable_duet: false,
              disable_stitch: false,
              // TikTok can only use a frame of the video as its cover: the frame the Thumbnail Bot picked.
              ...(m.cover?.timeMs != null ? { video_cover_timestamp_ms: m.cover.timeMs } : {}),
            },
            source_info: { source: "FILE_UPLOAD", video_size: f.size, chunk_size: f.chunk, total_chunk_count: f.count },
          },
          who: "TikTok",
          errorOf,
          // Starting the upload makes nothing public (the video only goes out once all of it has arrived).
          notPublic: true,
        })
      ).data,
      "start the upload",
    );
    const { publish_id, upload_url } = init.data!;
    await uploadPieces(upload_url, f);
    // TikTok processes and posts it. Wait a while for the final id; if it's still going, it will finish on its own.
    const deadline = Date.now() + 3 * 60_000;
    for (;;) {
      await sleep(6_000);
      const s = await http<{ data?: { status?: string; fail_reason?: string; publicaly_available_post_id?: (string | number)[] }; error?: { code?: string; message?: string } }>(
        `${API}/post/publish/status/fetch/`,
        { method: "POST", headers: auth(t), json: { publish_id }, who: "TikTok", errorOf },
      ).catch(() => null);
      const st = s?.data.data;
      if (st?.status === "FAILED") throw new PlatformError(`TikTok couldn't post the video: ${st.fail_reason ?? "unknown reason"}`);
      if (st?.status === "PUBLISH_COMPLETE") {
        const id = st.publicaly_available_post_id?.[0];
        return { id: String(id ?? publish_id), url: id ? `https://www.tiktok.com/video/${id}` : null, raw: st };
      }
      if (Date.now() > deadline) return { id: publish_id, url: null, raw: { status: st?.status ?? "PROCESSING", note: "Still processing on TikTok" } };
    }
  },
  async stats(ctx, ids) {
    const t = await token(ctx);
    const out = new Map<string, PostStats>();
    // A post saved with the upload's publish id ("v_pub_..." — it was private, or still processing) gets its video id
    // once it's public: ask TikTok for it again.
    const videoOf = new Map<string, string>();
    for (const id of ids) {
      if (/^\d+$/.test(id)) videoOf.set(id, id);
      else if (id.startsWith("v_pub")) {
        const s = await http<{ data?: { publicaly_available_post_id?: (string | number)[] } }>(`${API}/post/publish/status/fetch/`, {
          method: "POST",
          headers: auth(t),
          json: { publish_id: id },
          who: "TikTok",
          errorOf,
        }).catch(() => null);
        const vid = s?.data.data?.publicaly_available_post_id?.[0];
        if (vid != null) videoOf.set(String(vid), id);
      }
    }
    const videoIds = [...videoOf.keys()];
    for (let i = 0; i < videoIds.length; i += 20) {
      const r = await http<{ data?: { videos?: Record<string, unknown>[] }; error?: { code?: string; message?: string } }>(
        `${API}/video/query/?fields=id,view_count,like_count,comment_count,share_count`,
        { method: "POST", headers: auth(t), json: { filters: { video_ids: videoIds.slice(i, i + 20) } }, who: "TikTok", errorOf },
      );
      if (r.data.error?.code === "scope_not_authorized")
        throw new PlatformError("TikTok needs permission to read video numbers: add the video.list scope to the app, then press Connect again.");
      for (const v of ok(r.data, "read video numbers").data?.videos ?? []) {
        out.set(videoOf.get(String(v.id)) ?? String(v.id), { views: n(v.view_count), likes: n(v.like_count), comments: n(v.comment_count), shares: n(v.share_count) });
      }
    }
    return out;
  },
};
