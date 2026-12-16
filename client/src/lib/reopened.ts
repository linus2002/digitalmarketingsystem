/**
 * A video's subtitles, cover or transcript changed while posts using it were in review, approved or scheduled: those
 * posts went back to draft and need approval again. Says so, so nobody expects them to still go out.
 */
/** A post the change sent back to draft: its version before and after. */
export type ReopenedPost = { id: number; before: string; after: string };

export function reopenedNotice(toast: { err: (t: string, d?: string) => void }, n: number | undefined, posts?: ReopenedPost[]) {
  // A change to the video that sent nothing back: an open post page reloads to show it. It doesn't take the post's new
  // version as its own (it could be a colleague's save), so unsaved edits there are saved through the usual conflict check.
  if (!n) {
    window.dispatchEvent(new CustomEvent("post-media-changed"));
    return;
  }
  // The post page listens for this and reloads, so it no longer shows the old status.
  // With each post's version before and after, so a page showing one takes exactly that new version as its own.
  window.dispatchEvent(new CustomEvent<ReopenedPost[]>("posts-reopened", { detail: posts ?? [] }));
  toast.err(
    `${n} post${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} approval again`,
    "The video changed after review, so posts using it went back to draft and won't go out until they're approved again.",
  );
}
