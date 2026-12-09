import { useRef, useState } from "react";
import { mediaSrc, uploadMedia } from "./MediaUpload";
import { useToast } from "./Toast";
import { Button, IconButton } from "./ui";

// More images after the post's main image: a carousel on Instagram (swipe through), several photos in one post on
// Facebook. Other platforms post the first image only.

export const GALLERY_MAX = 9;

export function GalleryPicker({ ids, onChange, disabled }: { ids: number[]; onChange: (ids: number[]) => void; disabled?: boolean }) {
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  /** The list as it is now: images removed while others were uploading stay removed. */
  const latest = useRef(ids);
  latest.current = ids;

  async function add(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true);
    // One failed upload doesn't stop the rest: they carry on, and the failures are listed at the end.
    const failed: string[] = [];
    let lastError = "";
    try {
      for (const f of [...files].slice(0, GALLERY_MAX - ids.length)) {
        if (!/^image\/(jpeg|png|gif)$/.test(f.type)) {
          toast.err(`${f.name} isn't an image`, "A carousel can only have JPG, PNG or GIF images.");
          continue;
        }
        try {
          const m = await uploadMedia(f);
          if (m.kind === "image" && latest.current.length < GALLERY_MAX) {
            latest.current = [...latest.current, m.id];
            onChange(latest.current);
          }
        } catch (e) {
          failed.push(f.name);
          lastError = (e as Error).message;
        }
      }
      if (failed.length === 1) toast.err(`Couldn't upload ${failed[0]}`, lastError);
      else if (failed.length > 1) toast.err(`Couldn't upload ${failed.length} images`, `${failed.join(", ")}. ${lastError}`);
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  }

  const move = (i: number, d: -1 | 1) => {
    const n = [...ids];
    [n[i], n[i + d]] = [n[i + d], n[i]];
    onChange(n);
  };

  return (
    <div className="gallery">
      <div className="spread">
        <span className="lab-sm">More images {ids.length ? `(${ids.length + 1} in all)` : ""}</span>
        {!disabled && ids.length < GALLERY_MAX && (
          <Button size="sm" variant="quiet" icon="plus" loading={busy} onClick={() => input.current?.click()}>
            Add images
          </Button>
        )}
      </div>
      {ids.length ? (
        <div className="gallery-grid">
          {ids.map((id, i) => (
            <figure key={id} className="gallery-item">
              <img src={mediaSrc(id)} alt={`Image ${i + 2}`} />
              <figcaption>
                <span>{i + 2}</span>
                {!disabled && (
                  <span className="gallery-acts">
                    {i > 0 && <IconButton icon="chev-l" label="Move earlier" onClick={() => move(i, -1)} />}
                    {i < ids.length - 1 && <IconButton icon="chev-r" label="Move later" onClick={() => move(i, 1)} />}
                    <IconButton icon="x" label="Remove" onClick={() => onChange(ids.filter((x) => x !== id))} />
                  </span>
                )}
              </figcaption>
            </figure>
          ))}
        </div>
      ) : (
        <p className="note mt0">Add up to {GALLERY_MAX} more to make a carousel on Instagram and a multi-photo post on Facebook. Other platforms show the first image.</p>
      )}
      <input ref={input} type="file" accept="image/jpeg,image/png,image/gif" multiple hidden onChange={(e) => void add(e.target.files)} aria-label="Add images" />
    </div>
  );
}
