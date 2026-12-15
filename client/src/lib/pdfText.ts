// Plain text from a PDF, read in the browser with Mozilla's pdf.js (loaded only when someone picks a PDF, so it
// doesn't slow down the page). A PDF has no paragraphs, only text placed on the page, so lines are rebuilt from the
// text positions, and a bigger-than-usual gap between lines is taken as a blank line. Like the Word reader, each
// caption (text between blank lines) is separated with "---" so the Style Bot learns each one on its own.

interface Piece {
  str: string;
  hasEOL: boolean;
  transform: number[];
  height: number;
}

/** Most PDFs of captions are a few pages; beyond this the Style Bot can't use the text anyway. */
const MAX_PAGES = 60;

/**
 * `onNote` hears anything the person should know about the reading, e.g. that a long PDF was only partly read.
 * Show it to them (a toast); otherwise pages past the limit are left out without anyone knowing.
 */
export async function pdfText(file: File, opts: { onNote?: (note: string) => void } = {}): Promise<string> {
  const [pdfjs, worker] = await Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")]);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;

  let doc;
  try {
    doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (name === "PasswordException") throw new Error("This PDF is password-protected. Save a copy without the password and try again.");
    throw new Error("This isn't a PDF the browser can read. Save it again as a PDF, or as Word or .txt.");
  }

  if (doc.numPages > MAX_PAGES)
    opts.onNote?.(`Only the first ${MAX_PAGES} pages of ${doc.numPages} were read. Split the PDF to use the rest.`);
  const lines: string[] = [];
  try {
    for (let n = 1; n <= Math.min(doc.numPages, MAX_PAGES); n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      let line = "";
      let lastY: number | null = null;
      let lastH = 0;
      const endLine = () => {
        lines.push(line.replace(/\s+/g, " ").trim());
        line = "";
      };
      for (const raw of content.items) {
        if (!("str" in raw)) continue; // marked-content markers, not text
        const it = raw as Piece;
        const y = it.transform[5];
        const h = it.height || Math.abs(it.transform[3]) || 10;
        if (lastY !== null && Math.abs(lastY - y) > Math.max(h, lastH) * 0.5) {
          // A new line. A gap of about two lines or more is a blank line between captions.
          if (line.trim()) endLine();
          if (Math.abs(lastY - y) > Math.max(h, lastH) * 1.9 && lines.length && lines[lines.length - 1] !== "") lines.push("");
        }
        line += it.str;
        lastY = y;
        lastH = h;
        if (it.hasEOL && line.trim()) endLine();
      }
      if (line.trim()) endLine();
      // A page whose text stops well above the bottom margin ended with a whole caption (the next page starts a new
      // one). Text that runs to the bottom may be a caption continuing on the next page, so it's kept together.
      const pageHeight = page.getViewport({ scale: 1 }).height;
      if (lastY !== null && lastY > pageHeight * 0.18 && lines.length && lines[lines.length - 1] !== "") lines.push("");
      page.cleanup();
    }
  } finally {
    void doc.loadingTask.destroy();
  }

  const captions: string[] = [];
  let cur: string[] = [];
  for (const l of lines) {
    if (l) cur.push(l);
    else if (cur.length) {
      captions.push(cur.join("\n"));
      cur = [];
    }
  }
  if (cur.length) captions.push(cur.join("\n"));
  const text = captions.join("\n---\n").trim();
  if (!text) throw new Error("No text found in this PDF. It may be a scanned picture: copy the captions in as text instead.");
  return text;
}
