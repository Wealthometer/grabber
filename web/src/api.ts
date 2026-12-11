import type { Quality } from "./sites";

/** One photo or video inside a post (carousel slide). */
export interface MediaItem {
  /** 1-based position in the post */
  index: number;
  type: "image" | "video";
  thumb: string | null;
}

export interface MediaInfo {
  /** "video" = yt-dlp found video; "gallery" = photos (or mixed) via gallery-dl */
  kind: "video" | "gallery";
  title: string;
  thumbnail: string | null;
  duration: number | null;
  uploader: string | null;
  site: string;
  webpageUrl: string;
  count: number;
  heights: number[];
  /** Photos + videos gallery-dl can grab from this post (null = not available) */
  galleryCount: number | null;
  imageCount: number;
  previews: string[];
  /** Every photo/video in the post, for picking which ones to download (may be missing on older servers). */
  items?: MediaItem[];
}

export interface JobFile {
  index: number;
  name: string;
  size: number;
}

export type JobStatus = "queued" | "downloading" | "processing" | "ready" | "error" | "cancelled";

export interface Job {
  id: string;
  url: string;
  quality: Quality;
  status: JobStatus;
  progress: number | null;
  stage: string;
  title: string | null;
  error: string | null;
  files: JobFile[];
}

export interface Health {
  ok: boolean;
  ytdlp: string;
  galleryDl?: string;
  needsKey: boolean;
}

export interface ServerConfig {
  baseUrl: string; // "" = same origin
  accessKey: string;
}

const STORAGE_KEY = "grabber.server";

function safeGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function loadConfig(): ServerConfig {
  const fallback: ServerConfig = { baseUrl: (import.meta.env.VITE_API_URL ?? "").trim(), accessKey: "" };
  const raw = safeGet(STORAGE_KEY);
  if (!raw) return fallback;
  try {
    const saved = JSON.parse(raw) as Partial<ServerConfig>;
    return {
      // A blank saved URL falls back to the built-in VITE_API_URL.
      baseUrl: typeof saved.baseUrl === "string" && saved.baseUrl.trim() ? saved.baseUrl : fallback.baseUrl,
      accessKey: typeof saved.accessKey === "string" ? saved.accessKey : "",
    };
  } catch {
    return fallback;
  }
}

export function saveConfig(cfg: ServerConfig) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    /* storage unavailable: settings last for this visit only */
  }
}

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export class Api {
  constructor(private cfg: ServerConfig) {}

  private base() {
    return this.cfg.baseUrl.replace(/\/+$/, "");
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.base() + path, {
        ...init,
        headers: {
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...(this.cfg.accessKey ? { "X-Access-Key": this.cfg.accessKey } : {}),
          ...init.headers,
        },
      });
    } catch {
      throw new ApiError(
        "Can't reach the server. Check the server address in Settings (a free Render server can take up to a minute to wake up).",
        0,
      );
    }
    if (res.status === 204) return undefined as T;
    let body: any = null;
    try {
      body = await res.json();
    } catch {
      /* not JSON */
    }
    if (!res.ok) throw new ApiError(body?.error ?? `Server error (${res.status})`, res.status);
    return body as T;
  }

  health() {
    return this.request<Health>("/api/health");
  }

  info(url: string) {
    return this.request<MediaInfo>("/api/info", { method: "POST", body: JSON.stringify({ url }) });
  }

  /** items: 1-based positions of the photos/videos to keep (gallery only; omit for all). */
  createJob(url: string, quality: Quality, title?: string, items?: number[]) {
    return this.request<Job>("/api/jobs", { method: "POST", body: JSON.stringify({ url, quality, title, items }) });
  }

  job(id: string) {
    return this.request<Job>(`/api/jobs/${encodeURIComponent(id)}`);
  }

  cancel(id: string) {
    return this.request<void>(`/api/jobs/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  update() {
    return this.request<{ message: string; version: string }>("/api/update", { method: "POST" });
  }

  /** All files of a job in one ZIP. */
  zipUrl(jobId: string) {
    const key = this.cfg.accessKey ? `?key=${encodeURIComponent(this.cfg.accessKey)}` : "";
    const path = `/api/jobs/${encodeURIComponent(jobId)}/zip${key}`;
    const base = this.base();
    return base ? base + path : new URL(path, window.location.origin).toString();
  }

  /** Direct link to a finished file (the key goes in the query because plain links can't send headers). */
  fileUrl(jobId: string, index: number) {
    const key = this.cfg.accessKey ? `?key=${encodeURIComponent(this.cfg.accessKey)}` : "";
    const path = `/api/jobs/${encodeURIComponent(jobId)}/files/${index}${key}`;
    const base = this.base();
    return base ? base + path : new URL(path, window.location.origin).toString();
  }
}
