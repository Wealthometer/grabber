import AsyncStorage from "@react-native-async-storage/async-storage";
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

export interface Settings {
  baseUrl: string;
  accessKey: string;
  autoDownload: boolean;
}

const KEY = "grabber.settings";
export const DEFAULT_SETTINGS: Settings = { baseUrl: "", accessKey: "", autoDownload: true };

export async function loadSettings(): Promise<Settings> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    return raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : DEFAULT_SETTINGS;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export async function saveSettings(s: Settings) {
  await AsyncStorage.setItem(KEY, JSON.stringify(s));
}

/** Accepts "192.168.1.5:3000" or "https://x.onrender.com/" and returns a clean base URL. */
export function normalizeBaseUrl(input: string): string {
  let v = input.trim().replace(/\/+$/, "");
  if (v && !/^https?:\/\//i.test(v)) v = "http://" + v;
  return v;
}

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export class Api {
  constructor(private s: Pick<Settings, "baseUrl" | "accessKey">) {}

  get configured() {
    return Boolean(this.s.baseUrl);
  }

  private async request<T>(path: string, init: RequestInit = {}, timeoutMs = 95_000): Promise<T> {
    if (!this.s.baseUrl) throw new ApiError("Set your server address in Settings first.", 0);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(this.s.baseUrl + path, {
        ...init,
        signal: controller.signal,
        headers: {
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...(this.s.accessKey ? { "X-Access-Key": this.s.accessKey } : {}),
        },
      });
    } catch {
      throw new ApiError(
        "Can't reach the server. Check the address in Settings, and that your phone and PC are on the same Wi-Fi (a free Render server can take up to a minute to wake up).",
        0,
      );
    } finally {
      clearTimeout(timer);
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
    return this.request<Health>("/api/health", {}, 70_000);
  }

  info(url: string) {
    return this.request<MediaInfo>("/api/info", { method: "POST", body: JSON.stringify({ url }) });
  }

  /** items: 1-based positions of the photos/videos to keep (gallery only; omit for all). */
  createJob(url: string, quality: Quality, title?: string, items?: number[]) {
    return this.request<Job>("/api/jobs", { method: "POST", body: JSON.stringify({ url, quality, title, items }) });
  }

  job(id: string) {
    return this.request<Job>(`/api/jobs/${encodeURIComponent(id)}`, {}, 20_000);
  }

  cancel(id: string) {
    return this.request<void>(`/api/jobs/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  update() {
    return this.request<{ message: string; version: string }>("/api/update", { method: "POST" }, 200_000);
  }

  fileUrl(jobId: string, index: number) {
    const key = this.s.accessKey ? `?key=${encodeURIComponent(this.s.accessKey)}` : "";
    return `${this.s.baseUrl}/api/jobs/${encodeURIComponent(jobId)}/files/${index}${key}`;
  }

  headers(): Record<string, string> {
    return this.s.accessKey ? { "X-Access-Key": this.s.accessKey } : {};
  }
}
