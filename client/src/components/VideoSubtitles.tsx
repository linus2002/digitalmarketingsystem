import { useEffect, useRef, useState } from "react";
import { reopenedNotice } from "../lib/reopened";
import { api } from "../lib/api";
import { fmtTime } from "../lib/thumbnailBot";
import { Icon } from "./Icons";
import { useToast } from "./Toast";
import { Button, Seg, Switch } from "./ui";

// Burned-in subtitles under an uploaded video: what's said in it, written into the picture (most people watch with
// the sound off). The lines come from what the Caption Bot heard; the team can fix any of them. The subtitled copy is
// made on the server and sent instead of the original to every platform.

interface Cue {
  start: number;
  end: number;
  text: string;
}
type Style = "classic" | "box" | "yellow";
interface State {
  on: boolean;
  style: Style;
  cues: Cue[];
  edited: boolean;
  timed: boolean;
  render: "ready" | "making" | "none" | "failed";
  error: string | null;
  version: string | null;
}

const STYLES: { value: Style; label: string }[] = [
  { value: "classic", label: "White, outlined" },
  { value: "box", label: "White on dark box" },
  { value: "yellow", label: "Yellow, outlined" },
];

export function VideoSubtitles({ videoId, disabled }: { videoId: number; disabled?: boolean }) {
  const toast = useToast();
  const [s, setS] = useState<State | null>(null);
  const [lines, setLines] = useState<Cue[]>([]);
  const [editing, setEditing] = useState(false);
  // The poll below is a closure made once per load: it reads this ref so it sees the current "editing", not the one
  // from when polling started (otherwise lines being edited were replaced every 5 s while the video was being made).
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [poll, setPoll] = useState(0);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Checking every 5 s, but not for ever: after about 20 minutes it stops (Listen again or reopening starts it anew).
    let tries = 0;
    const load = async () => {
      if (++tries > 240) return;
      try {
        const r = await api<State>(`/media/${videoId}/subtitles`);
        if (!alive) return;
        setS(r);
        setLines((cur) => (editingRef.current && cur.length ? cur : r.cues));
        // While the subtitled copy is being made, or the video hasn't been listened to yet, check again shortly.
        if (r.render === "making" || (r.on && !r.timed)) timer = setTimeout(load, 5000);
      } catch {
        if (alive) timer = setTimeout(load, 15000);
      }
    };
    void load();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoId, poll]);

  async function save(body: { on?: boolean; style?: Style; cues?: Cue[] | null }, done?: string) {
    setBusy(true);
    try {
      const r = await api<State & { reopened?: number }>(`/media/${videoId}/subtitles`, { method: "PUT", body });
      reopenedNotice(toast, r.reopened);
      setS(r);
      // Lines being corrected stay as typed when only the style or the on/off switch changed.
      if (body.cues !== undefined || !editingRef.current) setLines(r.cues);
      if (done) toast.ok(done);
      setPoll((n) => n + 1);
    } catch (e) {
      toast.err("Couldn't save the subtitles", (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function listenAgain() {
    setBusy(true);
    try {
      const r = await api<{ reopened?: number }>(`/media/${videoId}/transcript`, { method: "PUT", body: { listen: true } });
      reopenedNotice(toast, r.reopened);
      toast.ok("Listening again", "The subtitle lines appear here when it's done (a few minutes).");
      setPoll((n) => n + 1);
    } catch (e) {
      toast.err("Couldn't start listening", (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!s) return null;
  const changed = JSON.stringify(lines) !== JSON.stringify(s.cues);
  const status = !s.on
    ? "Off. Most people watch with the sound off: subtitles show what's said."
    : !s.timed
      ? "Waiting for the Caption Bot to listen to the video."
      : !s.cues.length
        ? "Nobody speaks in this video, so there's nothing to show."
        : s.render === "making"
          ? "Adding the subtitles to the video… (about a minute)"
          : s.render === "failed"
            ? `Couldn't add them: ${s.error ?? "unknown error"}. The video posts without subtitles.`
            : s.render === "ready"
              ? `${s.cues.length} lines, written into the video that gets posted.`
              : "They're added when the post goes out.";

  return (
    <div className="vcover vsubs">
      <div className="vcover-head">
        <span className="vcover-ico">
          <Icon name="msg" />
        </span>
        <div className="grow">
          <b>Subtitles</b>
          <span className="vcover-what" role="status">
            {status}
          </span>
        </div>
        {!disabled && <Switch label="Add to the video" checked={s.on} disabled={busy} onChange={(v) => void save({ on: v })} />}
      </div>

      {s.on && (
        <>
          {!s.timed && !disabled && (
            <div className="vcover-acts">
              <span className="vcover-what">This video was listened to before subtitles existed, so the lines have no timings yet.</span>
              <Button size="sm" variant="soft" loading={busy} onClick={() => void listenAgain()}>
                Listen again
              </Button>
            </div>
          )}
          {s.cues.length > 0 && (
            <>
              {!disabled && <Seg label="Subtitle style" value={s.style} options={STYLES} onChange={(v) => {
                    // One change at a time, so two saves can't land out of order.
                    if (!busy) void save({ style: v });
                  }} />}
              <div className="vcover-acts">
                <Button size="sm" variant="quiet" icon="edit" onClick={() => setEditing((v) => !v)}>
                  {editing ? "Hide the lines" : disabled ? "See the lines" : "Fix the lines"}
                </Button>
                {s.render === "ready" && s.version && (
                  <Button size="sm" variant="quiet" icon="eye" onClick={() => setPreview((v) => !v)}>
                    {preview ? "Hide preview" : "Preview"}
                  </Button>
                )}
                {s.edited && !disabled && (
                  <Button size="sm" variant="quiet" icon="refresh" disabled={busy} onClick={() => void save({ cues: null }, "Back to what the Caption Bot heard")}>
                    Undo my changes
                  </Button>
                )}
              </div>
            </>
          )}
          {preview && s.render === "ready" && s.version && (
            <video className="media-prev" src={`/api/media/${videoId}/subtitled?v=${s.version}`} controls preload="metadata" />
          )}
          {editing && (
            <div className="vsubs-lines">
              {lines.map((c, i) => (
                <label key={i} className="vsubs-line">
                  <span className="vsubs-time">{fmtTime(c.start)}</span>
                  <input
                    className="input"
                    value={c.text}
                    maxLength={200}
                    readOnly={disabled}
                    aria-label={`Line at ${fmtTime(c.start)}`}
                    onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))}
                  />
                </label>
              ))}
              {!disabled && (
                <div className="vcover-acts">
                  <Button size="sm" variant="soft" loading={busy} disabled={!changed} onClick={() => void save({ cues: lines.filter((c) => c.text.trim()) }, "Subtitles saved")}>
                    Save the lines
                  </Button>
                  <span className="vcover-what">Clear a line to remove it. Fix names and medicines the bot misheard.</span>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
