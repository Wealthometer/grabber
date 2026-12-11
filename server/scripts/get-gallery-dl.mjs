// Installs gallery-dl (used for photo posts and carousels).
// Windows/Linux: downloads the standalone program into ./bin (no Python needed).
// macOS, or if that download fails: installs it with Python's pip.
// Usage: node scripts/get-gallery-dl.mjs [outputDir]
import { spawnSync } from "node:child_process";
import { chmodSync, createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(process.argv[2] ?? join(here, "..", "bin"));
const isWin = process.platform === "win32";
const target = join(outDir, isWin ? "gallery-dl.exe" : "gallery-dl");

function asset() {
  if (isWin) return "gallery-dl.exe";
  if (process.platform === "linux" && process.arch === "x64") return "gallery-dl.bin";
  return null; // macOS / ARM Linux: no standalone build, use pip
}

async function downloadBinary(name) {
  const url = `https://github.com/mikf/gallery-dl/releases/latest/download/${name}`;
  console.log(`Downloading ${name} ...`);
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  mkdirSync(outDir, { recursive: true });
  const tmp = `${target}.download`;
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
  if (existsSync(target)) rmSync(target);
  renameSync(tmp, target);
  if (!isWin) chmodSync(target, 0o755);
  const check = spawnSync(target, ["--version"], { encoding: "utf8" });
  if (check.status !== 0) {
    rmSync(target, { force: true });
    throw new Error("downloaded file does not run");
  }
  console.log(`gallery-dl ${check.stdout.trim()} saved to ${target}`);
}

function pipInstall() {
  const pythons = isWin ? ["py", "python", "python3"] : ["python3", "python"];
  for (const py of pythons) {
    if (spawnSync(py, ["--version"]).status !== 0) continue;
    for (const extra of [[], ["--user"], ["--user", "--break-system-packages"]]) {
      console.log(`Trying: ${py} -m pip install -U gallery-dl ${extra.join(" ")}`);
      const r = spawnSync(py, ["-m", "pip", "install", "-U", "gallery-dl", ...extra], { stdio: "inherit" });
      if (r.status === 0 && spawnSync(py, ["-m", "gallery_dl", "--version"]).status === 0) {
        console.log(`gallery-dl installed for ${py}. The server will find it automatically.`);
        return true;
      }
    }
  }
  return false;
}

const name = asset();
let ok = false;
if (name) {
  try {
    await downloadBinary(name);
    ok = true;
  } catch (e) {
    console.log(`Standalone download failed (${e.message}). Trying pip instead.`);
  }
}
if (!ok) ok = pipInstall();
if (!ok) {
  console.log(
    "\nCould not install gallery-dl automatically. Photo downloads will be off until you install it:\n" +
      "  1. Install Python from https://www.python.org/downloads/\n" +
      "  2. Run: pip install -U gallery-dl\n" +
      "Videos still work without it.",
  );
}
