import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { one, q, tx, type Db, type Row } from "../lib/db.js";
import { HttpError, notFound } from "../lib/http.js";
import { errMsg, log } from "../lib/logger.js";

// Uploaded images and videos. Files live on disk in server/uploads/ (not in git); the media table describes them.
// At publish time the file itself is sent to Facebook, so it doesn't need to be on a public website.

export const UPLOAD_DIR = path.resolve(import.meta.dirname, "../../uploads");
export const IMAGE_MAX = 10 * 1024 * 1024; // 10 MB
export const VIDEO_MAX = 100 * 1024 * 1024; // 100 MB

interface Sniffed {
  kind: "image" | "video";
  mime: string;
  ext: string;
}

/** Identifies the file from its first bytes (not from the name or the browser's claim). */
export function sniff(buf: Buffer): Sniffed | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { kind: "image", mime: "image/jpeg", ext: "jpg" };
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { kind: "image", mime: "image/png", ext: "png" };
  if (buf.subarray(0, 4).toString("latin1") === "GIF8") return { kind: "image", mime: "image/gif", ext: "gif" };
  if (buf.subarray(4, 8).toString("latin1") === "ftyp") {
    const brand = buf.subarray(8, 12).toString("latin1");
    return brand === "qt  " ? { kind: "video", mime: "video/quicktime", ext: "mov" } : { kind: "video", mime: "video/mp4", ext: "mp4" };
  }
  return null;
}

export async function saveUpload(buf: Buffer, originalName: string, userId: number): Promise<Row> {
  const s = sniff(buf);
  if (!s) throw new HttpError(415, "That file type isn't supported. Upload a JPG, PNG or GIF image, or an MP4 or MOV video.");
  if (s.kind === "image" && buf.length > IMAGE_MAX) throw new HttpError(413, "Images can be up to 10 MB. Make it smaller and try again.");
  if (s.kind === "video" && buf.length > VIDEO_MAX) throw new HttpError(413, "Videos can be up to 100 MB. Shorten or compress it and try again.");
  await fs.mkdir(UPLOAD_DIR, { recursive: true });
  const storage = `${randomUUID()}.${s.ext}`;
  await fs.writeFile(path.join(UPLOAD_DIR, storage), buf);
  const name = originalName.replace(/[^\p{L}\p{N} ._()-]/gu, "_").slice(0, 200) || `upload.${s.ext}`;
  const row = await one(
    "INSERT INTO media (kind, mime, storage_name, original_name, size_bytes, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, kind, mime, original_name, size_bytes, created_at",
    [s.kind, s.mime, storage, name, buf.length, userId],
  );
  void pruneOrphans();
  return row!;
}

/**
 * Saves an upload straight from the request to disk, never holding the whole file in memory (a 100 MB video would
 * otherwise sit in the server's memory, several at once could crash it). The file type is read from its first bytes;
 * it stops as soon as the size limit is passed.
 */
export async function saveUploadStream(body: NodeJS.ReadableStream, declaredLength: number, originalName: string, userId: number): Promise<Row> {
  if (declaredLength > VIDEO_MAX) throw new HttpError(413, "Videos can be up to 100 MB. Shorten or compress it and try again.");
  await fs.mkdir(UPLOAD_DIR, { recursive: true });
  const tmp = path.join(UPLOAD_DIR, `${randomUUID()}.part`);
  const file = await fs.open(tmp, "w");
  let size = 0;
  let head = Buffer.alloc(0);
  try {
    for await (const chunk of body as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > VIDEO_MAX) throw new HttpError(413, "Videos can be up to 100 MB. Shorten or compress it and try again.");
      if (head.length < 64) head = Buffer.concat([head, chunk.subarray(0, 64 - head.length)]);
      await file.write(chunk);
    }
  } catch (err) {
    await file.close().catch(() => undefined);
    await fs.rm(tmp, { force: true });
    throw err;
  }
  await file.close();
  const s = sniff(head);
  const fail = async (e: HttpError) => {
    await fs.rm(tmp, { force: true });
    throw e;
  };
  if (!s) return fail(new HttpError(415, "That file type isn't supported. Upload a JPG, PNG or GIF image, or an MP4 or MOV video."));
  if (s.kind === "image" && size > IMAGE_MAX) return fail(new HttpError(413, "Images can be up to 10 MB. Make it smaller and try again."));
  const storage = `${randomUUID()}.${s.ext}`;
  await fs.rename(tmp, path.join(UPLOAD_DIR, storage));
  const name = originalName.replace(/[^\p{L}\p{N} ._()-]/gu, "_").slice(0, 200) || `upload.${s.ext}`;
  const row = await one(
    "INSERT INTO media (kind, mime, storage_name, original_name, size_bytes, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, kind, mime, original_name, size_bytes, created_at",
    [s.kind, s.mime, storage, name, size, userId],
  );
  void pruneOrphans();
  return row!;
}

export async function getMedia(id: number): Promise<Row> {
  const row = await one("SELECT * FROM media WHERE id=$1", [id]);
  if (!row) throw notFound("Image or video");
  return row;
}

export const mediaPath = (row: Row) => path.join(UPLOAD_DIR, path.basename(String(row.storage_name)));

export async function readMedia(id: number): Promise<{ data: Buffer; mime: string; kind: "image" | "video"; name: string }> {
  const row = await getMedia(id);
  const data = await fs.readFile(mediaPath(row)).catch(() => {
    throw new HttpError(410, "The uploaded file is missing from this computer. Upload it again.");
  });
  return { data, mime: row.mime, kind: row.kind, name: row.original_name || row.storage_name };
}

// Instagram feed images: JPG only, width/height between 4:5 (portrait) and 1.91:1 (landscape), at most 1440 px wide.
const IG_MIN_RATIO = 4 / 5;
const IG_MAX_RATIO = 1.91;
const IG_MAX_WIDTH = 1440;

/** Converts an image to what Instagram accepts. Nothing is cut off: an image outside the allowed shape gets white
 *  margins instead. Transparent areas become white, the photo is turned upright, and location/camera data is removed. */
export async function toInstagramJpeg(input: Buffer): Promise<{ data: Buffer; width: number; height: number; padded: boolean }> {
  // First frame only for GIFs; .rotate() with no angle applies the photo's EXIF orientation.
  const upright = await sharp(input, { animated: false }).rotate().png().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = upright.info;
  if (!w || !h) throw new HttpError(422, "This image couldn't be read.");
  const ratio = w / h;
  let padX = 0;
  let padY = 0;
  if (ratio < IG_MIN_RATIO) padX = Math.ceil(h * IG_MIN_RATIO) - w; // too tall: margins left and right
  else if (ratio > IG_MAX_RATIO) padY = Math.ceil(w / IG_MAX_RATIO) - h; // too wide: margins top and bottom
  const white = { r: 255, g: 255, b: 255, alpha: 1 };
  let img = sharp(upright.data).flatten({ background: white });
  if (padX || padY) {
    img = sharp(
      await img
        .extend({ left: Math.floor(padX / 2), right: Math.ceil(padX / 2), top: Math.floor(padY / 2), bottom: Math.ceil(padY / 2), background: white })
        .png()
        .toBuffer(),
    );
  }
  let outW = w + padX;
  let outH = h + padY;
  if (outW > IG_MAX_WIDTH) {
    outH = Math.round((outH * IG_MAX_WIDTH) / outW);
    outW = IG_MAX_WIDTH;
    img = img.resize(outW, outH, { fit: "fill" });
  }
  const data = await img.jpeg({ quality: 90, mozjpeg: true }).toBuffer();
  return { data, width: outW, height: outH, padded: !!(padX || padY) };
}

/**
 * The Instagram-ready copy of an uploaded image (made on first use, then reused). Returns its file name, which the
 * public media address serves while the post is scheduled, being published or published.
 */
export async function instagramImage(mediaId: number): Promise<string> {
  const row = await getMedia(mediaId);
  if (row.kind !== "image") throw new HttpError(400, "Only images are converted for Instagram.");
  if (row.ig_storage_name) {
    const exists = await fs.stat(path.join(UPLOAD_DIR, path.basename(String(row.ig_storage_name)))).catch(() => null);
    if (exists) return String(row.ig_storage_name);
  }
  const { data } = await readMedia(mediaId);
  let out: Buffer;
  try {
    out = (await toInstagramJpeg(data)).data;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(422, `This image couldn't be converted for Instagram: ${errMsg(err)}`);
  }
  const name = `${randomUUID()}.jpg`;
  await fs.writeFile(path.join(UPLOAD_DIR, name), out);
  // Replace only what we saw (nothing, or a copy whose file went missing). If another publish saved its copy in the
  // meantime, use that one and remove ours.
  const won = await q(
    "UPDATE media SET ig_storage_name=$2 WHERE id=$1 AND ig_storage_name IS NOT DISTINCT FROM $3 RETURNING id",
    [mediaId, name, row.ig_storage_name ?? null],
  );
  if (won.length) return name;
  await fs.rm(path.join(UPLOAD_DIR, name), { force: true });
  const other = await one<{ ig_storage_name: string | null }>("SELECT ig_storage_name FROM media WHERE id=$1", [mediaId]);
  if (!other?.ig_storage_name) throw new HttpError(409, "The image changed while it was being converted. Try again.");
  return other.ig_storage_name;
}

// ---------------------------------------------------------------- video covers (Thumbnail Bot)

/** The largest cover we send: YouTube takes up to 2 MB; the others are fine with this too. */
const COVER_MAX_EDGE = 1920;
const COVER_MAX_BYTES = 2 * 1024 * 1024;

export interface VideoCover {
  coverId: number | null;
  /** Where in the video the frame was taken; null for an uploaded image. */
  timeMs: number | null;
  byBot: boolean;
}

export async function videoCover(videoId: number): Promise<VideoCover> {
  const row = await getMedia(videoId);
  if (row.kind !== "video") throw new HttpError(400, "Only videos have a cover.");
  return { coverId: row.cover_media_id ?? null, timeMs: row.cover_time_ms ?? null, byBot: !!row.cover_by_bot };
}

/**
 * Sets (or with coverId null, removes) a video's cover. The cover goes with the video into every post that uses
 * it, so it can't change once one of those posts is being published or has been published.
 */
/**
 * Before a video's subtitles, cover or transcript change: refused once any post using it is out (or going out) on a
 * platform; otherwise every post using it that was in review, approved or scheduled goes back to draft, because what
 * would be published is no longer what was approved. Returns how many posts went back.
 */
/** Posts sent back to draft: each one's version before and after, so the page that made the change can take exactly
 * that new version as its own (and still report any colleague's save). */
export type Reopened = { id: number; before: string; after: string };

export async function reopenPostsUsing(mediaId: number, userId: number | null, what: string, during?: (c: Db) => Promise<void>): Promise<number> {
  return (await reopenPostsUsingDetailed(mediaId, userId, what, during)).length;
}

export async function reopenPostsUsingDetailed(mediaId: number, userId: number | null, what: string, during?: (c: Db) => Promise<void>): Promise<Reopened[]> {
  // One transaction holding the posts' rows: the publisher can't claim one between the check and the change. The change
  // itself (`during`) goes in the same transaction, so posts never go back to draft for a change that then failed.
  return tx(async (c) => {
    const was = await q<{ id: number; updated_at: string }>("SELECT id, updated_at FROM posts WHERE media_id=$1 FOR UPDATE", [mediaId], c);
    const locked = await one(
      "SELECT 1 FROM posts p WHERE p.media_id=$1 AND (p.status IN ('publishing','published') OR EXISTS (SELECT 1 FROM post_targets t WHERE t.post_id=p.id AND t.status='published')) LIMIT 1",
      [mediaId],
      c,
    );
    if (locked) throw new HttpError(409, `This video is already posted (or being posted), so its ${what} can't change.`);
    // Whoever changes the video is one of its editors (so they don't approve it too). When what the video says changes
    // (its subtitles), a sign-off of the old wording no longer counts; the cover isn't part of the signed-off wording,
    // so a new cover keeps the sign-off. updated_at stays: it's the version the post's editor saves against, and
    // nothing the writer typed changed, so their next save mustn't be refused as "someone else changed this post".
    // (The sign-off covers the subtitles by its signature anyway, so it could never count for the new ones.)
    const wording = what !== "cover";
    await q(
      `UPDATE posts SET last_edited_by=COALESCE($2, last_edited_by)${wording ? ", compliance_signoff=NULL" : ""} WHERE media_id=$1 AND status IN ('draft','changes_requested')`,
      [mediaId, userId],
      c,
    );
    const back = await q<{ id: number; updated_at: string }>(
      `UPDATE posts SET status='draft', approved_by=NULL, approved_at=NULL, next_attempt_at=NULL, last_edited_by=COALESCE($2, last_edited_by)${wording ? ", compliance_signoff=NULL" : ""}, updated_at=now()
       WHERE media_id=$1 AND status IN ('in_review','approved','scheduled','failed') RETURNING id, updated_at`,
      [mediaId, userId],
      c,
    );
    for (const p of back)
      await q("INSERT INTO post_reviews (post_id, user_id, decision, comment) VALUES ($1,$2,'comment',$3)", [p.id, userId, `The video's ${what} changed after review: needs approval again.`], c);
    if (during) await during(c);
    const iso = (v: unknown) => new Date(v as string).toISOString();
    return back.map((p) => ({ id: p.id, before: iso(was.find((w) => w.id === p.id)?.updated_at), after: iso(p.updated_at) }));
  });
}

/**
 * A copied post (campaign "Use again", evergreen repost) gets its own copy of a video, so the copy's subtitles and
 * cover can be changed even though the original is already published. Images are shared (nothing about them is
 * edited). `files` collects the new file names, so a caller whose transaction fails can remove them.
 */
export async function ownVideoCopy(mediaId: number | null, db: Db, files: string[], prepared?: Map<number, string>): Promise<number | null> {
  if (!mediaId) return null;
  const m = await one("SELECT * FROM media WHERE id=$1", [mediaId], db);
  if (!m || m.kind !== "video") return mediaId;
  // A file copied beforehand (outside the transaction: copying big videos mustn't hold a database connection).
  // (A video two copied posts use: the second makes its own copy here, so neither shares the published original.)
  let name = prepared?.get(mediaId);
  if (!name) {
    name = `${randomUUID()}${path.extname(String(m.storage_name))}`;
    try {
      await fs.copyFile(mediaPath(m), path.join(UPLOAD_DIR, name));
    } catch {
      // The original file is missing: share the row as before (the post shows it as missing either way).
      return mediaId;
    }
  }
  prepared?.delete(mediaId);
  files.push(name);
  const row = await one<{ id: number }>(
    `INSERT INTO media (kind, mime, storage_name, original_name, size_bytes, uploaded_by, cover_media_id, cover_time_ms, cover_by_bot,
                       transcript, transcript_lang, transcript_error, transcribed_at, transcript_segments, subtitles, subtitles_on, subtitle_style)
     SELECT kind, mime, $2, original_name, size_bytes, uploaded_by, cover_media_id, cover_time_ms, cover_by_bot,
            transcript, transcript_lang, transcript_error, transcribed_at, transcript_segments, subtitles, subtitles_on, subtitle_style
     FROM media WHERE id=$1 RETURNING id`,
    [mediaId, name],
    db,
  );
  return row?.id ?? mediaId;
}

/**
 * Copies the files of these videos before a transaction that will use them (ownVideoCopy with `prepared`). Returns
 * media id → new file name; the names are also added to `files`, so the caller removes the ones left unused.
 */
export async function prepareVideoCopies(ids: (number | null | undefined)[], files: string[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const want = [...new Set(ids.filter((x): x is number => typeof x === "number"))];
  if (!want.length) return out;
  const rows = await q("SELECT * FROM media WHERE id = ANY($1::int[]) AND kind='video'", [want]);
  for (const m of rows) {
    const name = `${randomUUID()}${path.extname(String(m.storage_name))}`;
    try {
      await fs.copyFile(mediaPath(m), path.join(UPLOAD_DIR, name));
      out.set(m.id as number, name);
      files.push(name);
    } catch {
      /* missing original: that post shares the row */
    }
  }
  return out;
}

/** Removes files made for a copy whose transaction didn't go through. */
export async function removeFiles(files: string[]) {
  for (const f of files) await fs.rm(path.join(UPLOAD_DIR, path.basename(f)), { force: true }).catch(() => undefined);
}

/** The checks a cover change must pass, run before anything else happens (so a refused change touches nothing). */
export async function checkVideoCover(videoId: number, cover: VideoCover) {
  const video = await getMedia(videoId);
  if (video.kind !== "video") throw new HttpError(400, "Only videos have a cover.");
  if (cover.coverId != null) {
    const img = await getMedia(cover.coverId);
    if (img.kind !== "image" || img.mime === "image/gif") throw new HttpError(400, "A cover must be a JPG or PNG image.");
  }
}

export async function setVideoCover(videoId: number, cover: VideoCover): Promise<VideoCover> {
  await checkVideoCover(videoId, cover);
  // Checked and changed together, with the posts' rows held, so the publisher can't start one in between.
  return tx((c) => saveVideoCover(videoId, cover, c));
}

/**
 * Saves a video's cover inside the caller's transaction (checked first with checkVideoCover): refused once a post using
 * the video is out or going out. Used with reopenPostsUsingDetailed, so posts only go back to draft if the save works.
 */
export async function saveVideoCover(videoId: number, cover: VideoCover, c: Db): Promise<VideoCover> {
  const timeMs = cover.coverId != null && cover.timeMs != null ? Math.max(0, Math.round(cover.timeMs)) : null;
  await q("SELECT id FROM posts WHERE media_id=$1 FOR UPDATE", [videoId], c);
  const locked = await one(
    "SELECT 1 FROM posts p WHERE p.media_id=$1 AND (p.status IN ('publishing','published') OR EXISTS (SELECT 1 FROM post_targets t WHERE t.post_id=p.id AND t.status='published')) LIMIT 1",
    [videoId],
    c,
  );
  if (locked) throw new HttpError(409, "This video is already posted (or being posted), so its cover can't change.");
  await q("UPDATE media SET cover_media_id=$2, cover_time_ms=$3, cover_by_bot=$4 WHERE id=$1", [videoId, cover.coverId, timeMs, cover.coverId != null && cover.byBot], c);
  return { coverId: cover.coverId, timeMs, byBot: cover.coverId != null && cover.byBot };
}

/** The cover as a JPG the platforms accept (at most 1920 px on the long side and 2 MB), made at publish time. */
export async function coverJpeg(coverId: number): Promise<Buffer> {
  const { data } = await readMedia(coverId);
  for (const quality of [88, 78, 65]) {
    const out = await sharp(data, { animated: false })
      .rotate()
      .resize(COVER_MAX_EDGE, COVER_MAX_EDGE, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer();
    if (out.length <= COVER_MAX_BYTES || quality === 65) return out;
  }
  throw new HttpError(422, "The cover couldn't be made small enough.");
}

/** Uploads nobody used (no post, bot item or video cover points at them) are removed after a day. */
export async function pruneOrphans(): Promise<void> {
  try {
    const rows = await q(
      // SKIP LOCKED: an upload a post is being saved with right now (held FOR SHARE by that save) is left alone.
      `DELETE FROM media WHERE id IN (
         SELECT m.id FROM media m WHERE m.created_at < now() - interval '1 day'
           AND NOT EXISTS (SELECT 1 FROM posts p WHERE p.media_id = m.id OR m.id = ANY(p.extra_media_ids))
           AND NOT EXISTS (SELECT 1 FROM bot_items i WHERE i.media_id = m.id)
           AND NOT EXISTS (SELECT 1 FROM media v WHERE v.cover_media_id = m.id)
         FOR UPDATE SKIP LOCKED)
       RETURNING storage_name, ig_storage_name, subs_storage_name`,
    );
    // ...plus each video's TikTok copy (<name>.tiktok.mp4, see videoConvert.ts) and subtitled copy (and its TikTok copy).
    const tiktok = (n: unknown) => (n ? `${path.parse(String(n)).name}.tiktok.mp4` : null);
    const files = rows
      .flatMap((r) => [r.storage_name, r.ig_storage_name, tiktok(r.storage_name), r.subs_storage_name, tiktok(r.subs_storage_name)])
      .filter(Boolean);
    await Promise.all(files.map((f) => fs.rm(path.join(UPLOAD_DIR, path.basename(String(f))), { force: true })));
  } catch (err) {
    log.warn("Couldn't clean up unused uploads", { error: errMsg(err) });
  }
}
