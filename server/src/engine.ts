import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

export type Quality = "best" | "1080" | "720" | "480" | "360" | "audio";
export const QUALITIES: Quality[] = ["best", "1080", "720", "480", "360", "audio"];

export type JobStatus = "queued" | "downloading" | "processing" | "ready" | "error" | "cancelled";

export interface JobFile {
  index: number;
  name: string;
  size: number;
}

export interface Job {
  id: string;
  url: string;
  quality: Quality;
  status: JobStatus;
  /** 0-100 for the part currently downloading, null when unknown */
  progress: number | null;
  /** Human readable stage, e.g. "Downloading video (part 2)" */
  stage: string;
  title: string | null;
  error: string | null;
  files: JobFile[];
  createdAt: number;
  finishedAt: number | null;
}

export interface MediaInfo {
  title: string;
  thumbnail: string | null;
  duration: number | null;
  uploader: string | null;
  site: string;
  webpageUrl: string;
  /** Number of videos in the post (some posts on X/Instagram hold several) */
  count: number;
  /** Video heights that are available, highest first */
  heights: number[];
}

export interface EngineOptions {
  ytDlpPath: string;
  ffmpegPath: string | null;
  workDir: string;
  cookiesFile?: string | null;
  maxConcurrent?: number;
  fileTtlMinutes?: number;
  jobTimeoutMinutes?: number;
  maxFilesize?: string | null;
  allowPrivateUrls?: boolean;
}

export class UserError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const PRIVATE_HOST = [
  /^localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^169\.254\./,
  /^0\./,
  /^\[?::1\]?$/,
  /^\[?f[cd][0-9a-f]{2}:/i,
  /^\[?fe80:/i,
];

/** Pulls the first http(s) link out of any text (shared text often has extra words around the link). */
export function extractUrl(input: string): string | null {
  const match = input.match(/https?:\/\/[^\s<>"'`]+/i);
  if (!match) return null;
  return match[0].replace(/[).,!?\]}]+$/, "");
}

export class Engine {
  private jobs = new Map<string, Job>();
  private procs = new Map<string, ChildProcess>();
  private queue: string[] = [];
  private running = 0;
  private cleanupTimer: NodeJS.Timeout;
  private extractorCache: string[] | null = null;
  opts: Required<Omit<EngineOptions, "cookiesFile" | "maxFilesize" | "ffmpegPath">> &
    Pick<EngineOptions, "cookiesFile" | "maxFilesize" | "ffmpegPath">;

  constructor(options: EngineOptions) {
    this.opts = {
      maxConcurrent: 2,
      fileTtlMinutes: 30,
      jobTimeoutMinutes: 30,
      allowPrivateUrls: false,
      ...options,
    };
    // Start with an empty work folder so old leftovers never pile up.
    if (existsSync(this.opts.workDir)) rmSync(this.opts.workDir, { recursive: true, force: true });
    mkdirSync(this.opts.workDir, { recursive: true });
    // yt-dlp writes cookies back after each run, so work on a copy (the original may be read-only).
    if (this.opts.cookiesFile && existsSync(this.opts.cookiesFile)) {
      const copy = join(this.opts.workDir, "_cookies.txt");
      copyFileSync(this.opts.cookiesFile, copy);
      this.opts.cookiesFile = copy;
    }
    this.cleanupTimer = setInterval(() => this.cleanup(), 60_000);
    this.cleanupTimer.unref();
  }

  // ---------- public API ----------

  validateUrl(raw: unknown): string {
    if (typeof raw !== "string" || !raw.trim()) throw new UserError("Paste a link first.");
    const found = extractUrl(raw.trim());
    if (!found) throw new UserError("That doesn't look like a link.");
    let parsed: URL;
    try {
      parsed = new URL(found);
    } catch {
      throw new UserError("That doesn't look like a valid link.");
    }
    if (!/^https?:$/.test(parsed.protocol)) throw new UserError("Only http and https links are supported.");
    if (!this.opts.allowPrivateUrls && PRIVATE_HOST.some((re) => re.test(parsed.hostname))) {
      throw new UserError("Links to private or local addresses are not allowed.");
    }
    return parsed.toString();
  }

  async version(): Promise<string> {
    const r = await this.run(["--version"], 20_000);
    return r.stdout.trim() || "unknown";
  }

  /** Updates the yt-dlp binary in place (works for the standalone binaries). */
  async selfUpdate(): Promise<string> {
    if (this.running > 0) throw new UserError("Wait for downloads to finish before updating.", 409);
    const r = await this.run(["-U"], 180_000);
    this.extractorCache = null;
    const out = (r.stdout + "\n" + r.stderr).trim().split("\n").filter(Boolean);
    return out[out.length - 1] ?? "Done";
  }

  /** Names of every site yt-dlp can handle (cached). */
  async extractors(): Promise<string[]> {
    if (this.extractorCache) return this.extractorCache;
    const r = await this.run(["--list-extractors"], 60_000);
    this.extractorCache = r.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s && !s.includes("(CURRENTLY BROKEN)"));
    return this.extractorCache;
  }

  async info(rawUrl: unknown): Promise<MediaInfo> {
    const url = this.validateUrl(rawUrl);
    const r = await this.run([...this.baseArgs(), "-J", "--", url], 90_000);
    if (r.code !== 0) throw new UserError(friendlyError(r.stderr), 422);
    let data: any;
    try {
      data = JSON.parse(r.stdout);
    } catch {
      throw new UserError("Could not read the video details.", 502);
    }
    const entries: any[] =
      data._type === "playlist" && Array.isArray(data.entries) ? data.entries.filter(Boolean) : [data];
    const first = entries[0] ?? data;
    const heights = new Set<number>();
    for (const e of entries) {
      for (const f of e.formats ?? []) {
        if (typeof f.height === "number" && f.vcodec !== "none") heights.add(f.height);
      }
      if (typeof e.height === "number") heights.add(e.height);
    }
    return {
      title: String(first.title ?? data.title ?? "Untitled"),
      thumbnail: first.thumbnail ?? data.thumbnail ?? pickThumb(first.thumbnails) ?? null,
      duration: typeof first.duration === "number" ? first.duration : null,
      uploader: first.uploader ?? first.channel ?? data.uploader ?? null,
      site: String(first.extractor_key ?? data.extractor_key ?? "Generic"),
      webpageUrl: String(data.webpage_url ?? url),
      count: entries.length,
      heights: [...heights].sort((a, b) => b - a),
    };
  }

  createJob(rawUrl: unknown, rawQuality: unknown): Job {
    const url = this.validateUrl(rawUrl);
    const quality: Quality = QUALITIES.includes(rawQuality as Quality) ? (rawQuality as Quality) : "best";
    const job: Job = {
      id: randomUUID(),
      url,
      quality,
      status: "queued",
      progress: null,
      stage: "Waiting in line",
      title: null,
      error: null,
      files: [],
      createdAt: Date.now(),
      finishedAt: null,
    };
    this.jobs.set(job.id, job);
    this.queue.push(job.id);
    this.pump();
    return job;
  }

  getJob(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  filePath(job: Job, index: number): string | null {
    const file = job.files.find((f) => f.index === index);
    if (!file) return null;
    const p = join(this.jobDir(job.id), file.name);
    return existsSync(p) ? p : null;
  }

  cancelJob(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    this.queue = this.queue.filter((q) => q !== id);
    const proc = this.procs.get(id);
    if (proc) proc.kill("SIGKILL");
    if (job.status === "queued" || job.status === "downloading" || job.status === "processing") {
      job.status = "cancelled";
      job.stage = "Cancelled";
      job.finishedAt = Date.now();
    }
    rmSync(this.jobDir(id), { recursive: true, force: true });
    this.jobs.delete(id);
    return true;
  }

  shutdown() {
    clearInterval(this.cleanupTimer);
    for (const p of this.procs.values()) p.kill("SIGKILL");
  }

  // ---------- internals ----------

  private jobDir(id: string) {
    return join(this.opts.workDir, id);
  }

  private baseArgs(): string[] {
    const args = ["--no-playlist", "--no-warnings", "--no-colors", "--ignore-config"];
    if (this.opts.cookiesFile && existsSync(this.opts.cookiesFile)) args.push("--cookies", this.opts.cookiesFile);
    return args;
  }

  private qualityArgs(q: Quality): string[] {
    if (q === "audio") return ["-f", "ba/b", "-x", "--audio-format", "mp3", "--audio-quality", "0"];
    // Prefer H.264 + AAC so the file plays on every phone and in every gallery app.
    const sort = q === "best" ? "res,vcodec:h264,acodec:m4a" : `res:${q},vcodec:h264,acodec:m4a`;
    return ["-f", "bv*+ba/b", "-S", sort, "--merge-output-format", "mp4"];
  }

  private pump() {
    while (this.running < this.opts.maxConcurrent && this.queue.length) {
      const id = this.queue.shift()!;
      const job = this.jobs.get(id);
      if (!job || job.status !== "queued") continue;
      this.running++;
      this.runJob(job).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  private runJob(job: Job): Promise<void> {
    return new Promise((resolve) => {
      const dir = this.jobDir(job.id);
      mkdirSync(dir, { recursive: true });
      const args = [
        ...this.baseArgs(),
        ...this.qualityArgs(job.quality),
        "--newline",
        "--no-mtime",
        "--no-part",
        "-o", join(dir, "%(title).70B [%(id)s].%(ext)s"),
      ];
      if (this.opts.ffmpegPath) args.push("--ffmpeg-location", this.opts.ffmpegPath);
      if (this.opts.maxFilesize) args.push("--max-filesize", this.opts.maxFilesize);
      args.push("--", job.url);

      job.status = "downloading";
      job.stage = "Starting";
      let part = 0;
      let stderr = "";

      const proc = spawn(this.opts.ytDlpPath, args, { windowsHide: true });
      this.procs.set(job.id, proc);
      const timeout = setTimeout(() => {
        stderr += "\nERROR: Took too long, stopped.";
        proc.kill("SIGKILL");
      }, this.opts.jobTimeoutMinutes * 60_000);

      const onLine = (line: string) => {
        const dest = line.match(/^\[download\] Destination:\s*(.+)$/);
        if (dest) {
          part++;
          job.title ??= titleFromPath(dest[1]);
          job.status = "downloading";
          job.progress = 0;
          job.stage = part > 1 ? `Downloading (part ${part})` : "Downloading";
          return;
        }
        const pct = line.match(/^\[download\]\s+(\d+(?:\.\d+)?)%/);
        if (pct) {
          job.status = "downloading";
          job.progress = Math.min(100, parseFloat(pct[1]));
          if (part === 0) job.stage = "Downloading";
          return;
        }
        if (/^\[(Merger|ExtractAudio|VideoConvertor|VideoRemuxer|FixupM3u8|FixupM4a|FixupStretched|FixupDuplicateMoov)\]/.test(line)) {
          job.status = "processing";
          job.progress = null;
          job.stage = line.startsWith("[ExtractAudio]") ? "Converting to MP3" : "Finishing up";
        }
      };

      let outBuf = "";
      proc.stdout.on("data", (chunk: Buffer) => {
        outBuf += chunk.toString("utf8");
        const lines = outBuf.split(/\r?\n|\r/);
        outBuf = lines.pop() ?? "";
        lines.forEach((l) => onLine(l.trim()));
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
      });

      const finish = (code: number | null, spawnError?: Error) => {
        clearTimeout(timeout);
        this.procs.delete(job.id);
        if (!this.jobs.has(job.id) || job.status === "cancelled") return resolve();
        if (outBuf) onLine(outBuf.trim());
        job.finishedAt = Date.now();
        job.progress = null;

        const files = existsSync(dir)
          ? readdirSync(dir)
              .filter((n) => !n.endsWith(".part") && !n.endsWith(".ytdl") && !/\.f\d+\.\w+$/.test(n))
              .sort()
              .map((name, index) => ({ index, name, size: statSync(join(dir, name)).size }))
          : [];

        if (code === 0 && files.length) {
          job.status = "ready";
          job.stage = files.length > 1 ? `${files.length} files ready` : "Ready";
          job.files = files;
          job.title ??= titleFromPath(files[0].name);
        } else {
          job.status = "error";
          job.stage = "Failed";
          job.error = spawnError
            ? `Could not start yt-dlp (${spawnError.message}). Run "npm run setup" in the server folder.`
            : code === 0
              ? "Nothing was downloaded. The file may be bigger than the size limit, or the post has no video."
              : friendlyError(stderr);
          rmSync(dir, { recursive: true, force: true });
        }
        resolve();
      };
      proc.on("error", (err) => finish(null, err));
      proc.on("close", (code) => finish(code));
    });
  }

  private run(args: string[], timeoutMs: number): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      const proc = spawn(this.opts.ytDlpPath, args, { windowsHide: true });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
      proc.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
      proc.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      proc.on("error", (err) => {
        clearTimeout(timer);
        reject(new UserError(`Could not start yt-dlp (${err.message}). Run "npm run setup" in the server folder.`, 500));
      });
      proc.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  }

  private cleanup() {
    const ttl = this.opts.fileTtlMinutes * 60_000;
    const now = Date.now();
    for (const job of this.jobs.values()) {
      if (job.finishedAt && now - job.finishedAt > ttl) {
        rmSync(this.jobDir(job.id), { recursive: true, force: true });
        this.jobs.delete(job.id);
      }
    }
  }
}

function titleFromPath(p: string): string {
  const name = p.split(/[\\/]/).pop() ?? p;
  return name.replace(/(\.f\d+)?\.\w+$/, "").replace(/\s\[[^\]]+\]$/, "").trim() || "Video";
}

function pickThumb(thumbs: unknown): string | null {
  if (!Array.isArray(thumbs) || !thumbs.length) return null;
  const last = thumbs[thumbs.length - 1];
  return typeof last?.url === "string" ? last.url : null;
}

/** Turns yt-dlp's error output into something a person can act on. */
export function friendlyError(stderr: string): string {
  const lines = stderr.split("\n").map((l) => l.trim()).filter(Boolean);
  const errLine = [...lines].reverse().find((l) => l.startsWith("ERROR:")) ?? lines[lines.length - 1] ?? "";
  const msg = errLine.replace(/^ERROR:\s*/, "").replace(/^\[[^\]]+\]\s*[^:]*:\s*/, "");
  const low = stderr.toLowerCase();

  if (low.includes("unsupported url")) return "This site or link type isn't supported.";
  if (low.includes("sign in to confirm") || low.includes("not a bot"))
    return "The site is blocking this server as a bot. Add a cookies file (see README) or run the server on your own PC.";
  if (low.includes("private") && (low.includes("video") || low.includes("account")))
    return "This post is private, so it can't be downloaded without logging in (see the cookies section in the README).";
  if (low.includes("login") || low.includes("log in") || low.includes("cookies") || low.includes("authentication"))
    return "This site needs you to be logged in for this post. Add a cookies file (see README).";
  if (low.includes("no video formats") || low.includes("no video could be found") || low.includes("there's no video"))
    return "No video was found in this post. It might be an image-only post.";
  if (low.includes("http error 404") || low.includes("not found")) return "The post wasn't found. It may have been deleted.";
  if (low.includes("http error 429") || low.includes("rate")) return "The site is rate-limiting this server. Try again in a few minutes.";
  if (low.includes("geo") && low.includes("restrict")) return "This video isn't available in the server's country.";
  if (low.includes("took too long")) return "The download took too long and was stopped.";
  return msg || "The download failed. Updating yt-dlp often fixes this.";
}
