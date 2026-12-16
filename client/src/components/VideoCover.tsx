import { useEffect, useRef, useState } from "react";
import { reopenedNotice, type ReopenedPost } from "../lib/reopened";
import { api } from "../lib/api";
import { fmtTime, frameFile, scanVideo, videoSize, type Scan } from "../lib/thumbnailBot";
import { Icon } from "./Icons";
import { mediaSrc, uploadMedia } from "./MediaUpload";
import { Button } from "./ui";
import { useToast } from "./Toast";

// The Thumbnail Bot's corner of a video upload: the cover it picked, with "Change it" (choose another frame) and
// "Upload your own". The cover is saved with the video right away and goes with it into every post that uses it.

interface Cover {
  coverId: number | null;
  timeMs: number | null;
  byBot: boolean;
}

const COVER_TYPES = ["image/jpeg", "image/png"];
const COVER_MAX = 10 * 1024 * 1024;

const shape = (w: number, h: number) => (w > h * 1.05 ? "landscape" : h > w * 1.05 ? "portrait" : "square");

export function VideoCover({ videoId, videoName, autoRun, disabled }: { videoId: number; videoName?: string; autoRun?: boolean; disabled?: boolean }) {
  const [cover, setCover] = useState<Cover | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [warn, setWarn] = useState<string | null>(null);
  const [scan, setScan] = useState<Scan | null>(null);
  const [choosing, setChoosing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const abort = useRef<AbortController | null>(null);
  const ran = useRef(false);
  const src = mediaSrc(videoId);

  useEffect(() => () => abort.current?.abort(), []);

  async function save(next: Cover) {
    const r = await api<{ cover: Cover; reopened?: number; reopenedPosts?: ReopenedPost[] }>(`/media/${videoId}/cover`, { method: "PUT", body: next });
    reopenedNotice(toast, r.reopened, r.reopenedPosts);
    setCover(r.cover);
  }

  async function getScan(): Promise<Scan> {
    if (scan) return scan;
    abort.current?.abort();
    const ctl = new AbortController();
    abort.current = ctl;
    const s = await scanVideo(src, { signal: ctl.signal, onProgress: (d, t) => setBusy(`Thumbnail Bot is looking at the video… ${d}/${t}`) });
    setScan(s);
    return s;
  }

  async function applyFrame(timeMs: number, byBot: boolean) {
    setBusy("Saving the cover…");
    const file = await frameFile(src, timeMs, videoName || "video");
    const up = await uploadMedia(file);
    await save({ coverId: up.id, timeMs, byBot });
    setWarn(null);
  }

  async function run(job: () => Promise<void>) {
    setError(null);
    try {
      await job();
    } catch (e) {
      if ((e as Error).message !== "Stopped.") setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const botPick = () =>
    run(async () => {
      setBusy("Thumbnail Bot is looking at the video…");
      const s = await getScan();
      await applyFrame(s.frames[s.best].timeMs, true);
      setChoosing(false);
    });

  const openChooser = () =>
    run(async () => {
      setChoosing(true);
      await getScan();
    });

  const pickFrame = (timeMs: number) =>
    run(async () => {
      await applyFrame(timeMs, false);
      setChoosing(false);
    });

  const takeOwn = (file: File | undefined) =>
    run(async () => {
      if (input.current) input.current.value = "";
      if (!file) return;
      if (!COVER_TYPES.includes(file.type)) throw new Error("Use a JPG or PNG image for the cover.");
      if (file.size > COVER_MAX) throw new Error("Cover images can be up to 10 MB.");
      setBusy("Uploading your cover…");
      // Same shape as the video? A landscape cover on a portrait video gets cropped by the platforms.
      const img = await createImageBitmap(file).catch(() => null);
      const vid = scan ?? (await videoSize(src).catch(() => null));
      let note: string | null = null;
      if (img && vid && shape(img.width, img.height) !== shape(vid.width, vid.height))
        note = `This image is ${shape(img.width, img.height)} but the video is ${shape(vid.width, vid.height)}. The platforms may crop it.`;
      img?.close();
      const up = await uploadMedia(file);
      await save({ coverId: up.id, timeMs: null, byBot: false });
      setChoosing(false);
      setWarn(note);
    });

  const remove = () =>
    run(async () => {
      setBusy("Removing…");
      await save({ coverId: null, timeMs: null, byBot: false });
      setWarn(null);
    });

  // Load the current cover; a freshly uploaded video without one gets the Thumbnail Bot's pick straight away.
  useEffect(() => {
    let live = true;
    // A scan still running for the previous video must not land its frames on this one.
    abort.current?.abort();
    abort.current = null;
    setBusy(null);
    setCover(null);
    setScan(null);
    setChoosing(false);
    ran.current = false;
    api<{ cover: Cover }>(`/media/${videoId}/cover`)
      .then((r) => {
        if (!live) return;
        setCover(r.cover);
        if (autoRun && !disabled && !r.cover.coverId && !ran.current) {
          ran.current = true;
          void botPick();
        }
      })
      .catch((e) => live && setError((e as Error).message));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoId]);

  const what = !cover?.coverId
    ? "No cover yet. Without one, each platform picks its own."
    : cover.timeMs != null
      ? `${cover.byBot ? "Picked by the Thumbnail Bot" : "Frame you chose"} at ${fmtTime(cover.timeMs)}`
      : "Your own image. TikTok can only use a frame of the video, so it picks its own there.";

  return (
    <div className="vcover">
      <div className="vcover-head">
        <span className="vcover-ico">
          <Icon name="bot" />
        </span>
        {cover?.coverId ? <img className="vcover-img" src={mediaSrc(cover.coverId)} alt="Video cover" /> : null}
        <div className="grow">
          <b>Cover</b>
          <span className="vcover-what">{busy ?? what}</span>
        </div>
        {!disabled && (
          <div className="vcover-acts">
            {cover?.coverId ? (
              <Button size="sm" variant="quiet" disabled={!!busy} onClick={() => (choosing ? setChoosing(false) : openChooser())}>
                {choosing ? "Close" : "Change it"}
              </Button>
            ) : (
              <Button size="sm" variant="soft" icon="spark" loading={!!busy && !choosing} disabled={!!busy} onClick={botPick}>
                Pick a cover
              </Button>
            )}
            <Button size="sm" variant="quiet" disabled={!!busy} onClick={() => input.current?.click()}>
              Upload your own
            </Button>
            {cover?.coverId ? (
              <Button size="sm" variant="quiet" icon="trash" disabled={!!busy} onClick={remove} aria-label="Remove cover" />
            ) : null}
          </div>
        )}
      </div>
      {choosing && (
        <div className="vcover-pick">
          {!scan ? (
            <span className="vcover-what">{busy ?? "Loading frames…"}</span>
          ) : (
            <>
              <div className="vcover-grid">
                {scan.frames.map((f, i) => (
                  <button
                    key={f.timeMs}
                    type="button"
                    className={`vcover-frame ${cover?.timeMs === f.timeMs ? "on" : ""}`}
                    disabled={!!busy}
                    onClick={() => pickFrame(f.timeMs)}
                    title={`Use the frame at ${fmtTime(f.timeMs)}`}
                  >
                    <img src={f.preview} alt={`Frame at ${fmtTime(f.timeMs)}`} />
                    <span>
                      {fmtTime(f.timeMs)}
                      {i === scan.best ? " · Bot's pick" : ""}
                    </span>
                  </button>
                ))}
              </div>
              <span className="media-hint">Click a frame to use it. The cover is saved with the video right away.</span>
            </>
          )}
        </div>
      )}
      {warn && <span className="vcover-warn">{warn}</span>}
      {error && <span className="media-err">{error}</span>}
      <input ref={input} type="file" accept={COVER_TYPES.join(",")} hidden onChange={(e) => void takeOwn(e.target.files?.[0])} aria-label="Upload your own cover" />
    </div>
  );
}
