import { useEffect, useState } from "react";
import { reopenedNotice, type ReopenedPost } from "../lib/reopened";
import { api } from "../lib/api";
import { useToast } from "./Toast";
import { Button, TextArea } from "./ui";

// What the Caption Bot heard in a video (speech to text on the server). Shown under an uploaded video in the post
// editor: the team can fix misheard names and medicines before the bot writes, or ask it to listen again.

interface TranscriptState {
  state: "done" | "listening" | "waiting" | "failed" | "off";
  transcript: string | null;
  error: string | null;
  problem?: string;
}

export function VideoTranscript({ mediaId, canEdit = true }: { mediaId: number; canEdit?: boolean }) {
  const toast = useToast();
  const [t, setT] = useState<TranscriptState | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  /** Bumped after "Listen again" so the panel starts checking (and polling) again. */
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const r = await api<TranscriptState>(`/media/${mediaId}/transcript`);
        if (!alive) return;
        setT(r);
        if (r.state === "done") setText(r.transcript ?? "");
        // Still listening: check again shortly (it takes a few times the video's length on CPU).
        if (r.state === "listening" || r.state === "waiting") timer = setTimeout(load, 5000);
      } catch {
        if (alive) timer = setTimeout(load, 15000);
      }
    };
    void load();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [mediaId, reload]);

  async function save(body: { transcript?: string; listen?: boolean }) {
    setBusy(true);
    try {
      const r = await api<{ reopened?: number; reopenedPosts?: ReopenedPost[] }>(`/media/${mediaId}/transcript`, { method: "PUT", body });
      reopenedNotice(toast, r.reopened, r.reopenedPosts);
      if (body.listen) {
        setT({ state: "listening", transcript: null, error: null });
        setReload((n) => n + 1);
      } else {
        setT((x) => (x ? { ...x, transcript: body.transcript ?? "" } : x));
        toast.ok("Transcript saved", "The Caption Bot uses your version from the next caption.");
      }
    } catch (e) {
      toast.err("Couldn't save", (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!t) return <p className="note mt0">Checking what the Caption Bot heard…</p>;
  if (t.state === "off") return <p className="note mt0">The Caption Bot can't listen to videos yet: {t.problem}</p>;
  if (t.state === "listening" || t.state === "waiting")
    return (
      <p className="note mt0" role="status">
        🎧 The Caption Bot is listening to this video. It can take a few minutes; you can keep working.
      </p>
    );
  if (t.state === "failed")
    return (
      <div className="spread">
        <p className="note mt0">The Caption Bot couldn't listen to this video ({t.error}). It will write from your notes.</p>
        {canEdit && (
          <Button size="sm" variant="soft" loading={busy} onClick={() => save({ listen: true })}>
            Try again
          </Button>
        )}
      </div>
    );

  const changed = text.trim() !== (t.transcript ?? "").trim();
  if (!t.transcript && !changed && !canEdit) return <p className="note mt0">The Caption Bot listened: nobody speaks in this video.</p>;
  return (
    <div className="stackv" style={{ gap: 8 }}>
      <TextArea
        label="What's said in the video"
        optional
        value={text}
        rows={4}
        readOnly={!canEdit}
        onChange={(e) => setText(e.target.value)}
        placeholder="Nobody speaks in this video (music only). Type what it says if that's wrong."
        hint="Heard by the Caption Bot on this computer. It writes the caption from this and your notes. Fix any misheard names or medicines."
      />
      {canEdit && (
        <div className="row" style={{ gap: 8 }}>
          <Button size="sm" variant="soft" loading={busy} disabled={!changed || text.length > 6000} onClick={() => save({ transcript: text })}>
            Save transcript
          </Button>
          <Button size="sm" variant="quiet" disabled={busy} onClick={() => save({ listen: true })}>
            Listen again
          </Button>
        </div>
      )}
    </div>
  );
}
