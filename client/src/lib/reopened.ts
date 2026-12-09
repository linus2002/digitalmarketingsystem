/**
 * A video's subtitles, cover or transcript changed while posts using it were in review, approved or scheduled: those
 * posts went back to draft and need approval again. Says so, so nobody expects them to still go out.
 */
export function reopenedNotice(toast: { err: (t: string, d?: string) => void }, n: number | undefined) {
  if (!n) return;
  toast.err(
    `${n} post${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} approval again`,
    "The video changed after review, so posts using it went back to draft and won't go out until they're approved again. Reload the post to see it.",
  );
}
