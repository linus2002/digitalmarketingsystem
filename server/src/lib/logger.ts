import fs from "node:fs";
import path from "node:path";

type Level = "debug" | "info" | "warn" | "error";

// Besides the console, every line goes to a file per day in logs/ (project folder, or LOG_DIR), kept for 30 days, so
// the history survives a closed window or a restart. Writing is best effort: a full disk never stops the app.
export const LOG_DIR = process.env.LOG_DIR || path.resolve(import.meta.dirname, "../../../logs");
const KEEP_DAYS = 30;
let stream: fs.WriteStream | null = null;
let streamDay = "";
const phDay = () => new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);

function fileFor(): fs.WriteStream | null {
  const day = phDay();
  if (stream && streamDay === day) return stream;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    stream?.end();
    stream = fs.createWriteStream(path.join(LOG_DIR, `app-${day}.log`), { flags: "a" });
    stream.on("error", () => {
      stream = null;
    });
    streamDay = day;
    // A new day: remove files older than KEEP_DAYS.
    const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
    for (const f of fs.readdirSync(LOG_DIR)) {
      const m = f.match(/^app-(\d{4}-\d{2}-\d{2})\.log$/);
      if (m && Date.parse(m[1]) < cutoff) fs.rmSync(path.join(LOG_DIR, f), { force: true });
    }
  } catch {
    stream = null;
  }
  return stream;
}

const SECRET_KEY = /token|secret|password|authorization|cookie|access_token|apikey|api_key/i;

function scrub(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== "object") {
    if (typeof value === "string") return value.replace(/access_token=[^&\s"]+/gi, "access_token=[redacted]");
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY.test(k) ? "[redacted]" : scrub(v, depth + 1);
  }
  return out;
}

function write(level: Level, msg: string, meta?: Record<string, unknown>) {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...(meta ? (scrub(meta) as object) : {}) });
  if (level === "error" || level === "warn") console.error(line);
  else console.log(line);
  fileFor()?.write(`${line}
`);
}

export const log = {
  debug: (msg: string, meta?: Record<string, unknown>) => process.env.LOG_DEBUG && write("debug", msg, meta),
  info: (msg: string, meta?: Record<string, unknown>) => write("info", msg, meta),
  warn: (msg: string, meta?: Record<string, unknown>) => write("warn", msg, meta),
  error: (msg: string, meta?: Record<string, unknown>) => write("error", msg, meta),
};

export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
