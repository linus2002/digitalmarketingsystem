import { getMetaPage } from "../../lib/settings.js";
import { checkConnection, graph, MetaError, publishToPage } from "../meta.js";
import { errMsg } from "../../lib/logger.js";
import { q } from "../../lib/db.js";
import { n, PlatformError, publicMediaUrl, sleep, type Connector, type PostStats } from "./core.js";

// Facebook keeps its own section in Settings (Facebook connection); this wraps it as a connector.
export const facebook: Connector = {
  id: "facebook",
  label: "Facebook",
  fields: [],
  setupHelp: "Set up in Settings → Facebook connection.",
  async configured() {
    const p = await getMetaPage();
    return !!(p.pageId && p.token);
  },
  async check() {
    const r = await checkConnection();
    return r.name;
  },
  async publish(_ctx, input) {
    const m = input.media;
    // Uploaded files are sent as files; links are downloaded by Facebook itself.
    const file = m && (m.uploaded || !m.publicUrl) ? { kind: m.kind, data: await m.read(), mime: m.mime, name: m.name } : null;
    // A cover that can't be made is not worth failing the post over: Facebook then picks its own.
    const thumb = file?.kind === "video" && m?.cover ? await m.cover.jpeg().catch(() => null) : null;
    const gallery = file?.kind === "image" ? await Promise.all((input.gallery ?? []).map(async (g) => ({ kind: g.kind, data: await g.read(), mime: g.mime, name: g.name }))) : [];
    const r = await publishToPage({
      thumb,
      gallery,
      message: input.text,
      link: input.link,
      imageUrl: !file && m?.kind === "image" ? m.publicUrl : null,
      videoUrl: !file && m?.kind === "video" ? m.publicUrl : null,
      file,
    });
    return { id: r.id, url: `https://www.facebook.com/${r.id}`, raw: r.raw };
  },
  async stats(_ctx, ids) {
    // Read from the Page sync (Analytics), which already asks Facebook for every recent Page post's numbers.
    const rows = await q<{ fb_post_id: string; reactions: number; comments: number; shares: number; impressions: number | null; reach: number | null; clicks: number | null }>(
      "SELECT fb_post_id, reactions, comments, shares, impressions, reach, clicks FROM fb_page_posts WHERE fb_post_id = ANY($1) OR split_part(fb_post_id, '_', 2) = ANY($1)",
      [ids],
    );
    const out = new Map<string, PostStats>();
    for (const r of rows) {
      const s: PostStats = { views: n(r.impressions), reach: n(r.reach), likes: r.reactions, comments: r.comments, shares: r.shares, clicks: n(r.clicks) };
      const short = r.fb_post_id.split("_")[1];
      out.set(ids.includes(r.fb_post_id) ? r.fb_post_id : short, s);
    }
    return out;
  },
};

/** The Reel's cover: our picked image when Instagram can download it, else the same frame of the video. */
function reelCover(m: NonNullable<Parameters<Connector["publish"]>[1]["media"]>): Record<string, string | number> {
  if (!m.cover) return {};
  if (m.cover.publicJpegUrl) return { cover_url: m.cover.publicJpegUrl };
  return m.cover.timeMs != null ? { thumb_offset: m.cover.timeMs } : {};
}

// Instagram professional account linked to the same Facebook Page. Uses the Page token unless another is given.
// Instagram downloads the image/video from a public https address (it can't take an upload from us).
async function igAuth(creds: Record<string, string>) {
  const page = await getMetaPage();
  const token = creds.accessToken || page.token;
  if (!creds.igUserId) throw new PlatformError("No Instagram account is set. Press \"Find from Facebook Page\" in Settings → Social accounts.");
  if (!token) throw new PlatformError("No token for Instagram. Connect the Facebook Page first.");
  return { igId: creds.igUserId, token };
}

/** The Instagram account linked to the connected Facebook Page. */
export async function findInstagramAccount(): Promise<{ id: string; username: string } | null> {
  const page = await getMetaPage();
  if (!page.pageId || !page.token) throw new PlatformError("Connect the Facebook Page first (Settings → Facebook connection).");
  const r = await graph<{ instagram_business_account?: { id: string; username?: string } }>(page.pageId, {
    token: page.token,
    params: { fields: "instagram_business_account{id,username}" },
  });
  const ig = r.instagram_business_account;
  return ig ? { id: ig.id, username: ig.username ?? ig.id } : null;
}

export const instagram: Connector = {
  id: "instagram",
  label: "Instagram",
  fields: [
    { key: "igUserId", label: "Instagram account ID", help: "Filled in by \"Find from Facebook Page\"." },
    { key: "accessToken", label: "Access token", secret: true, optional: true, help: "Leave empty to use the Facebook Page token." },
  ],
  setupHelp:
    "Make the Instagram account a Business or Creator account and link it to the Facebook Page. The Meta app needs the instagram_basic and instagram_content_publish permissions, plus instagram_manage_messages and instagram_manage_comments for direct messages and the Comments inbox. Uploaded files must be reachable on the internet: set PUBLIC_BASE_URL to this system's https address.",
  async configured(creds) {
    if (!creds.igUserId) return false;
    return !!(creds.accessToken || (await getMetaPage()).token);
  },
  async check(ctx) {
    const { igId, token } = await igAuth(ctx.creds);
    const r = await graph<{ username: string }>(igId, { token, params: { fields: "username" } });
    return `@${r.username}`;
  },
  async publish(ctx, input) {
    const { igId, token } = await igAuth(ctx.creds);
    const m = input.media;
    if (!m) throw new PlatformError("Instagram needs an image or a video.");
    if (!m.publicUrl)
      throw new PlatformError("Instagram downloads the file from a public web address. Set PUBLIC_BASE_URL to this system's https address, or use an image/video link instead of an upload.");
    // Uploaded images go as the converted JPG copy (right shape and size); links and videos as they are.
    const urlOf = async (x: typeof m) => {
      if (x.uploaded && x.kind === "image" && x.instagramReady) {
        try {
          return publicMediaUrl(await x.instagramReady()) ?? x.publicUrl!;
        } catch (err) {
          throw new PlatformError(errMsg(err));
        }
      }
      if (!x.publicUrl) throw new PlatformError("Instagram downloads the file from a public web address. Set PUBLIC_BASE_URL to this system's https address.");
      return x.publicUrl;
    };
    // Instagram processes each file before it can be published (videos can take minutes).
    const ready = async (id: string, kind: "image" | "video") => {
      const deadline = Date.now() + 10 * 60_000;
      for (;;) {
        const s = await graph<{ status_code?: string; status?: string }>(id, { token, params: { fields: "status_code,status" } });
        if (s.status_code === "FINISHED" || (!s.status_code && kind === "image")) return;
        if (s.status_code === "ERROR" || s.status_code === "EXPIRED") throw new PlatformError(`Instagram couldn't process the ${kind}: ${s.status ?? s.status_code}`);
        if (Date.now() > deadline) throw new PlatformError(`Instagram is still processing the ${kind} after 10 minutes. Try again later.`, true);
        await sleep(kind === "video" ? 8_000 : 2_000);
      }
    };
    // A container is nothing public yet (only media_publish makes it a post), so its failures are safe to retry.
    const create = (body: Record<string, unknown>) => graph<{ id: string }>(`${igId}/media`, { method: "POST", token, body, timeoutMs: 60_000, notPublic: true });
    const fileUrl = await urlOf(m);
    const gallery = m.kind === "image" ? (input.gallery ?? []).slice(0, 9) : [];
    let container: { id: string };
    if (input.igFormat === "story") {
      // Stories have no caption: the picture or video is the whole story.
      container = await create(m.kind === "video" ? { media_type: "STORIES", video_url: fileUrl } : { media_type: "STORIES", image_url: fileUrl });
      await ready(container.id, m.kind);
    } else if (gallery.length) {
      // Carousel: each image is its own item first, then the carousel with the caption.
      const children: string[] = [];
      for (const x of [m, ...gallery]) {
        const child = await create({ image_url: await urlOf(x), is_carousel_item: true });
        await ready(child.id, "image");
        children.push(child.id);
      }
      container = await create({ media_type: "CAROUSEL", children: children.join(","), caption: input.text });
      await ready(container.id, "image");
    } else {
      container = await create(
        m.kind === "video" ? { media_type: "REELS", video_url: fileUrl, caption: input.text, share_to_feed: true, ...reelCover(m) } : { image_url: fileUrl, caption: input.text },
      );
      await ready(container.id, m.kind);
    }
    let published: { id: string };
    try {
      published = await graph<{ id: string }>(`${igId}/media_publish`, { method: "POST", token, body: { creation_id: container.id }, timeoutMs: 60_000 });
    } catch (err) {
      if (err instanceof MetaError) throw new PlatformError(err.message, err.transient && !err.uncertain, err.uncertain, err.raw);
      throw err;
    }
    let url: string | null = null;
    try {
      url = (await graph<{ permalink?: string }>(published.id, { token, params: { fields: "permalink" } })).permalink ?? null;
    } catch {
      /* the post is live; the link is a nice-to-have */
    }
    return { id: published.id, url, raw: published };
  },
  async stats(ctx, ids) {
    const { token } = await igAuth(ctx.creds);
    const out = new Map<string, PostStats>();
    for (const id of ids) {
      let base: { like_count?: number; comments_count?: number };
      try {
        base = await graph(id, { token, params: { fields: "like_count,comments_count" } });
      } catch (err) {
        if (err instanceof MetaError && /does not exist|Unsupported get request/i.test(err.message)) continue; // deleted on Instagram
        throw err;
      }
      const s: PostStats = { likes: n(base.like_count), comments: n(base.comments_count) };
      // Each figure is asked for on its own: Instagram refuses the whole request if one doesn't apply to the post.
      for (const [metric, key] of [["views", "views"], ["reach", "reach"], ["shares", "shares"], ["saved", "saves"]] as const) {
        try {
          const r = await graph<{ data?: { values?: { value?: number }[]; total_value?: { value?: number } }[] }>(`${id}/insights`, { token, params: { metric } });
          const d = r.data?.[0];
          const v = n(d?.values?.[0]?.value ?? d?.total_value?.value);
          if (v !== undefined) s[key] = v;
        } catch {
          /* not available for this kind of post */
        }
      }
      out.set(id, s);
    }
    return out;
  },
};
