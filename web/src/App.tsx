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

interface HistoryItem {
  url: string;
  title: string;
  site: string;
  at: number;
}
const HISTORY_KEY = "grabber.history";

function loadHistory(): HistoryItem[] {
  try {
    const v = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function storeHistory(items: HistoryItem[]) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(0, 30)));
  } catch {
    /* ignore */
  }
}

function describe(info: MediaInfo): string {
  const parts: string[] = [info.site];
  if (info.uploader) parts.push(info.uploader);
  if (info.kind === "gallery") {
    const videos = info.count - info.imageCount;
    if (info.imageCount) parts.push(`${info.imageCount} photo${info.imageCount > 1 ? "s" : ""}`);
    if (videos > 0) parts.push(`${videos} video${videos > 1 ? "s" : ""}`);
  } else {
    if (info.duration) parts.push(formatDuration(info.duration));
    if (info.count > 1) parts.push(`${info.count} videos`);
  }
  return parts.join(" · ");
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
        setError("Paste a link from TikTok, Instagram, YouTube, X, Facebook…");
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
      } else setError("No link found on your clipboard.");
    } catch {
      setError("Clipboard access was blocked. Long-press the box and paste instead.");
    }
  }

  const busy = job && (job.status === "queued" || job.status === "downloading" || job.status === "processing");

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <img src="/icon.svg" alt="" width={32} height={32} />
          <span>Grabber</span>
        </div>
        <div className="top-actions">
          {desktop && (
            <button className="ghost" onClick={() => desktop.openDownloads()}>
              Open Downloads
            </button>
          )}
          <button className="ghost" onClick={() => setShowSettings(true)} aria-label="Settings">
            ⚙︎ Settings
          </button>
        </div>
      </header>

      <main>
        <h1>Download anything.</h1>
        <p className="sub">Videos, photos and carousels from TikTok, Instagram, YouTube, X, Facebook, Pinterest and 1,600+ more sites.</p>

        <form
          className="link-box"
          onSubmit={(e) => {
            e.preventDefault();
            fetchInfo(link);
          }}
        >
          <div className="input-wrap">
            {platform && (
              <span className="chip" style={{ borderColor: platform.color, color: platform.color }}>
                {platform.name}
              </span>
            )}
            <input
              value={link}
              onChange={(e) => setLink(e.target.value)}
              placeholder="Paste a link to a video or post"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
            />
            {link && (
              <button type="button" className="clear" onClick={() => (setLink(""), reset())} aria-label="Clear">
                ×
              </button>
            )}
          </div>
          <div className="row">
            <button type="button" className="secondary" onClick={pasteFromClipboard}>
              Paste
            </button>
            <button type="submit" className="primary" disabled={loadingInfo || !link.trim()}>
              {loadingInfo ? "Looking…" : "Get it"}
            </button>
          </div>
        </form>

        {platform?.note && !info && <p className="hint">{platform.name}: {platform.note}</p>}

        {error && (
          <div className="error">
            <p>{error}</p>
            {!info && extractUrl(link) && !loadingInfo && (
              <button className="link-btn" onClick={() => startDownload("best")}>
                Try downloading anyway
              </button>
            )}
          </div>
        )}

        {loadingInfo && (
          <div className="card skeleton">
            <div className="thumb" />
            <div className="lines">
              <div />
              <div />
            </div>
          </div>
        )}

        {info && (
          <section className="card">
            <div className="media">
              {info.thumbnail ? (
                <img className="thumb" src={info.thumbnail} alt="" referrerPolicy="no-referrer" />
              ) : (
                <div className="thumb placeholder">▶</div>
              )}
              <div className="meta">
                <h2 title={info.title}>{info.title}</h2>
                <p>{describe(info)}</p>
              </div>
            </div>
            {canPick && (
              <div className="picker">
                <div className="picker-head">
                  <span>
                    {selected.size} of {items.length} selected · tap to choose
                  </span>
                  {selected.size === items.length ? (
                    <button type="button" className="link-btn" onClick={() => setSelected(new Set())}>
                      Select none
                    </button>
                  ) : (
                    <button type="button" className="link-btn" onClick={() => setSelected(new Set(items.map((i) => i.index)))}>
                      Select all
                    </button>
                  )}
                </div>
                <div className="previews pick">
                  {items.map((it) => {
                    const on = selected.has(it.index);
                    return (
                      <button
                        type="button"
                        key={it.index}
                        className={`tile${on ? " on" : ""}`}
                        onClick={() => toggleItem(it.index)}
                        aria-pressed={on}
                        aria-label={`${it.type === "video" ? "Video" : "Photo"} ${it.index}`}
                      >
                        {it.thumb ? (
                          <img src={it.thumb} alt="" loading="lazy" referrerPolicy="no-referrer" />
                        ) : (
                          <span className="ph">{it.type === "video" ? "▶" : "🖼"}</span>
                        )}
                        {it.type === "video" && it.thumb && <span className="badge">▶</span>}
                        <span className="num">{it.index}</span>
                        <span className="check">{on ? "✓" : ""}</span>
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
                {info.imageCount > info.previews.length && <span>+{info.imageCount - info.previews.length}</span>}
              </div>
            )}
            <div className="qualities">
              {info.kind === "gallery" ? (
                canPick ? (
                  <>
                    <button
                      className="primary"
                      disabled={!!busy || selected.size === 0}
                      onClick={() => startDownload("gallery", selected.size === items.length ? undefined : [...selected])}
                    >
                      {selected.size === 0
                        ? "Pick at least one"
                        : selected.size === items.length
                          ? `Download all ${items.length} (ZIP)`
                          : `Download ${selected.size} selected${selected.size > 1 ? " (ZIP)" : ""}`}
                    </button>
                    {selected.size !== items.length && (
                      <button className="secondary" disabled={!!busy} onClick={() => startDownload("gallery")}>
                        All {items.length}
                      </button>
                    )}
                  </>
                ) : (
                  <button className="primary" disabled={!!busy} onClick={() => startDownload("gallery")}>
                    {info.count > 1 ? `Download all ${info.count} (ZIP)` : "Download"}
                  </button>
                )
              ) : (
                <>
                  {qualityOptions(info.heights).map((q) => (
                    <button key={q} className={q === "best" ? "primary" : "secondary"} disabled={!!busy} onClick={() => startDownload(q)}>
                      {QUALITY_LABELS[q]}
                    </button>
                  ))}
                  {info.galleryCount != null && (
                    <button className="secondary wide" disabled={!!busy} onClick={() => startDownload("gallery")}>
                      All photos &amp; videos ({info.galleryCount})
                    </button>
                  )}
                  {canPick && selected.size > 0 && selected.size < items.length && (
                    <button className="primary wide" disabled={!!busy} onClick={() => startDownload("gallery", [...selected])}>
                      Download {selected.size} selected
                    </button>
                  )}
                </>
              )}
            </div>
          </section>
        )}

        {job && (
          <section className={`card job ${job.status}`}>
            <div className="job-head">
              <strong>{job.title ?? info?.title ?? "Download"}</strong>
              <span>{job.status === "error" ? "Failed" : job.stage}</span>
            </div>
            {busy && (
              <div className="bar">
                <div
                  className={job.progress == null ? "indeterminate" : ""}
                  style={job.progress == null ? undefined : { width: `${job.progress}%` }}
                />
              </div>
            )}
            {busy && (
              <button className="link-btn" onClick={() => (api.cancel(job.id).catch(() => {}), setJob(null))}>
                Cancel
              </button>
            )}
            {job.status === "error" && <p className="error-text">{job.error}</p>}
            {job.status === "ready" && job.files.length > 1 && (
              <a className="primary zip" href={api.zipUrl(job.id)} download>
                Download all {job.files.length} as ZIP
              </a>
            )}
            {job.status === "ready" && (
              <ul className="files">
                {job.files.map((f) => (
                  <li key={f.index}>
                    <span>
                      {f.name} <small>{formatBytes(f.size)}</small>
                    </span>
                    <a className="secondary small" href={api.fileUrl(job.id, f.index)} download>
                      {job.files.length > 1 ? "Save" : "Save again"}
                    </a>
                  </li>
                ))}
              </ul>
            )}
            {savedNote && <p className="hint ok">{savedNote}</p>}
            {job.status === "ready" && !desktop && (
              <p className="hint">
                If nothing saved, tap the button again. On iPhone, open the file and use Share → Save.
              </p>
            )}
          </section>
        )}

        {history.length > 0 && (
          <section className="history">
            <div className="section-head">
              <h3>Recent</h3>
              <button className="link-btn" onClick={() => (setHistory([]), storeHistory([]))}>
                Clear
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
                    <span className="h-title">{h.title}</span>
                    <span className="h-site">{h.site}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="platforms">
          <h3>Works with</h3>
          <div className="chips">
            {PLATFORMS.filter((p) => !p.unsupported).map((p) => (
              <span key={p.name} className="chip" title={p.note} style={{ borderColor: p.color + "66" }}>
                <i style={{ background: p.color }} />
                {p.name}
              </span>
            ))}
            <span className="chip more">+ 1,600 more</span>
          </div>
        </section>
      </main>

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

function Settings(props: { cfg: ServerConfig; api: Api; onSave(c: ServerConfig): void; onClose(): void }) {
  const [baseUrl, setBaseUrl] = useState(props.cfg.baseUrl);
  const [accessKey, setAccessKey] = useState(props.cfg.accessKey);
  const [status, setStatus] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  const draftApi = () => (desktop ? props.api : new Api({ baseUrl: baseUrl.trim(), accessKey: accessKey.trim() }));

  async function test() {
    setWorking(true);
    setStatus("Testing…");
    try {
      const h = await draftApi().health();
      setStatus(
        `Connected ✓  yt-dlp ${h.ytdlp} · gallery-dl ${h.galleryDl ?? "missing"}${h.needsKey ? " · key required" : ""}`,
      );
    } catch (e) {
      setStatus(e instanceof Error ? e.message : String(e));
    } finally {
      setWorking(false);
    }
  }

  async function updateEngine() {
    setWorking(true);
    setStatus("Updating yt-dlp… this can take a minute.");
    try {
      const r = await draftApi().update();
      setStatus(`${r.message} (now ${r.version})`);
    } catch (e) {
      setStatus(e instanceof Error ? e.message : String(e));
    } finally {
      setWorking(false);
    }
  }

  return (
    <div className="sheet-backdrop" onClick={props.onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Settings">
        <h2>Settings</h2>
        {!desktop && (
          <>
            <label>
              Server address
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="Empty = this website's own server"
                inputMode="url"
                spellCheck={false}
              />
            </label>
            <label>
              Access key
              <input
                value={accessKey}
                onChange={(e) => setAccessKey(e.target.value)}
                placeholder="Only if your server has ACCESS_KEY set"
                type="password"
              />
            </label>
          </>
        )}
        {desktop && <p className="hint">The desktop app runs its own downloader on this computer. No server needed.</p>}
        {status && <p className="hint">{status}</p>}
        <div className="row wrap">
          <button className="secondary" onClick={test} disabled={working}>
            Test connection
          </button>
          <button className="secondary" onClick={updateEngine} disabled={working}>
            Update yt-dlp
          </button>
        </div>
        <p className="hint">If downloads from a site suddenly stop working, tap "Update yt-dlp".</p>
        <div className="row end">
          <button className="ghost" onClick={props.onClose}>
            Cancel
          </button>
          {!desktop && (
            <button className="primary" onClick={() => props.onSave({ baseUrl: baseUrl.trim(), accessKey: accessKey.trim() })}>
              Save
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
