// Downloads the standalone yt-dlp binary for this computer into ./bin
// Usage: node scripts/get-yt-dlp.mjs [outputDir]
import { createWriteStream, mkdirSync, chmodSync, existsSync, renameSync, rmSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(process.argv[2] ?? join(here, "..", "bin"));

function assetName() {
  const { platform, arch } = process;
  if (platform === "win32") return arch === "ia32" ? "yt-dlp_x86.exe" : "yt-dlp.exe";
  if (platform === "darwin") return "yt-dlp_macos";
  if (platform === "linux") return arch === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";
  throw new Error(`Unsupported platform: ${platform}`);
}

const asset = assetName();
const target = join(outDir, process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;

mkdirSync(outDir, { recursive: true });
console.log(`Downloading ${asset} ...`);

const res = await fetch(url, { redirect: "follow" });
if (!res.ok || !res.body) {
  console.error(`Download failed: HTTP ${res.status}`);
  process.exit(1);
}
const tmp = `${target}.download`;
await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
if (existsSync(target)) rmSync(target);
renameSync(tmp, target);
if (process.platform !== "win32") chmodSync(target, 0o755);
console.log(`yt-dlp saved to ${target}`);
