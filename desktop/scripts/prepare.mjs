// Builds the server and web app, then copies them (plus yt-dlp) into this folder.
import { execSync } from "node:child_process";
import { cpSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "..");
const root = join(desktop, "..");
const run = (cmd, cwd) => {
  console.log(`\n> ${cmd}  (in ${cwd})`);
  execSync(cmd, { cwd, stdio: "inherit" });
};

for (const name of ["server", "web"]) {
  const dir = join(root, name);
  if (!existsSync(join(dir, "node_modules"))) run("npm install", dir);
  run("npm run build", dir);
}

rmSync(join(desktop, "app-server"), { recursive: true, force: true });
rmSync(join(desktop, "app-web"), { recursive: true, force: true });
cpSync(join(root, "server", "dist"), join(desktop, "app-server"), { recursive: true });
cpSync(join(root, "web", "dist"), join(desktop, "app-web"), { recursive: true });
// The server code is ESM; mark the folder so Node loads it correctly.
cpSync(join(here, "esm-package.json"), join(desktop, "app-server", "package.json"));

const exe = process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
if (!existsSync(join(desktop, "bin", exe))) {
  run(`node "${join(root, "server", "scripts", "get-yt-dlp.mjs")}" "${join(desktop, "bin")}"`, desktop);
}
const gdl = process.platform === "win32" ? "gallery-dl.exe" : "gallery-dl";
if (!existsSync(join(desktop, "bin", gdl))) {
  // Windows/Linux get a standalone copy in desktop/bin; macOS installs it with pip.
  run(`node "${join(root, "server", "scripts", "get-gallery-dl.mjs")}" "${join(desktop, "bin")}"`, desktop);
}
console.log("\nDesktop app prepared.");
