import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);

/** Finds yt-dlp: YTDLP_PATH env, then <binDir>/yt-dlp, then whatever is on PATH. */
export function findYtDlp(binDir: string): string {
  if (process.env.YTDLP_PATH) return process.env.YTDLP_PATH;
  const local = join(binDir, process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
  if (existsSync(local)) return local;
  return "yt-dlp";
}

/** Finds ffmpeg: FFMPEG_PATH env, then the ffmpeg-static package, then null (yt-dlp looks on PATH). */
export function findFfmpeg(): string | null {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try {
    let p: string | null = require("ffmpeg-static");
    // Inside a packaged Electron app the binary is unpacked next to the asar archive.
    if (p && p.includes("app.asar") && !p.includes("app.asar.unpacked")) {
      p = p.replace("app.asar", "app.asar.unpacked");
    }
    if (p && existsSync(p)) return p;
  } catch {
    /* not installed */
  }
  return null;
}
