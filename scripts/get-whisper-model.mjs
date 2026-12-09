// Downloads the speech-to-text models the Caption Bot uses to listen to videos (whisper.cpp, run by ffmpeg's
// whisper filter, entirely on this computer). Saved to server/models/ (not in git). Run once: npm run whisper:model
//   ggml-small-q5_1.bin      ~190 MB  multilingual (English, Filipino/Tagalog, Taglish), good accuracy for its size
//   ggml-silero-v5.1.2.bin   ~1 MB    voice detection: skips music and silence, so whisper doesn't "hear" words there
// For better accuracy on a fast computer: node scripts/get-whisper-model.mjs large-v3-turbo-q5_0  (~550 MB),
// then set WHISPER_MODEL=server/models/ggml-large-v3-turbo-q5_0.bin in .env.
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const root = path.resolve(import.meta.dirname, "..");
const dir = path.join(root, "server", "models");
const model = process.argv[2] || "small-q5_1";

const files = [
  { name: `ggml-${model}.bin`, url: `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${model}.bin` },
  { name: "ggml-silero-v5.1.2.bin", url: "https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin" },
];

fs.mkdirSync(dir, { recursive: true });
for (const f of files) {
  const dest = path.join(dir, f.name);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    console.log(`${f.name}: already downloaded`);
    continue;
  }
  console.log(`Downloading ${f.name}…`);
  const res = await fetch(f.url);
  if (!res.ok || !res.body) {
    console.error(`Couldn't download ${f.name}: HTTP ${res.status}`);
    process.exit(1);
  }
  const tmp = `${dest}.part`;
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
  fs.renameSync(tmp, dest);
  console.log(`${f.name}: ${(fs.statSync(dest).size / 1e6).toFixed(0)} MB saved to server/models/`);
}
console.log("Done. The Caption Bot will listen to videos from the next caption it writes.");
