// Grabber desktop: runs the same downloader server locally and shows the web UI in a window.
import { app, BrowserWindow, ipcMain, shell, session, Menu } from "electron";
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine, createApp, findFfmpeg } from "./app-server/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const EXE = process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
const GALLERY_EXE = process.platform === "win32" ? "gallery-dl.exe" : "gallery-dl";

let win = null;
let server = null;
let engine = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  app.whenReady().then(start);
}

/**
 * The downloaders live in the user's data folder so "Update" can replace them.
 * Returns the path, or null if this one isn't bundled (gallery-dl on macOS uses Python instead).
 */
function prepareTool(exe, required) {
  const bundled = app.isPackaged ? join(process.resourcesPath, "bin", exe) : join(here, "bin", exe);
  const userBin = join(app.getPath("userData"), "bin");
  const target = join(userBin, exe);
  if (!existsSync(target)) {
    if (!existsSync(bundled)) {
      if (required) throw new Error(`${exe} not found at ${bundled}. Run "npm run prepare-app".`);
      return null;
    }
    mkdirSync(userBin, { recursive: true });
    copyFileSync(bundled, target);
    if (process.platform !== "win32") chmodSync(target, 0o755);
  }
  return target;
}

/** Avoid overwriting: "video.mp4" -> "video (1).mp4" */
function uniquePath(dir, filename) {
  const { name, ext } = parse(filename);
  let candidate = join(dir, filename);
  for (let i = 1; existsSync(candidate); i++) candidate = join(dir, `${name} (${i})${ext}`);
  return candidate;
}

async function start() {
  const galleryDl = prepareTool(GALLERY_EXE, false);
  engine = new Engine({
    ytDlpPath: prepareTool(EXE, true),
    galleryDlCandidates: galleryDl ? [galleryDl] : [],
    ffmpegPath: findFfmpeg(),
    workDir: join(app.getPath("temp"), "grabber-jobs"),
    maxConcurrent: 3,
    allowPrivateUrls: true,
    fileTtlMinutes: 10,
  });

  const webDir = join(here, "app-web");
  const expressApp = createApp(engine, { staticDir: webDir });
  // A fixed port keeps the same origin between launches, so history and settings persist.
  const listen = (p) =>
    new Promise((resolve, reject) => {
      const s = expressApp.listen(p, "127.0.0.1");
      s.once("listening", () => resolve(s));
      s.once("error", reject);
    });
  try {
    server = await listen(47231);
  } catch {
    server = await listen(0);
  }
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;

  // Save every download straight into the Downloads folder.
  session.defaultSession.on("will-download", (_event, item) => {
    const target = uniquePath(app.getPath("downloads"), item.getFilename());
    item.setSavePath(target);
    item.once("done", (_e, state) => {
      win?.webContents.send("grabber:downloaded", { name: parse(target).base, path: target, state });
    });
  });

  ipcMain.on("grabber:open-downloads", () => shell.openPath(app.getPath("downloads")));
  ipcMain.on("grabber:show-item", (_e, name) => {
    if (typeof name !== "string" || name.includes("/") || name.includes("\\")) return;
    shell.showItemInFolder(join(app.getPath("downloads"), name));
  });

  win = new BrowserWindow({
    width: 900,
    height: 820,
    minWidth: 420,
    minHeight: 560,
    backgroundColor: "#0f1115",
    title: "Grabber",
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(here, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  // Links to other sites open in the normal browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(origin)) {
      event.preventDefault();
      if (/^https?:/.test(url)) shell.openExternal(url);
    }
  });

  if (process.platform !== "darwin") Menu.setApplicationMenu(null);
  await win.loadURL(origin);
}

app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => {
  engine?.shutdown();
  server?.close();
});
