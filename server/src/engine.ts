import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { downloadImage, fetchYouTubePost, sizedImage, youTubePostId } from "./youtubePost.js";

/** Video qualities, "audio" (MP3), or "gallery" (every photo + video in the post, via gallery-dl). */
export type Quality = "best" | "1080" | "720" | "480" | "360" | "audio" | "gallery";
export const QUALITIES: Quality[] = ["best", "1080", "720", "480", "360", "audio", "gallery"];

const IMAGE_EXT = /^(jpe?g|png|webp|gif|avif|heic|heif|bmp|tiff?)$/i;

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
  /** For "gallery": 1-based positions of the items to download (null = all). */
  items: number[] | null;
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

/** One photo or video inside a post (carousel slide). */
export interface MediaItem {
  /** 1-based position in the post; send these back in createJob's items to pick slides. */
  index: number;
  type: "image" | "video";
  /** Small image to show for this item (the photo itself, or a video's cover), if known. */
  thumb: string | null;
}

export interface MediaInfo {
  /** "video": yt-dlp found a video. "gallery": photos only (or mixed), handled by gallery-dl. */
  kind: "video" | "gallery";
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
  /** Files gallery-dl can get from this post (photos + videos), or null if it wasn't checked/failed */
  galleryCount: number | null;
  /** How many of those are images */
  imageCount: number;
  /** A few image URLs for a preview grid */
  previews: string[];
  /** Every photo/video gallery-dl found, in order (empty when gallery-dl wasn't used). */
  items: MediaItem[];
}

/** How to start gallery-dl: a command plus any leading args (e.g. python -m gallery_dl). */
export interface Launcher {
  cmd: string;
  args: string[];
  label: string;
}

export interface EngineOptions {
  ytDlpPath: string;
  /** Paths to try first for gallery-dl (the engine also checks PATH and Python). */
  galleryDlCandidates?: string[];
  /** Max files to take from one link with gallery-dl (protects against whole profiles). */
  maxGalleryItems?: number;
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
  /** Short link -> real post URL, remembered from /api/info so downloads don't resolve it again. */
  private resolvedUrls = new Map<string, { url: string; at: number }>();
  private gallery: Launcher | null = null;
  private galleryReady: Promise<void>;
  opts: Required<Omit<EngineOptions, "cookiesFile" | "maxFilesize" | "ffmpegPath">> &
    Pick<EngineOptions, "cookiesFile" | "maxFilesize" | "ffmpegPath">;

  constructor(options: EngineOptions) {
    this.opts = {
      maxConcurrent: 2,
      fileTtlMinutes: 30,
      jobTimeoutMinutes: 30,
      allowPrivateUrls: false,
      galleryDlCandidates: [],
      maxGalleryItems: 100,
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
    this.galleryReady = this.detectGallery();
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

  /** gallery-dl version, or null when it isn't installed. */
  async galleryVersion(): Promise<string | null> {
    await this.galleryReady;
    if (!this.gallery) return null;
    const r = await this.runGallery(["--version"], 20_000);
    return r.stdout.trim() || null;
  }

  /** Updates yt-dlp and gallery-dl. */
  async selfUpdate(): Promise<string> {
    if (this.running > 0) throw new UserError("Wait for downloads to finish before updating.", 409);
    const r = await this.run(["-U"], 180_000);
    this.extractorCache = null;
    const out = (r.stdout + "\n" + r.stderr).trim().split("\n").filter(Boolean);
    const messages = [`yt-dlp: ${out[out.length - 1] ?? "done"}`];
    await this.galleryReady;
    if (this.gallery) messages.push(`gallery-dl: ${await this.updateGallery()}`);
    return messages.join(" | ");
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

  /**
   * Looks at a link. yt-dlp checks for video; gallery-dl checks for photos.
   * gallery-dl runs alongside yt-dlp for photo-heavy sites, and as a fallback for everything else.
   */
  async info(rawUrl: unknown): Promise<MediaInfo> {
    const url = this.validateUrl(rawUrl);
    const ytPost = youTubePostId(url);
    if (ytPost) return this.youTubePostInfo(url, ytPost);
    await this.galleryReady;
    const photoSite = this.gallery && isPhotoSite(url);
    const [video, gallery] = await Promise.all([
      this.videoInfo(url),
      photoSite ? this.galleryInfo(url) : Promise.resolve(null),
    ]);

    if (video.ok) {
      const g = gallery?.ok ? gallery.info : null;
      // Some carousels mix photos and videos: offer "all media" only when it adds something.
      const usefulGallery = g && (g.imageCount > 0 || g.count > video.info.count);
      return {
        ...video.info,
        galleryCount: usefulGallery ? g.count : null,
        imageCount: usefulGallery ? g.imageCount : 0,
        previews: usefulGallery ? g.previews : [],
        items: usefulGallery ? g.items : [],
      };
    }

    // No video: try photos (unless we already did).
    const g = gallery ?? (this.gallery ? await this.galleryInfo(url) : null);
    if (g?.ok) return g.info;

    // Neither worked: show the most useful error.
    const videoMissing = /no video|isn't supported|image-only/i.test(video.error);
    if (g && !g.ok && videoMissing) throw new UserError(g.error, 422);
    if (!this.gallery && videoMissing) {
      throw new UserError(`${video.error} Photo downloads need gallery-dl: run "npm run setup" in the server folder.`, 422);
    }
    throw new UserError(video.error, 422);
  }

  private async videoInfo(url: string): Promise<{ ok: true; info: MediaInfo } | { ok: false; error: string }> {
    const r = await this.run([...this.baseArgs(), "-J", "--", url], 90_000);
    if (r.code !== 0) return { ok: false, error: friendlyError(r.stderr) };
    let data: any;
    try {
      data = JSON.parse(r.stdout);
    } catch {
      return { ok: false, error: "Could not read the video details." };
    }
    const entries: any[] =
      data._type === "playlist" && Array.isArray(data.entries) ? data.entries.filter(Boolean) : [data];
    if (!entries.length) return { ok: false, error: "No video was found in this post. It might be an image-only post." };
    const first = entries[0] ?? data;
    const heights = new Set<number>();
    for (const e of entries) {
      for (const f of e.formats ?? []) {
        if (typeof f.height === "number" && f.vcodec !== "none") heights.add(f.height);
      }
      if (typeof e.height === "number") heights.add(e.height);
    }
    return {
      ok: true,
      info: {
        kind: "video",
        title: String(first.title ?? data.title ?? "Untitled"),
        thumbnail: first.thumbnail ?? data.thumbnail ?? pickThumb(first.thumbnails) ?? null,
        duration: typeof first.duration === "number" ? first.duration : null,
        uploader: first.uploader ?? first.channel ?? data.uploader ?? null,
        site: String(first.extractor_key ?? data.extractor_key ?? "Generic"),
        webpageUrl: String(data.webpage_url ?? url),
        count: entries.length,
        heights: [...heights].sort((a, b) => b - a),
        galleryCount: null,
        imageCount: 0,
        previews: [],
        items: [],
      },
    };
  }

  /**
   * Runs gallery-dl -j, following "go to this other URL" answers (short links like pin.it) to the real post.
   * Returns the final URL, so downloads (and --range item picks) run against the post itself.
   */
  private async galleryProbe(url: string): Promise<{ url: string; files: any[][]; stderr: string }> {
    let current = url;
    for (let hop = 0; hop < 3; hop++) {
      const r = await this.runGallery([...this.galleryBaseArgs(), "-j", "--", current], 90_000);
      let messages: any[] = [];
      try {
        messages = JSON.parse(r.stdout || "[]");
      } catch {
        /* treated as nothing found */
      }
      if (!Array.isArray(messages)) messages = [];
      const files = messages.filter((m) => Array.isArray(m) && m[0] === 3 && typeof m[1] === "string");
      // Message type 6 = "queue": gallery-dl hands this link over to another URL.
      const queued = messages.filter((m) => Array.isArray(m) && m[0] === 6 && typeof m[1] === "string");
      if (files.length || queued.length !== 1 || queued[0][1] === current) return { url: current, files, stderr: r.stderr };
      current = queued[0][1];
    }
    return { url: current, files: [], stderr: "" };
  }

  private async galleryInfo(url: string): Promise<{ ok: true; info: MediaInfo } | { ok: false; error: string }> {
    const probe = await this.galleryProbe(url);
    const files = probe.files;
    if (files.length) {
      this.resolvedUrls.set(url, { url: probe.url, at: Date.now() });
      if (this.resolvedUrls.size > 500) this.resolvedUrls.delete(this.resolvedUrls.keys().next().value!);
    }
    if (!files.length) return { ok: false, error: galleryError(probe.stderr) };

    const meta: any = files[0][2] ?? {};
    const isImage = (m: any[]) => IMAGE_EXT.test(String(m[2]?.extension ?? "")) || /\.(jpe?g|png|webp|gif)(\?|$)/i.test(m[1]);
    const images = files.filter(isImage);
    const previews = images.slice(0, 9).map((m) => m[1] as string);
    const items: MediaItem[] = files.map((m, i) => {
      const image = isImage(m);
      return { index: i + 1, type: image ? "image" : "video", thumb: image ? (m[1] as string) : videoThumb(m[2]) };
    });
    const text = [meta.description, meta.content, meta.title, meta.caption, meta.text, meta.grid_title]
      .find((v) => typeof v === "string" && v.trim()) as string | undefined;
    const uploader = [meta.username, meta.author?.name, meta.author?.nick, meta.user?.name, meta.owner_name, meta.pinner?.username]
      .find((v) => typeof v === "string" && v.trim()) as string | undefined;
    const site = String(meta.category ?? "gallery");

    return {
      ok: true,
      info: {
        kind: "gallery",
        title: text ? text.replace(/\s+/g, " ").trim().slice(0, 120) : `${files.length} file${files.length > 1 ? "s" : ""} from ${site}`,
        thumbnail: previews[0] ?? null,
        duration: null,
        uploader: uploader ?? null,
        site: site.charAt(0).toUpperCase() + site.slice(1),
        webpageUrl: url,
        count: files.length,
        heights: [],
        galleryCount: files.length,
        imageCount: images.length,
        previews,
        items,
      },
    };
  }

  /** YouTube community post: images read from the page itself. */
  private async youTubePostInfo(url: string, id: string): Promise<MediaInfo> {
    let post;
    try {
      post = await fetchYouTubePost(id);
    } catch (e) {
      throw new UserError(e instanceof Error ? e.message : String(e), 422);
    }
    const images = post.images.slice(0, this.opts.maxGalleryItems);
    if (!images.length) {
      throw new UserError("This YouTube post has no photos. If it links a video, paste the video's link instead.", 422);
    }
    const thumbs = images.map((u) => sizedImage(u, "s400"));
    return {
      kind: "gallery",
      title: post.text ? post.text.replace(/\s+/g, " ").slice(0, 120) : `${images.length} photo${images.length > 1 ? "s" : ""} from YouTube`,
      thumbnail: thumbs[0],
      duration: null,
      uploader: post.author,
      site: "YouTube",
      webpageUrl: url,
      count: images.length,
      heights: [],
      galleryCount: images.length,
      imageCount: images.length,
      previews: thumbs.slice(0, 9),
      items: thumbs.map((thumb, i) => ({ index: i + 1, type: "image" as const, thumb })),
    };
  }

  createJob(rawUrl: unknown, rawQuality: unknown, rawTitle?: unknown, rawItems?: unknown): Job {
    const url = this.validateUrl(rawUrl);
    const title = typeof rawTitle === "string" && rawTitle.trim() ? rawTitle.replace(/\s+/g, " ").trim().slice(0, 120) : null;
    const quality: Quality = QUALITIES.includes(rawQuality as Quality) ? (rawQuality as Quality) : "best";
    const items = quality === "gallery" ? this.parseItems(rawItems) : null;
    const job: Job = {
      id: randomUUID(),
      url,
      quality,
      items,
      status: "queued",
      progress: null,
      stage: "Waiting in line",
      title,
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

  /** Validates a list of 1-based item positions. Missing/empty = everything. */
  private parseItems(raw: unknown): number[] | null {
    if (raw == null) return null;
    if (!Array.isArray(raw)) throw new UserError("items must be a list of numbers.");
    const max = this.opts.maxGalleryItems;
    const unique = [...new Set(raw)];
    if (!unique.every((n) => Number.isInteger(n) && n >= 1 && n <= max)) {
      throw new UserError(`items must be whole numbers from 1 to ${max}.`);
    }
    if (!unique.length) return null;
    return (unique as number[]).sort((a, b) => a - b);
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

  private async runJob(job: Job): Promise<void> {
    const dir = this.jobDir(job.id);
    mkdirSync(dir, { recursive: true });
    job.status = "downloading";
    job.stage = "Starting";
    await this.galleryReady;

    let result: StepResult;
    const ytPost = youTubePostId(job.url);
    if (ytPost) {
      result = await this.youTubePostStep(job, dir, ytPost);
    } else if (job.quality === "gallery") {
      if (!this.gallery) {
        result = { ok: false, error: 'Photo downloads need gallery-dl. Run "npm run setup" in the server folder.' };
      } else result = await this.galleryStep(job, dir);
    } else {
      result = await this.videoStep(job, dir);
      // No video in the post? Grab its photos instead.
      if (!result.ok && this.gallery && job.quality !== "audio" && !this.wasCancelled(job) &&
          /no video|isn't supported|image-only|nothing was downloaded/i.test(result.error)) {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        const g = await this.galleryStep(job, dir);
        if (g.ok) result = g;
      }
    }
    if (this.wasCancelled(job)) return;

    job.finishedAt = Date.now();
    job.progress = null;
    const files = listFiles(dir);
    if (result.ok && files.length) {
      job.status = "ready";
      job.stage = files.length > 1 ? `${files.length} files ready` : "Ready";
      job.files = files;
      job.title ??= titleFromPath(files[0].name);
    } else {
      job.status = "error";
      job.stage = "Failed";
      job.error = result.ok
        ? "Nothing was downloaded. The file may be bigger than the size limit, or the post has nothing to download."
        : result.error;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private wasCancelled(job: Job) {
    return !this.jobs.has(job.id) || job.status === "cancelled";
  }

  /** Downloads video/audio with yt-dlp. */
  private videoStep(job: Job, dir: string): Promise<StepResult> {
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

    let part = 0;
    return this.stream(job, { cmd: this.opts.ytDlpPath, args: [], label: "yt-dlp" }, args, (line) => {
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
    }).then((r) => (r.code === 0 ? { ok: true } : { ok: false, error: r.spawnError ?? friendlyError(r.stderr) }));
  }

  /** Downloads every photo/video in the post with gallery-dl. */
  private async galleryStep(job: Job, dir: string): Promise<StepResult> {
    job.status = "downloading";
    job.progress = null;
    job.stage = job.items ? `Getting ${job.items.length} selected file${job.items.length > 1 ? "s" : ""}` : "Getting photos";
    // Short links (pin.it, etc.) only point at the post; --range must apply to the post itself.
    const target = await this.resolveGalleryUrl(job.url);
    if (this.wasCancelled(job)) return { ok: false, error: "Cancelled" };
    const args = [
      ...this.galleryBaseArgs(job.items),
      "-D", dir,
      "--no-mtime",
      "--no-part",
      "--", target,
    ];
    let count = 0;
    return this.stream(job, this.gallery!, args, (line) => {
      // gallery-dl prints the path of each saved file ("# path" when skipped).
      if (line && !line.startsWith("[")) {
        count++;
        job.stage = `Downloaded ${count} file${count > 1 ? "s" : ""}`;
      }
    }).then((r) => {
      if (r.spawnError) return { ok: false, error: r.spawnError };
      // gallery-dl exits non-zero when some files failed; keep whatever did download.
      if (listFiles(dir).length) return { ok: true };
      return { ok: false, error: galleryError(r.stderr) };
    });
  }

  /** Saves the chosen images of a YouTube post. */
  private async youTubePostStep(job: Job, dir: string, id: string): Promise<StepResult> {
    job.status = "downloading";
    job.progress = null;
    job.stage = "Getting photos";
    try {
      const post = await fetchYouTubePost(id);
      const wanted = post.images
        .slice(0, this.opts.maxGalleryItems)
        .map((url, i) => ({ url, n: i + 1 }))
        .filter((x) => !job.items || job.items.includes(x.n));
      if (!wanted.length) return { ok: false, error: "This YouTube post has no photos." };
      job.title ??= post.text ? post.text.replace(/\s+/g, " ").slice(0, 120) : null;
      let done = 0;
      for (const { url, n } of wanted) {
        if (this.wasCancelled(job)) return { ok: false, error: "Cancelled" };
        await downloadImage(url, dir, `${id}_${n}`);
        done++;
        job.progress = Math.round((done / wanted.length) * 100);
        job.stage = `Downloaded ${done} of ${wanted.length}`;
      }
      return { ok: true };
    } catch (e) {
      if (listFiles(dir).length) return { ok: true }; // keep what did download
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Follows gallery-dl redirects ("queue" answers) to the real post URL. Cached briefly from /api/info. */
  private async resolveGalleryUrl(url: string): Promise<string> {
    const cached = this.resolvedUrls.get(url);
    if (cached && Date.now() - cached.at < 30 * 60_000) return cached.url;
    // Not looked up via /api/info first (e.g. "Try downloading anyway"): check now.
    const probe = await this.galleryProbe(url);
    return probe.url;
  }

  /** Runs a downloader for a job, feeding stdout lines to onLine. Handles timeout and cancel. */
  private stream(
    job: Job,
    launcher: Launcher,
    args: string[],
    onLine: (line: string) => void,
  ): Promise<{ code: number | null; stderr: string; spawnError?: string }> {
    return new Promise((resolve) => {
      let stderr = "";
      let outBuf = "";
      const proc = spawn(launcher.cmd, [...launcher.args, ...args], { windowsHide: true, env: childEnv() });
      this.procs.set(job.id, proc);
      const timeout = setTimeout(() => {
        stderr += "\nERROR: Took too long, stopped.";
        proc.kill("SIGKILL");
      }, this.opts.jobTimeoutMinutes * 60_000);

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

      let done = false;
      const finish = (code: number | null, err?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        this.procs.delete(job.id);
        if (outBuf.trim()) onLine(outBuf.trim());
        resolve({
          code,
          stderr,
          spawnError: err ? `Could not start ${launcher.label} (${err.message}). Run "npm run setup" in the server folder.` : undefined,
        });
      };
      proc.on("error", (err) => finish(null, err));
      proc.on("close", (code) => finish(code));
    });
  }

  private run(args: string[], timeoutMs: number): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      const proc = spawn(this.opts.ytDlpPath, args, { windowsHide: true, env: childEnv() });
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

  /** Runs gallery-dl and collects its output. */
  private runGallery(args: string[], timeoutMs: number): Promise<RunResult> {
    const g = this.gallery;
    if (!g) return Promise.resolve({ code: null, stdout: "", stderr: "gallery-dl is not installed" });
    return new Promise((resolve) => {
      const proc = spawn(g.cmd, [...g.args, ...args], { windowsHide: true, env: childEnv() });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
      proc.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
      proc.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      proc.on("error", (err) => {
        clearTimeout(timer);
        resolve({ code: null, stdout, stderr: String(err.message) });
      });
      proc.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  }

  /** items: 1-based positions to keep (null = the first maxGalleryItems). */
  private galleryBaseArgs(items: number[] | null = null): string[] {
    const range = items?.length ? toRanges(items) : `1-${this.opts.maxGalleryItems}`;
    const args = ["--config-ignore", "--range", range];
    if (this.opts.cookiesFile && existsSync(this.opts.cookiesFile)) args.push("--cookies", this.opts.cookiesFile);
    return args;
  }

  /** Finds a working gallery-dl: given paths, GALLERYDL_PATH, PATH, then Python. */
  private async detectGallery(): Promise<void> {
    const candidates: Launcher[] = [];
    for (const p of this.opts.galleryDlCandidates) if (p && existsSync(p)) candidates.push({ cmd: p, args: [], label: "gallery-dl" });
    if (process.env.GALLERYDL_PATH) candidates.push({ cmd: process.env.GALLERYDL_PATH, args: [], label: "gallery-dl" });
    candidates.push({ cmd: "gallery-dl", args: [], label: "gallery-dl" });
    const pythons = process.platform === "win32" ? ["py", "python", "python3"] : ["python3", "python"];
    for (const py of pythons) candidates.push({ cmd: py, args: ["-m", "gallery_dl"], label: "gallery-dl (Python)" });

    for (const c of candidates) {
      const ok = await new Promise<boolean>((resolve) => {
        const proc = spawn(c.cmd, [...c.args, "--version"], { windowsHide: true, env: childEnv() });
        const t = setTimeout(() => proc.kill("SIGKILL"), 15_000);
        proc.on("error", () => (clearTimeout(t), resolve(false)));
        proc.on("close", (code) => (clearTimeout(t), resolve(code === 0)));
      });
      if (ok) {
        this.gallery = c;
        return;
      }
    }
    this.gallery = null;
  }

  private async updateGallery(): Promise<string> {
    const g = this.gallery!;
    const pipUpdate = async (cmd: string, pre: string[]) => {
      const attempt = (extra: string[]) =>
        new Promise<number | null>((resolve) => {
          const proc = spawn(cmd, [...pre, "-m", "pip", "install", "-U", "gallery-dl", ...extra], { windowsHide: true, env: childEnv() });
          proc.on("error", () => resolve(null));
          proc.on("close", resolve);
        });
      if ((await attempt([])) === 0) return "updated";
      if ((await attempt(["--user"])) === 0) return "updated";
      if ((await attempt(["--break-system-packages"])) === 0) return "updated";
      return "could not update (try: pip install -U gallery-dl)";
    };
    // Python module install
    if (g.args[0] === "-m") return pipUpdate(g.cmd, []);
    // Inside a virtualenv (Docker): use that venv's Python
    const dirName = dirname(g.cmd);
    for (const py of ["python3", "python", "python.exe"]) {
      if (existsSync(join(dirName, py)) && g.cmd.includes(sep)) return pipUpdate(join(dirName, py), []);
    }
    // Standalone executable
    const r = await this.runGallery(["-U"], 180_000);
    const out = (r.stdout + "\n" + r.stderr).trim().split("\n").filter(Boolean);
    return out[out.length - 1] ?? (r.code === 0 ? "updated" : "could not update");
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

type StepResult = { ok: true } | { ok: false; error: string };

/** Hosts where posts are often photos or mixed photo/video carousels. */
const PHOTO_SITES = [
  "instagram.com", "pinterest.com", "pin.it", "x.com", "twitter.com", "reddit.com", "redd.it",
  "tumblr.com", "bsky.app", "facebook.com", "threads.net", "threads.com", "imgur.com", "flickr.com",
  "deviantart.com", "artstation.com", "vk.com", "weibo.com", "weibo.cn", "tiktok.com", "behance.net",
  "unsplash.com", "danbooru.donmai.us", "mastodon.social", "lofter.com", "xiaohongshu.com", "xhslink.com",
];

function isPhotoSite(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return PHOTO_SITES.some((h) => host === h || host.endsWith("." + h));
  } catch {
    return false;
  }
}

/** [1,2,3,5,7,8] -> "1-3,5,7-8" (gallery-dl's --range format). Expects sorted, unique numbers. */
export function toRanges(nums: number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < nums.length; i++) {
    const start = nums[i];
    while (i + 1 < nums.length && nums[i + 1] === nums[i] + 1) i++;
    parts.push(start === nums[i] ? String(start) : `${start}-${nums[i]}`);
  }
  return parts.join(",");
}

/** Best guess at a cover image for a video in gallery-dl's metadata. */
function videoThumb(meta: any): string | null {
  if (!meta || typeof meta !== "object") return null;
  const candidates = [
    meta.display_url, meta.thumbnail, meta.thumbnail_url, meta.cover, meta.preview, meta.poster,
    meta.video?.cover, meta.video?.thumbnail, meta.image?.url, meta.images?.orig?.url,
  ];
  const hit = candidates.find((v) => typeof v === "string" && /^https?:\/\//.test(v));
  return hit ?? null;
}

function listFiles(dir: string): { index: number; name: string; size: number }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => !n.startsWith(".") && !n.endsWith(".part") && !n.endsWith(".ytdl") && !/\.f\d+\.\w+$/.test(n))
    .filter((n) => statSync(join(dir, n)).isFile())
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((name, index) => ({ index, name, size: statSync(join(dir, name)).size }));
}

/** Child processes: make Python print UTF-8 so titles with emoji don't break on Windows. */
function childEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" };
}

/** Turns gallery-dl's error output into something a person can act on. */
export function galleryError(stderr: string): string {
  const low = stderr.toLowerCase();
  if (low.includes("unsupported url") || low.includes("no suitable extractor"))
    return "Nothing downloadable was found at this link (no video or photos).";
  if (low.includes("login") || low.includes("authoriz") || low.includes("authenticat") || low.includes("cookies") || low.includes("401") || low.includes("403"))
    return "This site needs you to be logged in for this post. Add a cookies file (see README).";
  if (low.includes("404") || low.includes("not found")) return "The post wasn't found. It may have been deleted or be private.";
  if (low.includes("429") || low.includes("rate limit")) return "The site is rate-limiting this server. Try again in a few minutes.";
  const errLine = stderr.split("\n").map((l) => l.trim()).filter((l) => /\[error\]/i.test(l)).pop();
  return errLine ? errLine.replace(/^\[[^\]]*\]\[error\]\s*/i, "") : "No photos or videos were found in this post.";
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
