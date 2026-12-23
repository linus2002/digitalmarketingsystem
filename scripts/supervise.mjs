// Keeps the API running: starts it, and if it ever stops unexpectedly, starts it again after a short pause
// (1, 2, 4 … up to 30 seconds). Stopping it on purpose (Ctrl+C) stops both.
// Usage (from server/): node ../scripts/supervise.mjs node dist/index.js
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Crashes are written down (logs/supervisor.log) and left as a note (logs/.crashed) that the API turns into an alert
// for the administrators when it's back, so a crash never goes unnoticed.
const LOG_DIR = process.env.LOG_DIR || path.resolve(import.meta.dirname, "../logs");
function noteCrash(reason) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(path.join(LOG_DIR, "supervisor.log"), `${new Date().toISOString()} The API stopped unexpectedly (${reason}); restarting.
`);
    fs.writeFileSync(path.join(LOG_DIR, ".crashed"), JSON.stringify({ at: new Date().toISOString(), reason }));
  } catch {
    /* best effort */
  }
}

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  console.error("Usage: node supervise.mjs <command> [args…]");
  process.exit(2);
}

let child = null;
let stopping = false;
let delay = 1000;
let startedAt = 0;

const stamp = () => new Date().toISOString();

/** Same setting as the API's (server/src/config/env.ts); this script doesn't read .env, so set it in the environment. */
function shutdownWaitSeconds() {
  const v = Number((process.env.SHUTDOWN_WAIT_SECONDS ?? "").trim());
  return (process.env.SHUTDOWN_WAIT_SECONDS ?? "").trim() !== "" && Number.isFinite(v) && v >= 0 ? v : 240;
}

function start() {
  startedAt = Date.now();
  // No shell (arguments are passed as they are); "node" means this same Node.js, so it's found on every system.
  // An IPC channel too: on Windows a signal can't reach the child (it would be killed outright), so stopping asks it
  // over this channel and it shuts down cleanly (finishing the post being sent).
  child = spawn(cmd === "node" ? process.execPath : cmd, args, { stdio: ["inherit", "inherit", "inherit", "ipc"] });
  child.on("exit", (code, signal) => {
    child = null;
    if (stopping) return process.exit(code ?? 0);
    // Ran fine for a while: the next restart is quick again.
    if (Date.now() - startedAt > 60_000) delay = 1000;
    console.error(`[${stamp()}] The API stopped (${signal ?? `exit code ${code}`}). Restarting in ${delay / 1000}s…`);
    noteCrash(signal ?? `exit code ${code}`);
    setTimeout(start, delay);
    delay = Math.min(delay * 2, 30_000);
  });
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    if (!child) return process.exit(0);
    // Ask nicely first (the API finishes the upload in progress, for up to SHUTDOWN_WAIT_SECONDS, default 240); if it
    // still hasn't stopped 45 seconds after that, stop it. Docker's stop timeout (5 minutes in docker-compose.yml)
    // must be longer than both together.
    try {
      child.send({ type: "shutdown" });
    } catch {
      child.kill(sig);
    }
    setTimeout(() => child?.kill("SIGKILL"), (shutdownWaitSeconds() + 45) * 1000).unref();
  });
}

start();
