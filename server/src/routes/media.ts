import fs from "node:fs";
import { pipeline } from "node:stream/promises";
import express, { Router } from "express";
import { z } from "zod";
import { forbidden, intParam, parse } from "../lib/http.js";
import { userCan } from "../middleware/auth.js";
import { activity } from "../services/bots.js";
import { getMedia, mediaPath, saveUpload, setVideoCover, videoCover, VIDEO_MAX } from "../services/media.js";

// Upload: the browser sends the file as the raw request body (Content-Type = the file's type),
// with its name in X-Filename. No multipart parsing library needed.

export const mediaRouter = Router();

mediaRouter.post("/", express.raw({ type: () => true, limit: VIDEO_MAX + 1024 }), async (req, res) => {
  if (!userCan(req, "posts.edit") && !userCan(req, "content.generate")) throw forbidden("You can't add images or videos.");
  const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  let name = "";
  try {
    name = decodeURIComponent(String(req.header("x-filename") ?? ""));
  } catch {
    /* keep empty */
  }
  const media = await saveUpload(buf, name, req.user!.id);
  res.status(201).json({ media });
});

/** Shows an uploaded file to signed-in staff who can see posts (previews in the editor, bots page, calendar). */
mediaRouter.get("/:id", async (req, res) => {
  if (!userCan(req, "posts.view") && !userCan(req, "content.generate")) throw forbidden();
  const row = await getMedia(intParam(req.params.id));
  const file = mediaPath(row);
  const stat = await fs.promises.stat(file).catch(() => null);
  if (!stat) {
    res.status(410).json({ error: "The uploaded file is missing from this computer." });
    return;
  }
  res.setHeader("Content-Type", row.mime);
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
});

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
  const cover = await setVideoCover(videoId, body);
  if (cover.coverId != null && cover.byBot) {
    const video = await getMedia(videoId);
    const at = cover.timeMs != null ? ` at ${(cover.timeMs / 1000).toFixed(1)}s` : "";
    await activity("thumbnail", `Picked a cover for "${video.original_name || "a video"}" (frame${at}).`, { userId: req.user!.id });
  }
  res.json({ cover });
});
