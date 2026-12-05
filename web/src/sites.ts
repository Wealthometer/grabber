// Popular platforms (all handled by yt-dlp). Used for the "works with" list and to label links.
// NOTE: the same file is copied into mobile/src/sites.ts. Keep them in sync.

export interface Platform {
  name: string;
  color: string;
  hosts: string[];
  note?: string;
  /** Recognised, but yt-dlp can't download from it yet. */
  unsupported?: boolean;
}

export const PLATFORMS: Platform[] = [
  { name: "YouTube", color: "#ff0033", hosts: ["youtube.com", "youtu.be", "youtube-nocookie.com"] },
  { name: "TikTok", color: "#25f4ee", hosts: ["tiktok.com"] },
  { name: "Instagram", color: "#e1306c", hosts: ["instagram.com", "instagr.am"], note: "Some posts need cookies" },
  { name: "Facebook", color: "#1877f2", hosts: ["facebook.com", "fb.watch", "fb.com"], note: "Some posts need cookies" },
  { name: "X / Twitter", color: "#e7e9ea", hosts: ["x.com", "twitter.com"] },
  { name: "Pinterest", color: "#e60023", hosts: ["pinterest.com", "pin.it"] },
  { name: "LinkedIn", color: "#0a66c2", hosts: ["linkedin.com", "lnkd.in"], note: "Public posts only without cookies" },
  { name: "Snapchat", color: "#fffc00", hosts: ["snapchat.com"], note: "Spotlight videos" },
  { name: "Reddit", color: "#ff4500", hosts: ["reddit.com", "redd.it"] },
  { name: "Threads", color: "#ffffff", hosts: ["threads.net", "threads.com"], note: "Not supported by yt-dlp yet", unsupported: true },
  { name: "Vimeo", color: "#1ab7ea", hosts: ["vimeo.com"] },
  { name: "Twitch", color: "#9146ff", hosts: ["twitch.tv"] },
  { name: "Dailymotion", color: "#0066dc", hosts: ["dailymotion.com", "dai.ly"] },
  { name: "Bluesky", color: "#1185fe", hosts: ["bsky.app"] },
  { name: "Tumblr", color: "#36465d", hosts: ["tumblr.com"] },
  { name: "Kick", color: "#53fc18", hosts: ["kick.com"] },
  { name: "Likee", color: "#ff3b7f", hosts: ["likee.video", "l.likee.video"] },
  { name: "Rumble", color: "#85c742", hosts: ["rumble.com"] },
  { name: "Streamable", color: "#0f90fa", hosts: ["streamable.com"] },
  { name: "Bilibili", color: "#00a1d6", hosts: ["bilibili.com", "b23.tv"] },
  { name: "VK", color: "#0077ff", hosts: ["vk.com", "vkvideo.ru"] },
  { name: "9GAG", color: "#ffffff", hosts: ["9gag.com"] },
  { name: "Imgur", color: "#1bb76e", hosts: ["imgur.com"] },
  { name: "Telegram", color: "#26a5e4", hosts: ["t.me"], note: "Public channels" },
  { name: "Douyin", color: "#fe2c55", hosts: ["douyin.com"] },
  { name: "Weibo", color: "#e6162d", hosts: ["weibo.com", "weibo.cn"] },
  { name: "SoundCloud", color: "#ff5500", hosts: ["soundcloud.com"], note: "Audio" },
  { name: "Loom", color: "#625df5", hosts: ["loom.com"] },
];

/** Pulls the first http(s) link out of any text (shared text often has extra words around it). */
export function extractUrl(input: string): string | null {
  const match = input.match(/https?:\/\/[^\s<>"'`]+/i);
  if (!match) return null;
  return match[0].replace(/[).,!?\]}]+$/, "");
}

export function detectPlatform(link: string): Platform | null {
  try {
    const host = new URL(link).hostname.toLowerCase().replace(/^www\.|^m\.|^mobile\./, "");
    return PLATFORMS.find((p) => p.hosts.some((h) => host === h || host.endsWith("." + h))) ?? null;
  } catch {
    return null;
  }
}

export function formatDuration(sec: number | null | undefined): string {
  if (!sec || !isFinite(sec)) return "";
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export type Quality = "best" | "1080" | "720" | "480" | "360" | "audio" | "gallery";

export const QUALITY_LABELS: Record<Quality, string> = {
  best: "Best",
  "1080": "1080p",
  "720": "720p",
  "480": "480p",
  "360": "360p",
  audio: "MP3",
  gallery: "All photos & videos",
};

/** Which quality buttons make sense for a video with these heights. */
export function qualityOptions(heights: number[]): Quality[] {
  const max = heights.length ? Math.max(...heights) : 0;
  const caps: Quality[] = (["1080", "720", "480", "360"] as const).filter((q) => max > Number(q));
  return ["best", ...caps, "audio"];
}
