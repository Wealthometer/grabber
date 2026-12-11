import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine } from "./engine.js";
import { createApp } from "./app.js";
import { findFfmpeg, findYtDlp } from "./binaries.js";

export { Engine } from "./engine.js";
export { createApp } from "./app.js";
export { findFfmpeg, findYtDlp } from "./binaries.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const env = process.env;

function main() {
  const engine = new Engine({
    ytDlpPath: findYtDlp(join(root, "bin")),
    galleryDlCandidates: [join(root, "bin", process.platform === "win32" ? "gallery-dl.exe" : "gallery-dl")],
    maxGalleryItems: Number(env.MAX_GALLERY_ITEMS ?? 100),
    ffmpegPath: findFfmpeg(),
    workDir: env.WORK_DIR ?? join(tmpdir(), "grabber-jobs"),
    cookiesFile: env.COOKIES_FILE ?? null,
    maxConcurrent: Number(env.MAX_CONCURRENT ?? 2),
    fileTtlMinutes: Number(env.FILE_TTL_MINUTES ?? 30),
    jobTimeoutMinutes: Number(env.JOB_TIMEOUT_MINUTES ?? 30),
    maxFilesize: env.MAX_FILESIZE ?? null,
    allowPrivateUrls: env.ALLOW_PRIVATE_URLS === "true",
  });

  const app = createApp(engine, {
    accessKey: env.ACCESS_KEY || null,
    // Serves the web app from server/public (Docker) or ../web/dist (local).
    staticDir: env.STATIC_DIR ?? (existsSync(join(root, "public")) ? join(root, "public") : join(root, "..", "web", "dist")),
    corsOrigins: env.CORS_ORIGINS ?? null,
  });

  const port = Number(env.PORT ?? 3000);
  const host = env.HOST ?? "0.0.0.0";
  app.listen(port, host, () => {
    console.log(`Grabber server running on http://localhost:${port}`);
    console.log(`yt-dlp: ${engine.opts.ytDlpPath}`);
    console.log(`ffmpeg: ${engine.opts.ffmpegPath ?? "(from PATH)"}`);
    engine.galleryVersion().then((v) =>
      console.log(v ? `gallery-dl: ${v} (photo downloads on)` : 'gallery-dl: not found, photo downloads off (run "npm run setup")'),
    );
    if (!env.ACCESS_KEY) console.log("No ACCESS_KEY set: anyone who can reach this server can use it.");
    if (env.AUTO_UPDATE_YTDLP === "true") {
      engine
        .selfUpdate()
        .then((m) => console.log(`yt-dlp update: ${m}`))
        .catch((e) => console.log(`yt-dlp update skipped: ${e.message}`));
    }
  });

  const stop = () => {
    engine.shutdown();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

// Only start when run directly (Electron imports this file without starting it).
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
