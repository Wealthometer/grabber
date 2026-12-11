// YouTube community posts (youtube.com/post/<id>): neither yt-dlp nor gallery-dl reads their images,
// so this pulls them straight from the page data.
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";

export interface YouTubePost {
  id: string;
  text: string | null;
  author: string | null;
  /** Full-size image URLs, in post order. */
  images: string[];
}

/** The post id if this is a YouTube post link, otherwise null. */
export function youTubePostId(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m)\./, "");
  if (host !== "youtube.com") return null;
  const path = u.pathname.match(/^\/post\/([\w-]{10,})/);
  if (path) return path[1];
  // Older links: /channel/<id>/community?lb=<postId> or /@name/community?lb=<postId>
  const lb = u.searchParams.get("lb");
  return lb && /\/community\/?$/.test(u.pathname) && /^[\w-]{10,}$/.test(lb) ? lb : null;
}

/** Image URL at a given size ("s0" = original). */
export function sizedImage(url: string, size: string): string {
  return url.replace(/=s\d+[^/]*$/, `=${size}`).replace(/=w\d+-h\d+[^/]*$/, `=${size}`);
}

export async function fetchYouTubePost(id: string, timeoutMs = 30_000): Promise<YouTubePost> {
  const res = await fetch(`https://www.youtube.com/post/${encodeURIComponent(id)}`, {
    headers: {
      "User-Agent": UA,
      "Accept-Language": "en-US,en;q=0.9",
      // Skips the EU cookie-consent page.
      Cookie: "SOCS=CAI",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 404) throw new Error("The post wasn't found. It may have been deleted.");
  if (!res.ok) throw new Error(`YouTube answered with an error (${res.status}).`);
  const html = await res.text();
  const data = readInitialData(html);
  if (!data) throw new Error("Could not read this YouTube post.");

  const posts: any[] = [];
  collect(data, posts);
  const post = posts.find((p) => p.postId === id) ?? posts[0];
  if (!post) throw new Error("The post wasn't found. It may have been deleted or be members-only.");

  const att = post.backstageAttachment ?? {};
  const renderers: any[] = att.postMultiImageRenderer?.images?.map((i: any) => i.backstageImageRenderer) ??
    (att.backstageImageRenderer ? [att.backstageImageRenderer] : []);
  const images = renderers
    .map((r) => {
      const thumbs: any[] = r?.image?.thumbnails ?? [];
      const best = thumbs.reduce((a, b) => ((b?.width ?? 0) > (a?.width ?? 0) ? b : a), thumbs[0]);
      return typeof best?.url === "string" ? sizedImage(absolute(best.url), "s0") : null;
    })
    .filter((u): u is string => Boolean(u));

  const text = runsText(post.contentText);
  const author = runsText(post.authorText);
  return { id, text, author, images };
}

/** Downloads one image into dir. Returns the file name. */
export async function downloadImage(url: string, dir: string, baseName: string, timeoutMs = 120_000): Promise<string> {
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok || !res.body) throw new Error(`Image download failed (${res.status}).`);
  const type = res.headers.get("content-type") ?? "";
  const ext = type.includes("png") ? "png" : type.includes("webp") ? "webp" : type.includes("gif") ? "gif" : "jpg";
  const name = `${baseName}.${ext}`;
  await pipeline(Readable.fromWeb(res.body as any), createWriteStream(join(dir, name)));
  return name;
}

function readInitialData(html: string): any | null {
  const start = html.search(/(?:var\s+ytInitialData|window\["ytInitialData"\])\s*=\s*\{/);
  if (start < 0) return null;
  const from = html.indexOf("{", start);
  const end = html.indexOf(";</script>", from);
  if (end < 0) return null;
  try {
    return JSON.parse(html.slice(from, end));
  } catch {
    return null;
  }
}

function collect(node: any, out: any[]) {
  if (Array.isArray(node)) {
    for (const v of node) collect(v, out);
  } else if (node && typeof node === "object") {
    if (node.backstagePostRenderer) out.push(node.backstagePostRenderer);
    for (const v of Object.values(node)) collect(v, out);
  }
}

function runsText(t: any): string | null {
  const s = Array.isArray(t?.runs) ? t.runs.map((r: any) => r?.text ?? "").join("") : t?.simpleText;
  return typeof s === "string" && s.trim() ? s.trim() : null;
}

function absolute(url: string): string {
  return url.startsWith("//") ? `https:${url}` : url;
}
