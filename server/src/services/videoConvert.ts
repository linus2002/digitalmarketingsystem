import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { env } from "../config/env.js";
import { errMsg, log } from "../lib/logger.js";
import { UPLOAD_DIR } from "./media.js";

// TikTok copy of an uploaded video: vertical 1080x1920, 30 fps, H.264 High / AAC, moov atom first.
// TikTok re-encodes everything anyway, but files already in its own shape are processed sooner and play reliably;
// big landscape 60 fps files were often still "having trouble playing" on TikTok minutes after posting.
// Landscape and square videos are centred on a blurred, slightly darkened copy of themselves, never cropped.
// The copy sits next to the original as <name>.tiktok.mp4 and is reused for retries.

const W = 1080;
const H = 1920;
const TIMEOUT_MS = 10 * 60_000;

/** The TikTok copy's file name for an uploaded video. */
export const tiktokCopyName = (storageName: string) => `${path.parse(path.basename(storageName)).name}.tiktok.mp4`;

const running = new Map<string, Promise<Buffer | null>>();

/**
 * The TikTok-ready copy of an uploaded video, made once. Returns null when it can't be made (no ffmpeg, a file
 * ffmpeg can't read, conversion turned off): the caller then sends the original, which TikTok also accepts.
 */
export function tiktokVideo(storageName: string): Promise<Buffer | null> {
  if (!env.TIKTOK_CONVERT_VIDEO) return Promise.resolve(null);
  const name = path.basename(storageName);
  let job = running.get(name);
  if (!job) {
    job = make(name).finally(() => running.delete(name));
    running.set(name, job);
  }
  return job;
}

async function make(name: string): Promise<Buffer | null> {
  const src = path.join(UPLOAD_DIR, name);
  const out = path.join(UPLOAD_DIR, tiktokCopyName(name));
  const [srcStat, outStat] = await Promise.all([fs.stat(src).catch(() => null), fs.stat(out).catch(() => null)]);
  if (!srcStat) return null;
  if (outStat && outStat.size > 0 && outStat.mtimeMs >= srcStat.mtimeMs) return fs.readFile(out);

  const tmp = `${out}.${process.pid}.part.mp4`;
  const started = Date.now();
  try {
    await ffmpeg([
      "-hide_banner", "-nostdin", "-y",
      "-i", src,
      "-filter_complex",
      // The background is blurred at quarter size and scaled up: it looks the same and is many times faster.
      `[0:v]scale=${W / 4}:${H / 4}:force_original_aspect_ratio=increase,crop=${W / 4}:${H / 4},boxblur=8:2,eq=brightness=-0.08,scale=${W}:${H}[bg];` +
        `[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease[fg];` +
        `[bg][fg]overlay=(W-w)/2:(H-h)/2,fps=30,setsar=1,format=yuv420p[v]`,
      "-map", "[v]",
      "-map", "0:a:0?",
      "-c:v", "libx264", "-profile:v", "high", "-preset", "veryfast", "-crf", "21", "-maxrate", "8M", "-bufsize", "16M",
      "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-ac", "2",
      "-movflags", "+faststart",
      tmp,
    ]);
    await fs.rename(tmp, out);
    const data = await fs.readFile(out);
    log.info("Converted video for TikTok", { file: name, fromBytes: srcStat.size, toBytes: data.length, seconds: Math.round((Date.now() - started) / 1000) });
    return data;
  } catch (err) {
    await fs.rm(tmp, { force: true });
    log.warn("Couldn't convert the video for TikTok; sending the original", { file: name, error: errMsg(err) });
    return null;
  }
}

function ffmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(env.FFMPEG_PATH, args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let tail = "";
    child.stderr.on("data", (d: Buffer) => (tail = (tail + d.toString()).slice(-1500)));
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`ffmpeg couldn't start (${e.message}). Install it or set FFMPEG_PATH.`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(signal ? `ffmpeg stopped after ${TIMEOUT_MS / 60_000} minutes` : `ffmpeg exited with ${code}: ${tail.trim().split("\n").slice(-3).join(" ")}`));
    });
  });
}
