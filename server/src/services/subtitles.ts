import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { env } from "../config/env.js";
import { one, q, type Db } from "../lib/db.js";
import { HttpError } from "../lib/http.js";
import { errMsg, log } from "../lib/logger.js";
import { tiktokCopyName } from "./videoConvert.js";
import { UPLOAD_DIR } from "./media.js";
import { tidyCues, type Cue } from "./transcribe.js";

// Burned-in subtitles: what's said in a video, written into the picture. Most people watch social videos with the
// sound off; text in the picture shows on every platform without the viewer turning anything on.
//
// The lines come from what the Caption Bot heard (with timings), corrected by the team. The subtitled copy is made
// with ffmpeg (libass) next to the original as its own file, and posts using the video send that copy instead.

export const SUBTITLE_STYLES = ["classic", "box", "yellow"] as const;
export type SubtitleStyle = (typeof SUBTITLE_STYLES)[number];

const TIMEOUT_MS = 15 * 60_000;
export const MAX_CUES = 400;

interface Row {
  id: number;
  kind: string;
  storage_name: string;
  transcript_segments: Cue[] | null;
  subtitles: Cue[] | null;
  subtitles_on: boolean;
  subtitle_style: SubtitleStyle;
  subs_storage_name: string | null;
  subs_hash: string | null;
  subs_error: string | null;
}

const load = (id: number) =>
  one<Row>(
    "SELECT id, kind, storage_name, transcript_segments, subtitles, subtitles_on, subtitle_style, subs_storage_name, subs_hash, subs_error FROM media WHERE id=$1",
    [id],
  );

/** The lines that go on the video: the team's version, else what was heard. */
export const cuesOf = (r: Pick<Row, "subtitles" | "transcript_segments">): Cue[] => r.subtitles ?? r.transcript_segments ?? [];

const hashOf = (cues: Cue[], style: string) => createHash("sha256").update(JSON.stringify([style, cues])).digest("hex").slice(0, 32);

const jobs = new Map<number, Promise<string | null>>();
let chain: Promise<unknown> = Promise.resolve();

export interface SubtitleState {
  on: boolean;
  style: SubtitleStyle;
  cues: Cue[];
  edited: boolean;
  /** Whether there are timings to work from (false for videos listened to before subtitles existed). */
  timed: boolean;
  /** The subtitled copy: ready, being made, not made yet, or the last attempt failed. */
  render: "ready" | "making" | "none" | "failed";
  error: string | null;
  /** Changes whenever the subtitled copy is remade (for previews). */
  version: string | null;
}

export async function subtitleState(id: number): Promise<SubtitleState> {
  const r = await load(id);
  if (!r || r.kind !== "video") throw new HttpError(400, "Only videos have subtitles.");
  const cues = cuesOf(r);
  const current = !!r.subs_storage_name && r.subs_hash === hashOf(cues, r.subtitle_style) && (await exists(r.subs_storage_name));
  return {
    on: r.subtitles_on,
    style: r.subtitle_style,
    cues,
    edited: r.subtitles !== null,
    timed: r.transcript_segments !== null || r.subtitles !== null,
    render: jobs.has(id) ? "making" : current ? "ready" : r.subs_error ? "failed" : "none",
    error: r.subs_error,
    version: current ? r.subs_hash : null,
  };
}

/**
 * Saves the team's choices. cues: null goes back to what was heard. db: inside the caller's transaction; the caller
 * then starts the subtitled copy (makeSubtitledSoon) once it's committed.
 */
export async function saveSubtitles(id: number, patch: { on?: boolean; style?: SubtitleStyle; cues?: Cue[] | null }, db?: Db) {
  const r = await one<Row>("SELECT id, kind FROM media WHERE id=$1", [id], db);
  if (!r || r.kind !== "video") throw new HttpError(400, "Only videos have subtitles.");
  const locked = await one(
    "SELECT 1 FROM posts p WHERE p.media_id=$1 AND (p.status IN ('publishing','published') OR EXISTS (SELECT 1 FROM post_targets t WHERE t.post_id=p.id AND t.status='published')) LIMIT 1",
    [id],
    db,
  );
  if (locked) throw new HttpError(409, "This video is already posted (or being posted), so its subtitles can't change.");
  const sets: string[] = [];
  const vals: unknown[] = [id];
  const set = (col: string, v: unknown) => {
    vals.push(v);
    sets.push(`${col}=$${vals.length}`);
  };
  if (patch.on !== undefined) set("subtitles_on", patch.on);
  if (patch.style !== undefined) set("subtitle_style", patch.style);
  if (patch.cues !== undefined) set("subtitles", patch.cues === null ? null : JSON.stringify(tidyCues(patch.cues).slice(0, MAX_CUES)));
  if (sets.length) await q(`UPDATE media SET ${sets.join(", ")}, subs_error=NULL WHERE id=$1`, vals, db);
  if (!db) await makeSubtitledSoon(id);
}

/** Starts making the subtitled copy now, so it's ready (and previewable) long before the post goes out. */
export async function makeSubtitledSoon(id: number) {
  const now = await load(id);
  if (now?.subtitles_on && cuesOf(now).length) void subtitledVideo(id).catch(() => undefined);
}

/**
 * The subtitled copy's file name, made if needed (one at a time). null when subtitles are off or there's nothing to
 * show; throws when ffmpeg fails.
 */
export function subtitledVideo(id: number): Promise<string | null> {
  let job = jobs.get(id);
  if (!job) {
    job = (async () => {
      const r = await load(id);
      if (!r || r.kind !== "video" || !r.subtitles_on) return null;
      const cues = cuesOf(r);
      if (!cues.length) return null;
      const hash = hashOf(cues, r.subtitle_style);
      if (r.subs_storage_name && r.subs_hash === hash && (await exists(r.subs_storage_name))) return r.subs_storage_name;
      const run = chain.then(() => render(r, cues, hash));
      chain = run.catch(() => undefined);
      return run;
    })().finally(() => jobs.delete(id));
    jobs.set(id, job);
  }
  return job;
}

const exists = (name: string) =>
  fs
    .stat(path.join(UPLOAD_DIR, path.basename(name)))
    .then((s) => s.size > 0)
    .catch(() => false);

async function render(r: Row, cues: Cue[], hash: string): Promise<string> {
  const src = path.join(UPLOAD_DIR, path.basename(r.storage_name));
  const name = `${randomUUID()}.mp4`;
  const out = path.join(UPLOAD_DIR, name);
  const ass = path.join(os.tmpdir(), `dm-subs-${randomUUID()}.ass`);
  const started = Date.now();
  try {
    const { width, height } = await probeSize(src);
    await fs.writeFile(ass, assFile(cues, r.subtitle_style, width, height), "utf8");
    await ffmpeg([
      "-hide_banner", "-nostdin", "-y",
      "-i", src,
      "-vf", `ass=${filterPath(ass)},format=yuv420p`,
      "-map", "0:v:0", "-map", "0:a:0?",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
      "-c:a", "aac", "-b:a", "160k",
      "-movflags", "+faststart",
      out,
    ]);
    const old = r.subs_storage_name;
    await q("UPDATE media SET subs_storage_name=$2, subs_hash=$3, subs_error=NULL WHERE id=$1", [r.id, name, hash]);
    if (old) await removeCopy(old);
    log.info("Added subtitles to a video", { mediaId: r.id, lines: cues.length, seconds: Math.round((Date.now() - started) / 1000) });
    return name;
  } catch (err) {
    await fs.rm(out, { force: true });
    const msg = errMsg(err).slice(0, 300);
    await q("UPDATE media SET subs_error=$2 WHERE id=$1", [r.id, msg]).catch(() => undefined);
    log.warn("Couldn't add subtitles to a video", { mediaId: r.id, error: msg });
    throw err;
  } finally {
    await fs.rm(ass, { force: true });
  }
}

/** Removes a subtitled copy and its TikTok copy. */
export async function removeCopy(name: string) {
  const base = path.basename(name);
  await Promise.all([fs.rm(path.join(UPLOAD_DIR, base), { force: true }), fs.rm(path.join(UPLOAD_DIR, tiktokCopyName(base)), { force: true })]);
}

// ---------------------------------------------------------------- the subtitle file (ASS)

const assTime = (ms: number) => {
  const cs = Math.max(0, Math.round(ms / 10));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
};

/** ASS colours are &HAABBGGRR (alpha 00 = solid). */
const STYLE: Record<SubtitleStyle, { primary: string; outline: string; back: string; border: 1 | 3; outlineW: number }> = {
  classic: { primary: "&H00FFFFFF", outline: "&H00000000", back: "&H80000000", border: 1, outlineW: 0.09 },
  box: { primary: "&H00FFFFFF", outline: "&H60000000", back: "&H60000000", border: 3, outlineW: 0.22 },
  yellow: { primary: "&H0000E5FF", outline: "&H00000000", back: "&H80000000", border: 1, outlineW: 0.09 },
};

export function assFile(cues: Cue[], style: SubtitleStyle, width: number, height: number): string {
  const s = STYLE[style] ?? STYLE.classic;
  const portrait = height > width;
  // Text size from the short side; lifted clear of the app buttons and caption that cover the bottom of vertical videos.
  const size = Math.round(Math.min(width, height) * (portrait ? 0.062 : 0.058));
  const marginV = Math.round(height * (portrait ? 0.2 : 0.07));
  const marginH = Math.round(width * 0.08);
  const outline = Math.max(2, Math.round(size * s.outlineW));
  const text = (t: string) => t.replace(/[{}]/g, "").replace(/\\/g, "/").replace(/\r?\n/g, "\\N");
  return [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,Arial,${size},${s.primary},${s.primary},${s.outline},${s.back},-1,0,0,0,100,100,0,0,${s.border},${outline},${s.border === 1 ? 1 : 0},2,${marginH},${marginH},${marginV},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...cues.map((c) => `Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Default,,0,0,0,,${text(c.text)}`),
    "",
  ].join("\n");
}

// ---------------------------------------------------------------- ffmpeg

function filterPath(p: string) {
  return `'${p.replace(/\\/g, "/").replace(/'/g, "'\\''").replace(/:/g, "\\:")}'`;
}

/** The picture's size as shown (rotation from phone videos applied). */
function probeSize(file: string): Promise<{ width: number; height: number }> {
  const probe = env.FFMPEG_PATH.replace(/ffmpeg(\.exe)?$/i, (m) => m.replace(/ffmpeg/i, "ffprobe"));
  return new Promise((resolve, reject) => {
    // stderr is ignored (not piped), so a chatty ffprobe can't fill a pipe nobody reads and hang; and it's stopped after
    // a minute, so one stuck probe can never hold up every subtitle render (and the posts waiting on them) behind it.
    const child = spawn(probe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:stream_side_data=rotation", "-of", "json", file], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    let outText = "";
    child.stdout.on("data", (d: Buffer) => (outText += d.toString()));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`ffprobe couldn't start (${e.message}).`));
    });
    child.on("close", (_code, signal) => {
      clearTimeout(timer);
      if (signal) return reject(new Error("Reading the video's size took over a minute; it was stopped."));
      try {
        const st = (JSON.parse(outText) as { streams?: { width?: number; height?: number; side_data_list?: { rotation?: number }[] }[] }).streams?.[0];
        if (!st?.width || !st.height) throw new Error("no video picture");
        const rot = Math.abs(Number(st.side_data_list?.find((d) => d.rotation != null)?.rotation ?? 0)) % 180;
        resolve(rot === 90 ? { width: st.height, height: st.width } : { width: st.width, height: st.height });
      } catch (err) {
        reject(new Error(`Couldn't read the video's size: ${errMsg(err)}`));
      }
    });
  });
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
      if (code === 0) return resolve();
      if (/No such filter: 'ass'/i.test(tail)) return reject(new Error("This ffmpeg can't draw subtitles (no libass). Install the full build: winget install Gyan.FFmpeg"));
      reject(new Error(signal ? `Adding subtitles stopped after ${TIMEOUT_MS / 60_000} minutes` : `ffmpeg exited with ${code}: ${tail.trim().split("\n").slice(-3).join(" ")}`));
    });
  });
}
