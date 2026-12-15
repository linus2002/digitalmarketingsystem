/**
 * A video's subtitles, cover or transcript changed while posts using it were in review, approved or scheduled: those
 * posts went back to draft and need approval again. Says so, so nobody expects them to still go out.
 */
export function reopenedNotice(toast: { err: (t: string, d?: string) => void }, n: number | undefined) {
  // A change to the video that sent nothing back: an open post page still reloads and takes the post's new version as
  // its own, so its next save isn't refused as someone else's change. (posts-reopened below does the same.)
  if (!n) {
    window.dispatchEvent(new CustomEvent("post-media-changed"));
    return;
  }
  // The post page listens for this and reloads, so it no longer shows the old status.
  window.dispatchEvent(new CustomEvent("posts-reopened"));
  toast.err(
    `${n} post${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} approval again`,
    "The video changed after review, so posts using it went back to draft and won't go out until they're approved again.",
  );
}
