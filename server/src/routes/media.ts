import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import express, { Router } from "express";
import { z } from "zod";
import { q, type Db } from "../lib/db.js";
import { badRequest, forbidden, HttpError, intParam, parse } from "../lib/http.js";
import { userCan } from "../middleware/auth.js";
import { activity, getRules } from "../services/bots.js";
import {
  checkVideoCover,
  getMedia,
  mediaPath,
  reopenPostsUsingDetailed,
  type Reopened,
  saveUploadStream,
  saveVideoCover,
  setVideoCover,
  UPLOAD_DIR,
  videoCover,
  type VideoCover,
} from "../services/media.js";
import { makeSubtitledSoon, MAX_CUES, saveSubtitles, SUBTITLE_STYLES, subtitleState } from "../services/subtitles.js";
import { isListening, listenStatus, queueTranscript } from "../services/transcribe.js";

// Upload: the browser sends the file as the raw request body (Content-Type = the file's type),
// with its name in X-Filename. No multipart parsing library needed.

export const mediaRouter = Router();

// Uploads at once: 2 per person and 4 in all, so a stuck client retrying (or many people at once) can't fill the
// disk bandwidth and memory. Others get "try again in a moment".
const uploading = new Map<number, number>();
let uploadingAll = 0;
const UPLOADS_PER_PERSON = 2;
const UPLOADS_ALL = 4;

mediaRouter.post("/", async (req, res) => {
  if (!userCan(req, "posts.edit") && !userCan(req, "content.generate")) throw forbidden("You can't add images or videos.");
  const me = req.user!.id;
  if ((uploading.get(me) ?? 0) >= UPLOADS_PER_PERSON || uploadingAll >= UPLOADS_ALL)
    throw new HttpError(429, "Other uploads are still going. Wait for them to finish, then try again.");
  let name = "";
  try {
    name = decodeURIComponent(String(req.header("x-filename") ?? ""));
  } catch {
    /* keep empty */
  }
  uploading.set(me, (uploading.get(me) ?? 0) + 1);
  uploadingAll++;
  let media;
  try {
    // Streamed to disk as it arrives: the file is never held whole in memory.
    media = await saveUploadStream(req, Number(req.header("content-length") ?? 0), name, me);
  } finally {
    uploading.set(me, (uploading.get(me) ?? 1) - 1);
    if (!uploading.get(me)) uploading.delete(me);
    uploadingAll--;
  }
  // The Caption Bot starts listening to a new video straight away, so the transcript is ready by the time it writes.
  if (media.kind === "video" && (await getRules()).listen) queueTranscript(media.id);
  res.status(201).json({ media });
});

/** What the Caption Bot heard in a video. */
mediaRouter.get("/:id/transcript", async (req, res) => {
  if (!userCan(req, "posts.view") && !userCan(req, "content.generate")) throw forbidden();
  const id = intParam(req.params.id);
  const row = await getMedia(id);
  if (row.kind !== "video") throw badRequest("Only videos have a transcript.");
  const status = listenStatus();
  const state =
    row.transcript != null ? "done" : isListening(id) ? "listening" : row.transcript_error ? "failed" : status.ready ? "waiting" : "off";
  res.json({
    state,
    transcript: row.transcript ?? null,
    error: row.transcript_error ?? null,
    // Setup instructions are for administrators.
    problem: status.ready ? undefined : req.user!.role === "admin" ? `${status.problem} ${status.fix ?? ""}`.trim() : "Listening to videos isn't set up. Ask your administrator.",
  });
});

/** Corrects what the Caption Bot heard (names and medicines it misheard), or with listen: true, listens again. */
mediaRouter.put("/:id/transcript", async (req, res) => {
  if (!userCan(req, "posts.edit") && !userCan(req, "content.generate")) throw forbidden("You can't change transcripts.");
  const body = parse(z.object({ transcript: z.string().max(6000).optional(), listen: z.boolean().optional() }), req.body);
  const id = intParam(req.params.id);
  const row = await getMedia(id);
  if (row.kind !== "video") throw badRequest("Only videos have a transcript.");
  // The burned-in subtitles are the team's saved lines, else the timed lines from listening: never this plain text. So
  // correcting it changes nothing that's published. Listening again does when the subtitles come from what's heard.
  const change = async (c?: Db) => {
    if (body.listen) await q("UPDATE media SET transcript=NULL, transcript_error=NULL, transcribed_at=NULL WHERE id=$1", [id], c);
    else if (body.transcript !== undefined) await q("UPDATE media SET transcript=$2, transcript_error=NULL, transcribed_at=now() WHERE id=$1", [id, body.transcript.trim()], c);
  };
  const reopens = !!body.listen && row.subtitles_on && row.subtitles == null;
  let back: Reopened[] = [];
  if (reopens) back = await reopenPostsUsingDetailed(id, req.user!.id, "subtitles", change);
  else await change();
  if (body.listen) queueTranscript(id);
  res.json({ ok: true, reopened: back.length, reopenedPosts: back });
});

/** A video's burned-in subtitles: the lines, the style, and whether the subtitled copy is ready. */
mediaRouter.get("/:id/subtitles", async (req, res) => {
  if (!userCan(req, "posts.view") && !userCan(req, "content.generate")) throw forbidden();
  const id = intParam(req.params.id);
  res.json({ ...(await subtitleState(id)), listen: await listenState(id) });
});

/**
 * Where listening to the video is at, so the screen can tell "still listening" from "listened to before subtitles
 * existed": done, listening (or waiting its turn), not started, failed, or off (listening isn't set up).
 */
async function listenState(id: number): Promise<"done" | "listening" | "waiting" | "failed" | "off"> {
  const row = await getMedia(id);
  if (row.transcript != null) return "done";
  if (isListening(id)) return "listening";
  if (row.transcript_error) return "failed";
  // Not started (or cut short by a restart): "Listen" starts it.
  return listenStatus().ready ? "waiting" : "off";
}

const cueSchema = z.object({ start: z.number().min(0).max(24 * 3600_000), end: z.number().min(0).max(24 * 3600_000), text: z.string().max(200) });

/** Turns subtitles on or off, picks the style, or saves corrected lines (cues: null = back to what was heard). */
mediaRouter.put("/:id/subtitles", async (req, res) => {
  if (!userCan(req, "posts.edit") && !userCan(req, "content.generate")) throw forbidden("You can't change subtitles.");
  const body = parse(
    z.object({
      on: z.boolean().optional(),
      style: z.enum(SUBTITLE_STYLES).optional(),
      cues: z.array(cueSchema).max(MAX_CUES).nullable().optional(),
    }),
    req.body,
  );
  const id = intParam(req.params.id);
  // Checked first, so a refused request never touches the posts using the video.
  if (body.on === undefined && body.style === undefined && body.cues === undefined) throw badRequest("Nothing to change.");
  const now = await subtitleState(id); // also refuses anything that isn't a video
  const changes =
    (body.on !== undefined && body.on !== now.on) ||
    (body.style !== undefined && body.style !== now.style) ||
    (body.cues === null && now.edited) ||
    (Array.isArray(body.cues) && JSON.stringify(body.cues) !== JSON.stringify(now.cues));
  // Changed subtitles are part of what's published: posts using the video need approval again. Both in one
  // transaction: if saving fails, no post is sent back.
  let back: Reopened[] = [];
  if (changes) {
    back = await reopenPostsUsingDetailed(id, req.user!.id, "subtitles", (c) => saveSubtitles(id, body, c));
    await makeSubtitledSoon(id);
  } else await saveSubtitles(id, body);
  // Subtitles turned on for a video nobody has listened to yet: start listening (a no-op when it's off or already done).
  if (body.on) queueTranscript(id);
  // reopened: how many posts went back for approval because of this change (the screen says so).
  res.json({ ...(await subtitleState(id)), listen: await listenState(id), reopened: back.length, reopenedPosts: back });
});

/** The subtitled copy, to preview before posting. */
mediaRouter.get("/:id/subtitled", async (req, res) => {
  if (!userCan(req, "posts.view") && !userCan(req, "content.generate")) throw forbidden();
  const row = await getMedia(intParam(req.params.id));
  if (!row.subs_storage_name) {
    res.status(404).json({ error: "The subtitled video isn't made yet." });
    return;
  }
  await sendFile(req, res, path.join(UPLOAD_DIR, path.basename(String(row.subs_storage_name))), "video/mp4");
});

/** Shows an uploaded file to signed-in staff who can see posts (previews in the editor, bots page, calendar). */
mediaRouter.get("/:id", async (req, res) => {
  if (!userCan(req, "posts.view") && !userCan(req, "content.generate")) throw forbidden();
  const row = await getMedia(intParam(req.params.id));
  await sendFile(req, res, mediaPath(row), row.mime);
});

async function sendFile(req: express.Request, res: express.Response, file: string, mime: string) {
  const stat = await fs.promises.stat(file).catch(() => null);
  if (!stat) {
    res.status(410).json({ error: "The uploaded file is missing from this computer." });
    return;
  }
  res.setHeader("Content-Type", mime);
  res.setHeader("Cache-Control", "private, max-age=86400");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Accept-Ranges", "bytes");
  // Byte ranges let the browser jump around in a video (seeking, and the Thumbnail Bot reading frames) without
  // downloading all of it first.
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.header("range") ?? ""));
  let start = 0;
  let end = stat.size - 1;
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else start = Math.max(0, stat.size - Number(range[2])); // "bytes=-500": the last 500 bytes
    if (start > end || start >= stat.size) {
      res.status(416).setHeader("Content-Range", `bytes */${stat.size}`).end();
      return;
    }
    res.status(206).setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
  }
  res.setHeader("Content-Length", String(end - start + 1));
  // pipeline() closes both sides and reports errors (file deleted or locked mid-read, viewer gone) instead of
  // leaving an unhandled stream error that would stop the server.
  try {
    await pipeline(fs.createReadStream(file, { start, end }), res);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ERR_STREAM_PREMATURE_CLOSE") return; // the viewer closed the page
    if (!res.headersSent) {
      res.removeHeader("Content-Length");
      res.removeHeader("Content-Range");
      res.status(code === "ENOENT" ? 410 : 500).json({ error: code === "ENOENT" ? "The uploaded file is missing from this computer." : "The file couldn't be read." });
    } else res.destroy();
  }
}

/** A video's cover (Thumbnail Bot). */
mediaRouter.get("/:id/cover", async (req, res) => {
  if (!userCan(req, "posts.view") && !userCan(req, "content.generate")) throw forbidden();
  res.json({ cover: await videoCover(intParam(req.params.id)) });
});

/** Sets a video's cover: a frame the Thumbnail Bot (or the user) picked, an uploaded image, or none (coverId null). */
mediaRouter.put("/:id/cover", async (req, res) => {
  if (!userCan(req, "posts.edit") && !userCan(req, "content.generate")) throw forbidden("You can't change video covers.");
  const body = parse(
    z.object({
      coverId: z.number().int().positive().nullable(),
      timeMs: z.number().min(0).max(24 * 3600_000).nullable().default(null),
      byBot: z.boolean().default(false),
    }),
    req.body,
  );
  const videoId = intParam(req.params.id);
  await checkVideoCover(videoId, body);
  const before = await videoCover(videoId);
  const changes = before.coverId !== body.coverId || (body.coverId != null && (before.timeMs ?? null) !== (body.timeMs ?? null));
  // A changed cover sends the posts using the video back for approval (their sign-off stays: the cover isn't part of
  // the signed-off wording). Saved in the same transaction: if saving fails, no post is sent back.
  const saveReopening = async () => {
    let saved: VideoCover | undefined;
    const reopened = await reopenPostsUsingDetailed(videoId, req.user!.id, "cover", async (c) => {
      saved = await saveVideoCover(videoId, body, c);
    });
    return { cover: saved!, back: reopened };
  };
  const { cover, back } = changes ? await saveReopening() : { cover: await setVideoCover(videoId, body), back: [] as Reopened[] };
  if (cover.coverId != null && cover.byBot) {
    const video = await getMedia(videoId);
    const at = cover.timeMs != null ? ` at ${(cover.timeMs / 1000).toFixed(1)}s` : "";
    await activity("thumbnail", `Picked a cover for "${video.original_name || "a video"}" (frame${at}).`, { userId: req.user!.id });
  }
  res.json({ cover, reopened: back.length, reopenedPosts: back });
});
