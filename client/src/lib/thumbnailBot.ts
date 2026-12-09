// Thumbnail Bot: picks a cover frame for an uploaded video. It runs in the browser (which can already decode the
// video), so the server needs no video tools. It looks at frames spread across the video and scores each one:
// sharp, well lit, with contrast and some colour beats blurry, dark, washed-out or blank (fades, black frames).
// The cover keeps the video's own shape, so a portrait video gets a portrait cover and a landscape one a landscape cover.

export interface Frame {
  timeMs: number;
  /** Small JPG preview (data URL) for the chooser. */
  preview: string;
  score: number;
}

export interface Scan {
  durationMs: number;
  width: number;
  height: number;
  frames: Frame[];
  /** Index of the best frame in frames. */
  best: number;
}

const PREVIEW_EDGE = 320;
const SCORE_EDGE = 96;
const COVER_EDGE = 1920;
const SEEK_TIMEOUT = 10_000;

const UNREADABLE = "This browser can't read the frames of this video (some MOV files from iPhones use a format browsers can't show). Upload your own cover instead.";

interface Opened {
  video: HTMLVideoElement;
  close(): void;
}

function open(src: string, signal?: AbortSignal): Promise<Opened> {
  return new Promise((resolve, reject) => {
    // Stopped before it started: don't load the video at all.
    if (signal?.aborted) return reject(new Error("Stopped."));
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    const close = () => {
      video.removeAttribute("src");
      video.load();
    };
    const fail = (msg: string) => {
      cleanup();
      close();
      reject(new Error(msg));
    };
    const onMeta = () => {
      cleanup();
      if (!video.videoWidth || !video.videoHeight) return fail(UNREADABLE);
      resolve({ video, close });
    };
    const onError = () => fail(UNREADABLE);
    const onAbort = () => fail("Stopped.");
    const timer = window.setTimeout(() => fail("The video took too long to load. Try again."), 30_000);
    function cleanup() {
      window.clearTimeout(timer);
      video.removeEventListener("loadeddata", onMeta);
      video.removeEventListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
    }
    video.addEventListener("loadeddata", onMeta);
    video.addEventListener("error", onError);
    signal?.addEventListener("abort", onAbort);
    video.src = src;
  });
}

function seek(video: HTMLVideoElement, sec: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      window.clearTimeout(timer);
      video.removeEventListener("seeked", done);
      video.removeEventListener("error", broke);
    };
    const done = () => {
      stop();
      resolve();
    };
    // The video can't be decoded at this point: say so straight away instead of waiting out the timeout.
    const broke = () => {
      stop();
      reject(new Error(UNREADABLE));
    };
    const timer = window.setTimeout(() => {
      stop();
      reject(new Error("The video stopped responding while looking for a cover. Try again."));
    }, SEEK_TIMEOUT);
    video.addEventListener("seeked", done);
    video.addEventListener("error", broke);
    video.currentTime = sec;
  });
}

function draw(video: HTMLVideoElement, maxEdge: number): HTMLCanvasElement {
  const { videoWidth: w, videoHeight: h } = video;
  const k = Math.min(1, maxEdge / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(h * k));
  c.getContext("2d")!.drawImage(video, 0, 0, c.width, c.height);
  return c;
}

/** Higher is a better cover. Roughly 0-100. */
export function scoreFrame(c: HTMLCanvasElement): number {
  const { width: w, height: h } = c;
  const px = c.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, h).data;
  const n = w * h;
  const luma = new Float32Array(n);
  let sum = 0;
  let rg = 0;
  let yb = 0;
  let rg2 = 0;
  let yb2 = 0;
  for (let i = 0; i < n; i++) {
    const r = px[i * 4];
    const g = px[i * 4 + 1];
    const b = px[i * 4 + 2];
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    luma[i] = y;
    sum += y;
    const a = r - g;
    const d = 0.5 * (r + g) - b;
    rg += a;
    yb += d;
    rg2 += a * a;
    yb2 += d * d;
  }
  const mean = sum / n;
  let varSum = 0;
  for (let i = 0; i < n; i++) varSum += (luma[i] - mean) ** 2;
  const contrast = Math.sqrt(varSum / n); // 0..~128
  // Sharpness: average strength of the Laplacian (edges and detail). Blurry, moving frames score low.
  let lap = 0;
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      lap += Math.abs(4 * luma[i] - luma[i - 1] - luma[i + 1] - luma[i - w] - luma[i + w]);
    }
  const sharp = lap / Math.max(1, (w - 2) * (h - 2)); // 0..~60
  // Colourfulness (Hasler & Süsstrunk).
  const mrg = rg / n;
  const myb = yb / n;
  const colour = Math.sqrt(Math.max(0, rg2 / n - mrg * mrg) + Math.max(0, yb2 / n - myb * myb)) + 0.3 * Math.hypot(mrg, myb); // 0..~100
  let score = Math.min(sharp, 40) * 1.2 + Math.min(contrast, 70) * 0.5 + Math.min(colour, 80) * 0.15;
  if (mean < 40) score -= (40 - mean) * 1.5; // too dark (fade to black)
  if (mean > 220) score -= (mean - 220) * 1.5; // washed out (fade to white)
  if (contrast < 15) score -= 25; // nearly blank
  return score;
}

/**
 * The video's length. Some recordings (browser and screen recorders' WebM) report "Infinity" until the end has been
 * read: jumping far past the end makes the browser find it, then the real length is known.
 */
async function realDuration(video: HTMLVideoElement): Promise<number> {
  if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
  try {
    await seek(video, 1e7);
  } catch {
    return 0;
  }
  const d = video.duration;
  return Number.isFinite(d) && d > 0 ? d : 0;
}

/** Looks at `count` frames spread across the video and scores them. */
export async function scanVideo(src: string, opts: { count?: number; signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {}): Promise<Scan> {
  const count = opts.count ?? 12;
  const { video, close } = await open(src, opts.signal);
  try {
    const duration = await realDuration(video);
    // Skip the very start and end: they are often black, titles or a fade.
    const times =
      duration <= 1
        ? [0]
        : Array.from({ length: count }, (_, i) => {
            const from = Math.min(0.5, duration * 0.05);
            const to = duration * 0.92;
            return from + ((to - from) * i) / Math.max(1, count - 1);
          });
    const frames: Frame[] = [];
    for (const [i, t] of times.entries()) {
      if (opts.signal?.aborted) throw new Error("Stopped.");
      await seek(video, t);
      frames.push({
        timeMs: Math.round(t * 1000),
        preview: draw(video, PREVIEW_EDGE).toDataURL("image/jpeg", 0.8),
        score: scoreFrame(draw(video, SCORE_EDGE)),
      });
      opts.onProgress?.(i + 1, times.length);
    }
    let best = 0;
    frames.forEach((f, i) => {
      if (f.score > frames[best].score) best = i;
    });
    return { durationMs: Math.round(duration * 1000), width: video.videoWidth, height: video.videoHeight, frames, best };
  } finally {
    close();
  }
}

/** The frame at timeMs, full size (up to 1920 px on the long side), as a JPG file ready to upload. */
export async function frameFile(src: string, timeMs: number, name = "cover"): Promise<File> {
  const { video, close } = await open(src);
  try {
    await seek(video, timeMs / 1000);
    const c = draw(video, COVER_EDGE);
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/jpeg", 0.9));
    if (!blob) throw new Error("The frame couldn't be saved as an image.");
    return new File([blob], `${name.replace(/\.[^.]+$/, "")}-cover.jpg`, { type: "image/jpeg" });
  } finally {
    close();
  }
}

/** The video's width and height in pixels. */
export async function videoSize(src: string): Promise<{ width: number; height: number }> {
  const { video, close } = await open(src);
  try {
    return { width: video.videoWidth, height: video.videoHeight };
  } finally {
    close();
  }
}

export const fmtTime = (ms: number) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
