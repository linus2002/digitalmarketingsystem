import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { env } from "../config/env.js";
import { one, q } from "../lib/db.js";
import { errMsg, log } from "../lib/logger.js";
import { reopenPostsUsing, UPLOAD_DIR } from "./media.js";
import { notify } from "./notifications.js";

// The Caption Bot's ears: what's said in an uploaded video, transcribed on this computer by whisper.cpp (built into
// ffmpeg 8+ as the "whisper" filter). Nothing is sent to a cloud service. The transcript is stored with the video
// (media.transcript) and reused, so each video is listened to once.
//
// Speed: on CPU, the small model takes a few times the video's length. Videos are queued at upload and transcribed one
// at a time in the background, so the transcript is usually ready before the Caption Bot needs it.

const TIMEOUT_MS = 20 * 60_000;
/** Videos longer than this are only listened to for their first part (captions need the gist, not every word). */
const MAX_SECONDS = 10 * 60;
const MAX_CHARS = 6000;

const root = path.resolve(import.meta.dirname, "../../..");
const resolveModel = (p: string) => (p ? (path.isAbsolute(p) ? p : path.resolve(root, p)) : "");
const modelPath = () => resolveModel(env.WHISPER_MODEL);
const vadPath = () => resolveModel(env.WHISPER_VAD_MODEL);

export interface ListenStatus {
  ready: boolean;
  /** Why it can't listen, for administrators. */
  problem?: string;
  fix?: string;
}

export function listenStatus(): ListenStatus {
  if (!env.WHISPER_ENABLED) return { ready: false, problem: "Listening to videos is turned off.", fix: "Set WHISPER_ENABLED=true in .env." };
  const m = modelPath();
  if (!m || !fs.existsSync(m)) return { ready: false, problem: "The speech model isn't downloaded.", fix: "Run: npm run whisper:model" };
  return { ready: true };
}

/** A path as a value inside an ffmpeg filter option (Windows drive colons and quotes escaped). */
function filterPath(p: string) {
  return `'${p.replace(/\\/g, "/").replace(/'/g, "'\\''").replace(/:/g, "\\:")}'`;
}

// ---------------------------------------------------------------- the queue (one at a time)

const jobs = new Map<number, Promise<string | null>>();
let chain: Promise<unknown> = Promise.resolve();

/**
 * What's said in the video (cached after the first time). '' when nobody speaks; null when it couldn't listen
 * (no model, not a video, ffmpeg failed): the Caption Bot then writes from the notes alone.
 */
export function transcriptFor(mediaId: number): Promise<string | null> {
  let job = jobs.get(mediaId);
  if (!job) {
    job = (async () => {
      const row = await one<{ kind: string; storage_name: string; transcript: string | null; transcript_error: string | null }>(
        "SELECT kind, storage_name, transcript, transcript_error FROM media WHERE id=$1",
        [mediaId],
      );
      if (!row || row.kind !== "video") return null;
      if (row.transcript !== null) return row.transcript;
      // Listening already failed for this video: not tried again on its own (it would cost the same minutes of CPU every
      // time, twice per bot run). "Listen again" clears the error and tries once more.
      if (row.transcript_error) return null;
      if (!listenStatus().ready) return null;
      // Queue behind any transcription already running: whisper uses every CPU core it gets.
      const run = chain.then(() => listen(mediaId, row.storage_name));
      chain = run.catch(() => undefined);
      return run;
    })().finally(() => jobs.delete(mediaId));
    jobs.set(mediaId, job);
  }
  return job;
}

/** Starts listening to a newly uploaded video in the background (no-op for images or when listening is off). */
export function queueTranscript(mediaId: number) {
  if (!listenStatus().ready) return;
  void transcriptFor(mediaId).catch(() => undefined);
}

/** Whether a video is being (or waiting to be) listened to right now. */
export const isListening = (mediaId: number) => jobs.has(mediaId);

async function listen(mediaId: number, storageName: string): Promise<string | null> {
  const src = path.join(UPLOAD_DIR, path.basename(storageName));
  const out = path.join(os.tmpdir(), `dm-transcript-${randomUUID()}.jsonl`);
  const started = Date.now();
  const opts = [
    `model=${filterPath(modelPath())}`,
    `language=${env.WHISPER_LANGUAGE || "auto"}`,
    "queue=20",
    "use_gpu=false",
    "format=json",
    // Short pieces (about one subtitle line each); the transcript joins them back together.
    "max_len=42",
    `destination=${filterPath(out)}`,
  ];
  const vad = vadPath();
  if (vad && fs.existsSync(vad)) opts.push(`vad_model=${filterPath(vad)}`);
  try {
    const silent = await ffmpeg(["-hide_banner", "-nostdin", "-nostats", "-y", "-t", String(MAX_SECONDS), "-i", src, "-vn", "-map", "0:a:0?", "-af", `aresample=16000,whisper=${opts.join(":")}`, "-f", "null", "-"]);
    const raw = silent ? "" : await fsp.readFile(out, "utf8").catch(() => "");
    const text = cleanTranscript(raw);
    const segments = transcriptSegments(raw);
    await q(
      "UPDATE media SET transcript=$2, transcript_lang=$3, transcript_segments=$4, transcript_error=NULL, transcribed_at=now() WHERE id=$1",
      [mediaId, text, env.WHISPER_LANGUAGE || "auto", JSON.stringify(segments)],
    );
    log.info("Listened to a video", { mediaId, chars: text.length, seconds: Math.round((Date.now() - started) / 1000) });
    // Subtitles shown from what was heard (not lines someone typed): new words now go into the published video, so
    // posts using it go back for approval and a fresh compliance check. One already out can't change (it's refused).
    const subs = await one<{ on: boolean; edited: boolean }>("SELECT subtitles_on AS on, subtitles IS NOT NULL AS edited FROM media WHERE id=$1", [mediaId]);
    if (subs?.on && !subs.edited) {
      const writers = await q<{ id: number; title: string; created_by: number | null }>(
        "SELECT id, title, created_by FROM posts WHERE media_id=$1 AND status IN ('in_review','approved','scheduled','failed')",
        [mediaId],
      );
      const n = await reopenPostsUsing(mediaId, null, "subtitles").catch(async (err) => {
        log.warn("Couldn't send posts back after new subtitles", { mediaId, error: errMsg(err) });
        // Already out on a platform, so it can't go back to draft: hold the platforms still to go instead, so the new
        // words don't go out unchecked. Someone checks the subtitles, then tries again.
        const held = await q<{ id: number; title: string; created_by: number | null; approved_by: number | null }>(
          `UPDATE posts SET status='failed', next_attempt_at=NULL, updated_at=now(),
                  last_error='Held: the video''s subtitles were just written and nobody has checked them yet. Check them in the video, then try again.'
           WHERE media_id=$1 AND status IN ('approved','scheduled','failed')
             AND EXISTS (SELECT 1 FROM post_targets t WHERE t.post_id=posts.id AND t.status <> 'published')
           RETURNING id, title, created_by, approved_by`,
          [mediaId],
        ).catch(() => []);
        for (const h of held)
          await notify([h.created_by, h.approved_by], {
            kind: "post.held",
            level: "warn",
            title: "A post was held: new subtitles",
            body: `"${h.title}" is already on some platforms, but its video's subtitles were only just written. The rest is held until someone checks them and tries again.`,
            link: `/posts/${h.id}`,
          }).catch(() => undefined);
        return 0;
      });
      // Said to the writers, so the post doesn't quietly turn back into a draft.
      if (n)
        for (const w of writers)
          if (w.created_by)
            await notify([w.created_by], {
              kind: "post.changes",
              level: "info",
              title: "The video's subtitles are ready",
              body: `"${w.title}" went back to draft so its subtitles can be checked. Look them over, then send it for review again.`,
              link: `/posts/${w.id}`,
            }).catch(() => undefined);
    }
    return text;
  } catch (err) {
    const msg = errMsg(err).slice(0, 300);
    await q("UPDATE media SET transcript_error=$2 WHERE id=$1", [mediaId, msg]).catch(() => undefined);
    log.warn("Couldn't listen to a video", { mediaId, error: msg });
    return null;
  } finally {
    await fsp.rm(out, { force: true });
  }
}

export interface Cue {
  /** Milliseconds from the start of the video. */
  start: number;
  end: number;
  text: string;
}

const HALLUCINATIONS = /^(thank you\.?|thanks for watching!?|thank you for watching\.?|please subscribe\.?|subscribe\.?|you)$/i;
const cleanLine = (t: string) =>
  t
    .replace(/\[[^\]]*\]|\([^)]*\)|[♪♫]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * whisper's JSON lines → timed subtitle lines. Sound labels and invented phrases are dropped, and lines that overlap
 * (whisper's timings sometimes do) are trimmed so only one shows at a time.
 */
export function transcriptSegments(raw: string): Cue[] {
  const cues: Cue[] = [];
  for (const line of raw.split(/\r?\n/)) {
    let d: { start?: unknown; end?: unknown; text?: unknown };
    try {
      d = JSON.parse(line) as typeof d;
    } catch {
      continue;
    }
    const text = cleanLine(String(d.text ?? ""));
    const start = Number(d.start);
    const end = Number(d.end);
    if (!text || HALLUCINATIONS.test(text) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    if (cues.length && cues[cues.length - 1].text === text) continue;
    cues.push({ start: Math.round(start), end: Math.round(end), text });
  }
  return tidyCues(cues);
}

/** Sorted, no overlaps, each line on screen long enough to read (at least 0.7 s). */
export function tidyCues(input: Cue[]): Cue[] {
  const cues = input
    .map((c) => ({ start: Math.max(0, Math.round(c.start)), end: Math.round(c.end), text: c.text.replace(/\s+/g, " ").trim() }))
    .filter((c) => c.text && c.end > c.start)
    .sort((a, b) => a.start - b.start);
  for (let i = 0; i < cues.length - 1; i++) {
    if (cues[i].end > cues[i + 1].start) cues[i].end = Math.max(cues[i].start + 700, cues[i + 1].start);
    if (cues[i + 1].start < cues[i].end) cues[i + 1].start = cues[i].end;
    if (cues[i + 1].end < cues[i + 1].start + 700) cues[i + 1].end = cues[i + 1].start + 700;
  }
  return cues;
}

/**
 * whisper's JSON lines → plain text. Drops sound labels ("[MUSIC PLAYING]", "(applause)", "♪") and the phrases
 * whisper is known to invent over silence or music.
 */
export function cleanTranscript(raw: string): string {
  const parts: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let text = line;
    try {
      text = String((JSON.parse(line) as { text?: unknown }).text ?? "");
    } catch {
      /* plain text line */
    }
    text = cleanLine(text);
    if (!text || HALLUCINATIONS.test(text)) continue;
    if (parts[parts.length - 1] === text) continue; // whisper sometimes repeats a line
    parts.push(text);
  }
  return parts.join(" ").slice(0, MAX_CHARS);
}

/** Runs ffmpeg; resolves true when the video has no sound track at all (nothing to listen to). */
function ffmpeg(args: string[]): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const child = spawn(env.FFMPEG_PATH, args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let tail = "";
    child.stderr.on("data", (d: Buffer) => (tail = (tail + d.toString()).slice(-1500)));
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`ffmpeg couldn't start (${e.message}). Install ffmpeg 8 or later, or set FFMPEG_PATH.`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) return resolve(false);
      if (/does not contain any stream|Output file is empty/i.test(tail)) return resolve(true);
      if (/No such filter: 'whisper'|Filter not found/i.test(tail)) return reject(new Error("This ffmpeg has no speech-to-text. Install ffmpeg 8 or later (winget install Gyan.FFmpeg)."));
      reject(new Error(signal ? `Listening stopped after ${TIMEOUT_MS / 60_000} minutes` : `ffmpeg exited with ${code}: ${tail.trim().split("\n").slice(-3).join(" ")}`));
    });
  });
}
