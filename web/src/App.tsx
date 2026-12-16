import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Api, ApiError, loadConfig, saveConfig, type Job, type MediaInfo, type ServerConfig } from "./api";
import {
  PLATFORMS,
  QUALITY_LABELS,
  detectPlatform,
  extractUrl,
  formatBytes,
  formatDuration,
  qualityOptions,
  type Quality,
} from "./sites";

/** Exposed by the Electron preload script when running as the desktop app. */
interface DesktopBridge {
  isDesktop: true;
  openDownloads(): void;
  showItem(name: string): void;
  onDownloaded(cb: (e: { name: string; state: string }) => void): () => void;
}
const desktop = (window as unknown as { grabberDesktop?: DesktopBridge }).grabberDesktop;

type Theme = "dark" | "light";
const THEME_KEY = "grabber.theme";

/** Light/dark: follows the device until the person picks one, then remembers it. */
function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() =>
    document.documentElement.dataset.theme === "light" ? "light" : "dark",
  );
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "light" ? "#f5f5f7" : "#000000");
  }, [theme]);
  // Keep following the device setting while the person hasn't chosen.
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const onChange = () => {
      if (!readStorage(THEME_KEY)) setTheme(mq.matches ? "light" : "dark");
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const toggle = () =>
    setTheme((t) => {
      const next = t === "dark" ? "light" : "dark";
      writeStorage(THEME_KEY, next);
      return next;
    });
  return [theme, toggle];
}

function ThemeIcon({ theme }: { theme: Theme }) {
  // Shows what you'll switch to: a sun in dark mode, a moon in light mode.
  return theme === "dark" ? (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <circle cx="12" cy="12" r="4.5" />
      <path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden>
      <path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11Z" />
    </svg>
  );
}

type Mode = "video" | "audio" | "photos";
const MODES: { id: Mode; label: string; hint: string }[] = [
  { id: "video", label: "Video", hint: "Saves the video in the quality you pick" },
  { id: "audio", label: "Audio", hint: "Saves just the sound as an MP3" },
  { id: "photos", label: "Photos", hint: "Saves every photo in the post, as a ZIP when there are several" },
];

interface HistoryItem {
  url: string;
  title: string;
  site: string;
  at: number;
}
const HISTORY_KEY = "grabber.history";
const MODE_KEY = "grabber.mode";

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStorage(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
}

function loadHistory(): HistoryItem[] {
  try {
    const v = JSON.parse(readStorage(HISTORY_KEY) ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function storeHistory(items: HistoryItem[]) {
  writeStorage(HISTORY_KEY, JSON.stringify(items.slice(0, 30)));
}

function loadMode(): Mode {
  const m = readStorage(MODE_KEY);
  return m === "audio" || m === "photos" ? m : "video";
}

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Short facts about a post, e.g. ["Pinterest", "2 photos"]. */
function facts(info: MediaInfo): string[] {
  const parts: string[] = [info.site];
  if (info.uploader) parts.push(info.uploader);
  if (info.kind === "gallery") {
    const videos = info.count - info.imageCount;
    if (info.imageCount) parts.push(plural(info.imageCount, "photo"));
    if (videos > 0) parts.push(plural(videos, "video"));
  } else {
    if (info.duration) parts.push(formatDuration(info.duration));
    if (info.count > 1) parts.push(plural(info.count, "video"));
  }
  return parts;
}

interface Action {
  quality: Quality;
  label: string;
  /** 1-based carousel items to keep; omitted = everything */
  picked?: number[];
  disabled?: boolean;
}

/** The carousel picker's state, when the post has several items. */
interface Pick {
  selected: number[];
  total: number;
}

/** The gallery download, respecting which carousel items are ticked. */
function galleryAction(count: number, pick: Pick | null): Action | null {
  if (!count) return null;
  if (!pick) return { quality: "gallery", label: count > 1 ? `Download all ${count}` : "Download photo" };
  const n = pick.selected.length;
  if (n === 0) return { quality: "gallery", label: "Pick at least one", disabled: true };
  if (n === pick.total) return { quality: "gallery", label: `Download all ${pick.total}` };
  return { quality: "gallery", label: `Download ${n} selected`, picked: pick.selected };
}

/** What the big button does for this post in this mode, plus the other choices. */
function actionsFor(
  info: MediaInfo,
  mode: Mode,
  pick: Pick | null,
): { main: Action | null; note: string | null; more: Action[] } {
  const photoCount = (info.kind === "gallery" ? info.count : info.galleryCount) ?? 0;
  const photos = galleryAction(photoCount, pick);
  // When only some items are ticked, still offer a one-tap "everything".
  const everything: Action[] =
    pick && pick.selected.length !== pick.total ? [{ quality: "gallery", label: `All ${pick.total}` }] : [];
  if (info.kind === "gallery") {
    const note = mode === "video" || mode === "audio" ? "This post has photos, no video." : null;
    return { main: photos, note, more: everything };
  }
  const videoActions: Action[] = qualityOptions(info.heights)
    .filter((q) => q !== "audio")
    .map((q) => ({ quality: q, label: q === "best" ? "Best quality" : QUALITY_LABELS[q] }));
  const mp3: Action = { quality: "audio", label: "MP3 audio" };

  if (mode === "audio") {
    return { main: { quality: "audio", label: "Download MP3" }, note: null, more: [...videoActions, ...(photos ? [photos] : [])] };
  }
  if (mode === "photos") {
    if (photos) return { main: photos, note: null, more: [...everything, ...videoActions, mp3] };
    return { main: null, note: "No photos in this post. You can save the video instead.", more: [...videoActions, mp3] };
  }
  const [best, ...rest] = videoActions;
  return {
    main: { quality: best.quality, label: "Download video" },
    note: null,
    more: [
      ...rest,
      mp3,
      ...(photos ? [photos.picked ? photos : { ...photos, label: `All photos & videos (${photoCount})` }] : []),
    ],
  };
}

function triggerDownload(href: string) {
  const a = document.createElement("a");
  a.href = href;
  a.rel = "noopener";
  a.setAttribute("download", "");
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Reads a link shared from another app (Android share menu -> /share?text=...). */
function readSharedLink(): string | null {
  if (window.location.pathname !== "/share") return null;
  const p = new URLSearchParams(window.location.search);
  const found = extractUrl([p.get("url"), p.get("text"), p.get("title")].filter(Boolean).join(" "));
  window.history.replaceState(null, "", "/");
  return found;
}

export default function App() {
  const [cfg, setCfg] = useState<ServerConfig>(loadConfig);
  const api = useMemo(() => new Api(desktop ? { baseUrl: "", accessKey: "" } : cfg), [cfg]);

  const [theme, toggleTheme] = useTheme();
  const [mode, setModeState] = useState<Mode>(loadMode);
  const [link, setLink] = useState("");
  const [info, setInfo] = useState<MediaInfo | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [history, setHistory] = useState<HistoryItem[]>(loadHistory);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  /** Which carousel items (1-based) are ticked for download. */
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const autoSaved = useRef<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const setMode = (m: Mode) => {
    setModeState(m);
    writeStorage(MODE_KEY, m);
  };

  const items = info?.items ?? [];
  const canPick = items.length > 1;
  // Everything starts ticked whenever a new post loads.
  useEffect(() => setSelected(new Set((info?.items ?? []).map((i) => i.index))), [info]);
  const toggleItem = (index: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });

  const platform = useMemo(() => {
    const u = extractUrl(link);
    return u ? detectPlatform(u) : null;
  }, [link]);

  const reset = () => {
    setInfo(null);
    setJob(null);
    setError(null);
    setSavedNote(null);
  };

  const fetchInfo = useCallback(
    async (raw: string) => {
      const url = extractUrl(raw);
      reset();
      if (!url) {
        setError("That isn't a link. Copy the post's link from the app (Share → Copy link) and paste it here.");
        return;
      }
      setLink(url);
      setLoadingInfo(true);
      try {
        setInfo(await api.info(url));
      } catch (e) {
        handleError(e);
      } finally {
        setLoadingInfo(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [api],
  );

  function handleError(e: unknown) {
    if (e instanceof ApiError && e.status === 401) {
      setError("This server needs an access key. Add it in Settings.");
      setShowSettings(true);
    } else {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  /** picked: 1-based item positions to download (gallery only); omit for everything. */
  async function startDownload(quality: Quality, picked?: number[]) {
    const url = extractUrl(link);
    if (!url) return;
    setError(null);
    setSavedNote(null);
    try {
      const created = await api.createJob(url, quality, info?.title, picked?.length ? picked : undefined);
      setJob(created);
      const item: HistoryItem = {
        url,
        title: info?.title ?? url,
        site: info?.site ?? platform?.name ?? "",
        at: Date.now(),
      };
      const next = [item, ...history.filter((h) => h.url !== url)];
      setHistory(next);
      storeHistory(next);
    } catch (e) {
      handleError(e);
    }
  }

  // Poll the job until it's done.
  useEffect(() => {
    if (!job || ["ready", "error", "cancelled"].includes(job.status)) return;
    let stop = false;
    const t = setInterval(async () => {
      try {
        const j = await api.job(job.id);
        if (!stop) setJob(j);
      } catch (e) {
        if (!stop) {
          handleError(e);
          setJob(null);
        }
      }
    }, 1000);
    return () => {
      stop = true;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.id, job?.status, api]);

  // When ready, save the file(s) automatically (once per job).
  useEffect(() => {
    if (job?.status !== "ready" || autoSaved.current === job.id) return;
    autoSaved.current = job.id;
    // Several files (e.g. a photo carousel) come as one ZIP.
    if (job.files.length > 1) triggerDownload(api.zipUrl(job.id));
    else if (job.files[0]) triggerDownload(api.fileUrl(job.id, job.files[0].index));
  }, [job, api]);

  // Desktop: show where files were saved.
  useEffect(() => {
    if (!desktop) return;
    return desktop.onDownloaded((e) =>
      setSavedNote(e.state === "completed" ? `Saved to Downloads: ${e.name}` : `Download ${e.state}: ${e.name}`),
    );
  }, []);

  // Link shared from the Android share menu.
  useEffect(() => {
    const shared = readSharedLink();
    if (shared) {
      setLink(shared);
      fetchInfo(shared);
    }
  }, [fetchInfo]);

  async function pasteFromClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      const url = extractUrl(text);
      if (url) {
        setLink(url);
        fetchInfo(url);
      } else setError("Your clipboard has no link in it. Copy the post's link first.");
    } catch {
      setError("Your browser blocked the clipboard. Click in the box and paste with Ctrl+V (or long-press on a phone).");
      inputRef.current?.focus();
    }
  }

  const busy = !!job && (job.status === "queued" || job.status === "downloading" || job.status === "processing");
  const pick: Pick | null = canPick
    ? { selected: [...selected].sort((a, b) => a - b), total: items.length }
    : null;
  const actions = info ? actionsFor(info, mode, pick) : null;
  const activeMode = MODES.find((m) => m.id === mode)!;
  const working = platforms();

  return (
    <div className="page">
      <header className="bar">
        <a className="logo" href="/" aria-label="Grabber home">
          <img src="/icon.svg" alt="" width={28} height={28} />
          Grabber
        </a>
        <nav className="bar-actions">
          {desktop && (
            <button className="text-btn" onClick={() => desktop.openDownloads()}>
              Open Downloads
            </button>
          )}
          <button className="text-btn" onClick={() => setShowSettings(true)}>
            Settings
          </button>
          <button
            className="theme-toggle"
            onClick={toggleTheme}
            aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            title={theme === "dark" ? "Light theme" : "Dark theme"}
          >
            <ThemeIcon theme={theme} />
          </button>
        </nav>
      </header>

      <main>
        <section className="hero">
          <h1 className="display" aria-label="Grab anything.">
            <span>Grab</span>
            <span>anything.</span>
          </h1>

          <div className="hero-side">
            <p className="lede">
              Save videos, sound and photo carousels from TikTok, Instagram, YouTube, X, Pinterest and 1,600 more
              sites. Paste a link, get the file.
            </p>
            <ul className="perks">
              <li>No sign-up</li>
              <li>No watermark</li>
              <li>No limit</li>
            </ul>
          </div>

          <div className="tool" aria-busy={loadingInfo || busy}>
            <div className="tabs" role="tablist" aria-label="What to save">
              {MODES.map((m) => (
                <button
                  key={m.id}
                  role="tab"
                  aria-selected={mode === m.id}
                  className={mode === m.id ? "tab on" : "tab"}
                  onClick={() => setMode(m.id)}
                >
                  {m.label}
                </button>
              ))}
            </div>
            <p className="tool-hint">{activeMode.hint}.</p>

            <form
              className="field"
              onSubmit={(e) => {
                e.preventDefault();
                fetchInfo(link);
              }}
            >
              <label className="sr-only" htmlFor="link">
                Link to a post
              </label>
              {platform && (
                <span className="site-tag" style={{ ["--site" as string]: platform.color }}>
                  {platform.name}
                </span>
              )}
              <input
                id="link"
                ref={inputRef}
                value={link}
                onChange={(e) => setLink(e.target.value)}
                placeholder="Paste a link to a post"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
              />
              {link ? (
                <button type="button" className="field-btn" onClick={() => (setLink(""), reset())}>
                  Clear
                </button>
              ) : (
                <button type="button" className="field-btn" onClick={pasteFromClipboard}>
                  Paste
                </button>
              )}
            </form>
            <button
              className={info || job ? "go quiet" : "go"}
              onClick={() => fetchInfo(link)}
              disabled={loadingInfo || !link.trim()}
            >
              {loadingInfo ? "Reading the post…" : "Get it"}
            </button>

            {platform?.note && !info && !error && <p className="tool-note">{platform.name}: {platform.note}.</p>}

            {error && (
              <div className="alert" role="alert">
                <p>{error}</p>
                {!info && extractUrl(link) && !loadingInfo && !busy && (
                  <button className="text-btn dark" onClick={() => startDownload(mode === "photos" ? "gallery" : mode === "audio" ? "audio" : "best")}>
                    Try downloading anyway
                  </button>
                )}
              </div>
            )}

            {loadingInfo && (
              <div className="post loading" aria-hidden>
                <div className="thumb" />
                <div className="lines">
                  <i />
                  <i />
                </div>
              </div>
            )}

            {info && actions && (
              <div className="post">
                <div className="post-head">
                  {info.thumbnail ? (
                    <img className="thumb" src={info.thumbnail} alt="" referrerPolicy="no-referrer" />
                  ) : (
                    <div className="thumb empty" />
                  )}
                  <div className="post-meta">
                    <h2 title={info.title}>{info.title}</h2>
                    <ul className="facts">
                      {facts(info).map((f) => (
                        <li key={f}>{f}</li>
                      ))}
                    </ul>
                  </div>
                </div>

                {canPick && (
                  <div className="picker">
                    <div className="picker-head">
                      <span>
                        {selected.size} of {items.length} selected. Tap a tile to leave it out.
                      </span>
                      <button
                        type="button"
                        className="text-btn dark"
                        onClick={() =>
                          setSelected(selected.size === items.length ? new Set() : new Set(items.map((i) => i.index)))
                        }
                      >
                        {selected.size === items.length ? "Select none" : "Select all"}
                      </button>
                    </div>
                    <div className="tiles">
                      {items.map((it) => {
                        const on = selected.has(it.index);
                        const kind = it.type === "video" ? "Video" : "Photo";
                        return (
                          <button
                            type="button"
                            key={it.index}
                            className={on ? "tile on" : "tile"}
                            onClick={() => toggleItem(it.index)}
                            aria-pressed={on}
                            aria-label={`${kind} ${it.index}`}
                          >
                            {it.thumb ? (
                              <img src={it.thumb} alt="" loading="lazy" referrerPolicy="no-referrer" />
                            ) : (
                              <span className="tile-ph">{kind}</span>
                            )}
                            {it.type === "video" && it.thumb && <span className="tile-badge">Video</span>}
                            <span className="tile-num">{it.index}</span>
                            <span className="tile-check" aria-hidden />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {!canPick && info.previews.length > 1 && (
                  <div className="previews">
                    {info.previews.map((src, i) => (
                      <img key={src + i} src={src} alt="" loading="lazy" referrerPolicy="no-referrer" />
                    ))}
                    {info.imageCount > info.previews.length && (
                      <span>+{info.imageCount - info.previews.length}</span>
                    )}
                  </div>
                )}

                {actions.note && <p className="tool-note">{actions.note}</p>}
                {actions.main && !job && (
                  <button
                    className="go"
                    disabled={busy || actions.main.disabled}
                    onClick={() => startDownload(actions.main!.quality, actions.main!.picked)}
                  >
                    {actions.main.label}
                  </button>
                )}
                {actions.more.length > 0 && (
                  <div className="chips" aria-label="Other formats">
                    {actions.more.map((a) => (
                      <button
                        key={a.label}
                        className="chip"
                        disabled={busy || a.disabled}
                        onClick={() => startDownload(a.quality, a.picked)}
                      >
                        {a.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {job && (
              <div className={`job ${job.status}`} aria-live="polite">
                <div className="job-head">
                  <strong>{job.title ?? info?.title ?? "Your download"}</strong>
                  <span>{job.status === "error" ? "Failed" : job.stage}</span>
                </div>
                {busy && (
                  <div className="meter">
                    <div
                      className={job.progress == null ? "sweep" : ""}
                      style={job.progress == null ? undefined : { width: `${job.progress}%` }}
                    />
                  </div>
                )}
                {busy && (
                  <button className="text-btn dark" onClick={() => (api.cancel(job.id).catch(() => {}), setJob(null))}>
                    Cancel
                  </button>
                )}
                {job.status === "error" && <p className="job-error">{job.error}</p>}
                {job.status === "ready" && job.files.length > 1 && (
                  <a className="go as-link" href={api.zipUrl(job.id)} download>
                    Download all {job.files.length} as ZIP
                  </a>
                )}
                {job.status === "ready" && (
                  <ul className="files">
                    {job.files.map((f) => (
                      <li key={f.index}>
                        <span className="file-name">{f.name}</span>
                        <span className="file-size">{formatBytes(f.size)}</span>
                        <a className="chip" href={api.fileUrl(job.id, f.index)} download>
                          Save
                        </a>
                      </li>
                    ))}
                  </ul>
                )}
                {savedNote && <p className="saved">{savedNote}</p>}
                {job.status === "ready" && !desktop && (
                  <p className="tool-note">
                    Nothing saved? Use the Save button. On iPhone, open the file, then Share and Save.
                  </p>
                )}
              </div>
            )}
          </div>

          <section className="steps" aria-labelledby="steps-title">
            <h2 id="steps-title">Three steps, no account.</h2>
            <ol>
              <li>
                <h3>Copy the link</h3>
                <p>In the app, tap Share on the post and choose Copy link.</p>
              </li>
              <li>
                <h3>Paste it here</h3>
                <p>Pick Video, Audio or Photos, then press Get it.</p>
              </li>
              <li>
                <h3>It's saved</h3>
                <p>The file lands in your downloads. Carousels arrive as one ZIP.</p>
              </li>
            </ol>
            <p className="steps-tip">
              On Android, install this page (browser menu, then Install app) and Grabber shows up in every app's Share
              menu.
            </p>
          </section>
        </section>

        <section className="bands" aria-label="Sites you can download from">
          <div className="band band-a" aria-hidden>
            <div className="band-track">
              {[0, 1].map((k) => (
                <span key={k}>
                  {working.map((p) => (
                    <b key={p.name}>{p.name}</b>
                  ))}
                </span>
              ))}
            </div>
          </div>
          <div className="band band-b" aria-hidden>
            <div className="band-track reverse">
              {[0, 1].map((k) => (
                <span key={k}>
                  {[...working].reverse().map((p) => (
                    <b key={p.name}>{p.name}</b>
                  ))}
                </span>
              ))}
            </div>
          </div>
          <p className="sr-only">Works with {working.map((p) => p.name).join(", ")}, and 1,600 more sites.</p>
        </section>


        {history.length > 0 && (
          <section className="recent">
            <div className="recent-head">
              <h2>Recent</h2>
              <button className="text-btn" onClick={() => (setHistory([]), storeHistory([]))}>
                Clear list
              </button>
            </div>
            <ul>
              {history.slice(0, 8).map((h) => (
                <li key={h.url + h.at}>
                  <button
                    onClick={() => {
                      setLink(h.url);
                      fetchInfo(h.url);
                      window.scrollTo({ top: 0, behavior: "smooth" });
                    }}
                  >
                    <span className="recent-title">{h.title}</span>
                    <span className="recent-site">{h.site}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </main>

      <footer className="foot">
        <p>For saving things to watch offline. Please don't re-upload other people's work.</p>
        <p className="wordmark" aria-hidden>
          Grabber
        </p>
      </footer>

      {showSettings && (
        <Settings
          cfg={cfg}
          api={api}
          onClose={() => setShowSettings(false)}
          onSave={(c) => {
            setCfg(c);
            saveConfig(c);
            setShowSettings(false);
            setError(null);
          }}
        />
      )}
    </div>
  );
}

function platforms() {
  return PLATFORMS.filter((p) => !p.unsupported);
}

function Settings(props: { cfg: ServerConfig; api: Api; onSave(c: ServerConfig): void; onClose(): void }) {
  const [baseUrl, setBaseUrl] = useState(props.cfg.baseUrl);
  const [accessKey, setAccessKey] = useState(props.cfg.accessKey);
  const [status, setStatus] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  const draftApi = () => (desktop ? props.api : new Api({ baseUrl: baseUrl.trim(), accessKey: accessKey.trim() }));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && props.onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props]);

  async function test() {
    setWorking(true);
    setStatus("Testing the connection…");
    try {
      const h = await draftApi().health();
      setStatus(
        `Connected. yt-dlp ${h.ytdlp}, gallery-dl ${h.galleryDl ?? "missing"}${h.needsKey ? ", access key required" : ""}.`,
      );
    } catch (e) {
      setStatus(e instanceof Error ? e.message : String(e));
    } finally {
      setWorking(false);
    }
  }

  async function updateEngine() {
    setWorking(true);
    setStatus("Updating the downloaders. This can take a minute.");
    try {
      const r = await draftApi().update();
      setStatus(`${r.message} (yt-dlp is now ${r.version})`);
    } catch (e) {
      setStatus(e instanceof Error ? e.message : String(e));
    } finally {
      setWorking(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <h2 id="settings-title">Settings</h2>
        {!desktop && (
          <>
            <label>
              Server address
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="Leave empty to use the built-in server"
                inputMode="url"
                spellCheck={false}
                autoFocus
              />
            </label>
            <label>
              Access key
              <input
                value={accessKey}
                onChange={(e) => setAccessKey(e.target.value)}
                placeholder="Optional; bypasses public usage limits"
                type="password"
              />
            </label>
            <p className="tool-note">
              Public use is limited by IP.{" "}
              <a href="mailto:wealthhajoh87@gmail.com">Email for an access key</a> to bypass those limits.
            </p>
          </>
        )}
        {desktop && <p className="tool-note">The desktop app runs its own downloader on this computer. No server needed.</p>}
        {status && (
          <p className="modal-status" role="status">
            {status}
          </p>
        )}
        <div className="modal-row">
          <button className="chip" onClick={test} disabled={working}>
            Test connection
          </button>
          <button className="chip" onClick={updateEngine} disabled={working}>
            Update downloaders
          </button>
        </div>
        <p className="tool-note">If a site suddenly stops working, update the downloaders.</p>
        <div className="modal-row end">
          <button className="text-btn dark" onClick={props.onClose}>
            Cancel
          </button>
          {!desktop && (
            <button className="go small" onClick={() => props.onSave({ baseUrl: baseUrl.trim(), accessKey: accessKey.trim() })}>
              Save settings
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
