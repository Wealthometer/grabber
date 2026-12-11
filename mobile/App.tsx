import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import * as Clipboard from "expo-clipboard";
import { useShareIntent } from "expo-share-intent";
import {
  Api,
  ApiError,
  DEFAULT_SETTINGS,
  loadSettings,
  normalizeBaseUrl,
  saveSettings,
  type Job,
  type MediaInfo,
  type Settings,
} from "./src/api";
import { downloadAndSave } from "./src/save";
import {
  PLATFORMS,
  QUALITY_LABELS,
  detectPlatform,
  extractUrl,
  formatBytes,
  formatDuration,
  qualityOptions,
  type Quality,
} from "./src/sites";

const C = {
  bg: "#0f1115",
  panel: "#171a21",
  panel2: "#1e222b",
  line: "#2a2f3a",
  text: "#eef0f4",
  muted: "#9aa3b2",
  accent: "#ff4d6d",
  ok: "#3ddc97",
  bad: "#ff6b6b",
};

export default function Root() {
  return (
    <SafeAreaProvider>
      <App />
    </SafeAreaProvider>
  );
}

function App() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const api = useMemo(() => new Api(settings ?? DEFAULT_SETTINGS), [settings]);

  const [link, setLink] = useState("");
  const [info, setInfo] = useState<MediaInfo | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [saving, setSaving] = useState<{ index: number; total: number; fraction: number } | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  /** Which carousel items (1-based) are ticked for download. */
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const savedJob = useRef<string | null>(null);
  const pendingShare = useRef<string | null>(null);

  const { hasShareIntent, shareIntent, resetShareIntent } = useShareIntent({ resetOnBackground: true });

  // Load settings once.
  useEffect(() => {
    loadSettings().then((s) => {
      setSettings(s);
      if (!s.baseUrl) setShowSettings(true);
    });
  }, []);

  const platform = useMemo(() => {
    const u = extractUrl(link);
    return u ? detectPlatform(u) : null;
  }, [link]);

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
  /** Ticked items, or undefined when everything is ticked (= download all). */
  const pickedItems = () => (selected.size && selected.size < items.length ? [...selected] : undefined);

  const showError = useCallback((e: unknown) => {
    if (e instanceof ApiError && e.status === 401) {
      setError("This server needs an access key. Add it in Settings.");
      setShowSettings(true);
    } else setError(e instanceof Error ? e.message : String(e));
  }, []);

  const resetResult = () => {
    setInfo(null);
    setJob(null);
    setError(null);
    setSavedMsg(null);
    setSaving(null);
  };

  const fetchInfo = useCallback(
    async (url: string) => {
      setLoadingInfo(true);
      try {
        setInfo(await api.info(url));
      } catch (e) {
        showError(e);
      } finally {
        setLoadingInfo(false);
      }
    },
    [api, showError],
  );

  const startDownload = useCallback(
    async (url: string, quality: Quality, title?: string, picked?: number[]) => {
      setError(null);
      setSavedMsg(null);
      try {
        setJob(await api.createJob(url, quality, title, picked));
      } catch (e) {
        showError(e);
      }
    },
    [api, showError],
  );

  const handleLink = useCallback(
    (raw: string, fromShare = false) => {
      const url = extractUrl(raw);
      resetResult();
      if (!url) {
        setError("Paste a link from TikTok, Instagram, YouTube, X, Facebook…");
        return;
      }
      setLink(url);
      if (!api.configured) {
        setError("Set your server address in Settings first.");
        setShowSettings(true);
        return;
      }
      fetchInfo(url);
      if (fromShare && settings?.autoDownload) startDownload(url, "best");
    },
    [api, fetchInfo, settings?.autoDownload, startDownload],
  );

  // Link shared from another app's Share menu.
  useEffect(() => {
    if (!hasShareIntent) return;
    const shared = extractUrl([shareIntent.webUrl, shareIntent.text].filter(Boolean).join(" "));
    resetShareIntent();
    if (shared) pendingShare.current = shared;
    else setError("That share didn't include a link.");
  }, [hasShareIntent, shareIntent, resetShareIntent]);

  // Handle it once settings are loaded.
  useEffect(() => {
    if (settings && pendingShare.current) {
      const url = pendingShare.current;
      pendingShare.current = null;
      handleLink(url, true);
    }
  });

  // Poll the job until it finishes.
  useEffect(() => {
    if (!job || ["ready", "error", "cancelled"].includes(job.status)) return;
    let stop = false;
    const t = setInterval(async () => {
      try {
        const j = await api.job(job.id);
        if (!stop) setJob(j);
      } catch (e) {
        if (!stop) {
          showError(e);
          setJob(null);
        }
      }
    }, 1000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [job?.id, job?.status, api, showError]);

  // When ready, bring the file(s) to the phone.
  useEffect(() => {
    if (!job || job.status !== "ready" || savedJob.current === job.id) return;
    savedJob.current = job.id;
    (async () => {
      let toGallery = 0;
      try {
        for (let i = 0; i < job.files.length; i++) {
          const f = job.files[i];
          setSaving({ index: i, total: job.files.length, fraction: 0 });
          const r = await downloadAndSave(api.fileUrl(job.id, f.index), f.name, api.headers(), (fraction) =>
            setSaving({ index: i, total: job.files.length, fraction }),
          );
          if (r.savedToGallery) toGallery++;
        }
        setSavedMsg(
          toGallery === job.files.length
            ? `${job.files.length > 1 ? `All ${job.files.length} files` : "Saved"} to your gallery ✓ (album "Grabber")`
            : toGallery > 0
              ? `${toGallery} of ${job.files.length} saved to gallery, the rest were shared.`
              : "Done ✓",
        );
      } catch (e) {
        setError(`Saving failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setSaving(null);
      }
    })();
  }, [job, api]);

  async function paste() {
    const text = await Clipboard.getStringAsync();
    if (extractUrl(text)) handleLink(text);
    else setError("No link found on your clipboard.");
  }

  const busy = !!job && ["queued", "downloading", "processing"].includes(job.status);

  if (!settings) {
    return (
      <View style={[s.fill, s.center]}>
        <ActivityIndicator color={C.accent} />
      </View>
    );
  }

  return (
    <SafeAreaView style={s.fill} edges={["top", "left", "right"]}>
      <StatusBar style="light" />
      <KeyboardAvoidingView style={s.fill} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView contentContainerStyle={s.scroll} keyboardShouldPersistTaps="handled">
          <View style={s.top}>
            <Text style={s.brand}>⬇ Grabber</Text>
            <Pressable onPress={() => setShowSettings(true)} hitSlop={10}>
              <Text style={s.muted}>⚙ Settings</Text>
            </Pressable>
          </View>

          <Text style={s.h1}>Download anything.</Text>
          <Text style={[s.muted, { marginBottom: 18 }]}>
            Tip: in TikTok, Instagram, YouTube or X, tap Share → Grabber.
          </Text>

          <View style={s.inputWrap}>
            {platform && (
              <Text style={[s.chip, { borderColor: platform.color, color: platform.color }]}>{platform.name}</Text>
            )}
            <TextInput
              style={s.input}
              value={link}
              onChangeText={setLink}
              placeholder="Paste a link to a video or post"
              placeholderTextColor={C.muted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="go"
              onSubmitEditing={() => handleLink(link)}
            />
            {!!link && (
              <Pressable onPress={() => (setLink(""), resetResult())} hitSlop={10}>
                <Text style={[s.muted, { fontSize: 20, paddingHorizontal: 6 }]}>×</Text>
              </Pressable>
            )}
          </View>

          <View style={s.row}>
            <Btn title="Paste" kind="secondary" onPress={paste} style={{ flex: 1 }} />
            <Btn
              title={loadingInfo ? "Looking…" : "Get it"}
              onPress={() => handleLink(link)}
              disabled={loadingInfo || !link.trim()}
              style={{ flex: 2 }}
            />
          </View>

          {platform?.note && !info && <Text style={s.hint}>{platform.name}: {platform.note}</Text>}

          {error && (
            <View style={s.error}>
              <Text style={s.errorText}>{error}</Text>
              {!info && !busy && extractUrl(link) && !loadingInfo && api.configured && (
                <Pressable onPress={() => startDownload(extractUrl(link)!, "best")}>
                  <Text style={s.linkBtn}>Try downloading anyway</Text>
                </Pressable>
              )}
            </View>
          )}

          {loadingInfo && !info && (
            <View style={[s.card, s.center, { minHeight: 90 }]}>
              <ActivityIndicator color={C.accent} />
            </View>
          )}

          {info && (
            <View style={s.card}>
              <View style={s.media}>
                {info.thumbnail ? (
                  <Image source={{ uri: info.thumbnail }} style={s.thumb} />
                ) : (
                  <View style={[s.thumb, s.center]}>
                    <Text style={s.muted}>▶</Text>
                  </View>
                )}
                <View style={{ flex: 1 }}>
                  <Text style={s.title} numberOfLines={3}>
                    {info.title}
                  </Text>
                  <Text style={s.small}>{describe(info)}</Text>
                </View>
              </View>
              {canPick && (
                <>
                  <View style={s.pickHead}>
                    <Text style={s.small}>
                      {selected.size} of {items.length} selected · tap to choose
                    </Text>
                    <Pressable
                      hitSlop={8}
                      onPress={() =>
                        setSelected(selected.size === items.length ? new Set() : new Set(items.map((i) => i.index)))
                      }
                    >
                      <Text style={[s.linkBtn, { marginTop: 0 }]}>
                        {selected.size === items.length ? "Select none" : "Select all"}
                      </Text>
                    </Pressable>
                  </View>
                  <View style={s.previews}>
                    {items.map((it) => {
                      const on = selected.has(it.index);
                      return (
                        <Pressable
                          key={it.index}
                          onPress={() => toggleItem(it.index)}
                          style={[s.tile, on && s.tileOn]}
                          accessibilityRole="checkbox"
                          accessibilityState={{ checked: on }}
                          accessibilityLabel={`${it.type === "video" ? "Video" : "Photo"} ${it.index}`}
                        >
                          {it.thumb ? (
                            <Image source={{ uri: it.thumb }} style={s.tileImg} />
                          ) : (
                            <View style={[s.tileImg, s.center]}>
                              <Text style={s.muted}>{it.type === "video" ? "▶" : "🖼"}</Text>
                            </View>
                          )}
                          <Text style={[s.tileTag, { left: 4, bottom: 4 }]}>
                            {it.type === "video" && it.thumb ? `▶ ${it.index}` : it.index}
                          </Text>
                          <View style={[s.tileCheck, on && s.tileCheckOn]}>
                            {on && <Text style={s.tileCheckMark}>✓</Text>}
                          </View>
                        </Pressable>
                      );
                    })}
                  </View>
                </>
              )}
              {!canPick && info.previews.length > 1 && (
                <View style={s.previews}>
                  {info.previews.map((src, i) => (
                    <Image key={src + i} source={{ uri: src }} style={s.preview} />
                  ))}
                </View>
              )}
              <View style={s.qualities}>
                {info.kind === "gallery" ? (
                  <>
                    <Btn
                      title={
                        canPick && selected.size === 0
                          ? "Pick at least one"
                          : canPick && selected.size < items.length
                            ? `Download ${selected.size} selected`
                            : info.count > 1
                              ? `Download all ${info.count}`
                              : "Download"
                      }
                      disabled={busy || !!saving || (canPick && selected.size === 0)}
                      onPress={() => startDownload(extractUrl(link)!, "gallery", info.title, pickedItems())}
                      style={{ flexGrow: 1 }}
                    />
                    {canPick && selected.size < items.length && (
                      <Btn
                        title={`All ${items.length}`}
                        kind="secondary"
                        disabled={busy || !!saving}
                        onPress={() => startDownload(extractUrl(link)!, "gallery", info.title)}
                      />
                    )}
                  </>
                ) : (
                  <>
                    {qualityOptions(info.heights).map((q) => (
                      <Btn
                        key={q}
                        title={QUALITY_LABELS[q]}
                        kind={q === "best" ? "primary" : "secondary"}
                        disabled={busy || !!saving}
                        onPress={() => startDownload(extractUrl(link)!, q, info.title)}
                        style={{ flexGrow: 1, minWidth: 80 }}
                      />
                    ))}
                    {info.galleryCount != null && (
                      <Btn
                        title={`All photos & videos (${info.galleryCount})`}
                        kind="secondary"
                        disabled={busy || !!saving}
                        onPress={() => startDownload(extractUrl(link)!, "gallery", info.title)}
                        style={{ flexBasis: "100%" }}
                      />
                    )}
                    {canPick && selected.size > 0 && selected.size < items.length && (
                      <Btn
                        title={`Download ${selected.size} selected`}
                        disabled={busy || !!saving}
                        onPress={() => startDownload(extractUrl(link)!, "gallery", info.title, pickedItems())}
                        style={{ flexBasis: "100%" }}
                      />
                    )}
                  </>
                )}
              </View>
            </View>
          )}

          {job && (
            <View style={s.card}>
              <View style={s.jobHead}>
                <Text style={[s.title, { flex: 1 }]} numberOfLines={1}>
                  {job.title ?? info?.title ?? "Download"}
                </Text>
                <Text
                  style={[
                    s.small,
                    job.status === "ready" && { color: C.ok },
                    job.status === "error" && { color: C.bad },
                  ]}
                >
                  {saving ? "Saving to phone" : job.status === "error" ? "Failed" : job.stage}
                </Text>
              </View>

              {(busy || saving) && (
                <View style={s.bar}>
                  {busy && job.progress == null ? (
                    <ActivityIndicator color={C.accent} size="small" style={{ alignSelf: "flex-start" }} />
                  ) : (
                    <View
                      style={[
                        s.barFill,
                        { width: `${Math.round(saving ? saving.fraction * 100 : (job.progress ?? 0))}%` },
                      ]}
                    />
                  )}
                </View>
              )}
              {saving && saving.total > 1 && (
                <Text style={s.small}>
                  File {saving.index + 1} of {saving.total}
                </Text>
              )}
              {busy && (
                <Pressable onPress={() => (api.cancel(job.id).catch(() => {}), setJob(null))}>
                  <Text style={s.linkBtn}>Cancel</Text>
                </Pressable>
              )}
              {job.status === "error" && <Text style={s.errorText}>{job.error}</Text>}
              {job.status === "ready" &&
                job.files.map((f) => (
                  <Text key={f.index} style={s.small} numberOfLines={1}>
                    {f.name} · {formatBytes(f.size)}
                  </Text>
                ))}
              {savedMsg && <Text style={[s.hint, { color: C.ok }]}>{savedMsg}</Text>}
            </View>
          )}

          <Text style={s.section}>WORKS WITH</Text>
          <View style={s.chips}>
            {PLATFORMS.filter((p) => !p.unsupported).map((p) => (
              <View key={p.name} style={[s.chipBox, { borderColor: p.color + "66" }]}>
                <View style={[s.dot, { backgroundColor: p.color }]} />
                <Text style={s.chipText}>{p.name}</Text>
              </View>
            ))}
            <View style={s.chipBox}>
              <Text style={[s.chipText, { color: C.muted }]}>+ 1,600 more</Text>
            </View>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>

      <SettingsModal
        visible={showSettings}
        settings={settings}
        onClose={() => setShowSettings(false)}
        onSave={async (next) => {
          await saveSettings(next);
          setSettings(next);
          setShowSettings(false);
          setError(null);
        }}
      />
    </SafeAreaView>
  );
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

function SettingsModal(props: {
  visible: boolean;
  settings: Settings;
  onClose(): void;
  onSave(s: Settings): void;
}) {
  const [baseUrl, setBaseUrl] = useState(props.settings.baseUrl);
  const [accessKey, setAccessKey] = useState(props.settings.accessKey);
  const [autoDownload, setAutoDownload] = useState(props.settings.autoDownload);
  const [status, setStatus] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  useEffect(() => {
    if (props.visible) {
      setBaseUrl(props.settings.baseUrl);
      setAccessKey(props.settings.accessKey);
      setAutoDownload(props.settings.autoDownload);
      setStatus(null);
    }
  }, [props.visible, props.settings]);

  const draft = () => new Api({ baseUrl: normalizeBaseUrl(baseUrl), accessKey: accessKey.trim() });

  async function run(label: string, fn: () => Promise<string>) {
    setWorking(true);
    setStatus(label);
    try {
      setStatus(await fn());
    } catch (e) {
      setStatus(e instanceof Error ? e.message : String(e));
    } finally {
      setWorking(false);
    }
  }

  return (
    <Modal visible={props.visible} animationType="slide" transparent onRequestClose={props.onClose}>
      <View style={s.backdrop}>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined}>
          <View style={s.sheet}>
            <Text style={s.h2}>Settings</Text>

            <Text style={s.label}>Server address</Text>
            <TextInput
              style={s.field}
              value={baseUrl}
              onChangeText={setBaseUrl}
              placeholder="e.g. 192.168.1.5:3000 or https://grabber.onrender.com"
              placeholderTextColor={C.muted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
            />

            <Text style={s.label}>Access key (if your server has one)</Text>
            <TextInput
              style={s.field}
              value={accessKey}
              onChangeText={setAccessKey}
              placeholder="ACCESS_KEY"
              placeholderTextColor={C.muted}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
            />

            <View style={[s.rowBetween, { marginTop: 6 }]}>
              <Text style={[s.label, { flex: 1 }]}>Start downloading right away when I share a link</Text>
              <Switch value={autoDownload} onValueChange={setAutoDownload} trackColor={{ true: C.accent }} />
            </View>

            {status && <Text style={s.hint}>{status}</Text>}

            <View style={s.row}>
              <Btn
                title="Test connection"
                kind="secondary"
                disabled={working || !baseUrl.trim()}
                style={{ flex: 1 }}
                onPress={() =>
                  run("Testing… (a sleeping Render server can take a minute)", async () => {
                    const h = await draft().health();
                    return `Connected ✓ yt-dlp ${h.ytdlp} · gallery-dl ${h.galleryDl ?? "missing"}${h.needsKey ? " · key required" : ""}`;
                  })
                }
              />
              <Btn
                title="Update yt-dlp"
                kind="secondary"
                disabled={working || !baseUrl.trim()}
                style={{ flex: 1 }}
                onPress={() =>
                  run("Updating yt-dlp…", async () => {
                    const r = await draft().update();
                    return `${r.message} (now ${r.version})`;
                  })
                }
              />
            </View>

            <View style={[s.row, { justifyContent: "flex-end" }]}>
              <Btn title="Cancel" kind="ghost" onPress={props.onClose} />
              <Btn
                title="Save"
                onPress={() =>
                  props.onSave({ baseUrl: normalizeBaseUrl(baseUrl), accessKey: accessKey.trim(), autoDownload })
                }
              />
            </View>
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

function Btn(props: {
  title: string;
  onPress(): void;
  kind?: "primary" | "secondary" | "ghost";
  disabled?: boolean;
  style?: object;
}) {
  const kind = props.kind ?? "primary";
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      style={({ pressed }) => [
        s.btn,
        kind === "primary" && { backgroundColor: C.accent },
        kind === "secondary" && { backgroundColor: C.panel2, borderWidth: 1, borderColor: C.line },
        kind === "ghost" && { backgroundColor: "transparent" },
        (pressed || props.disabled) && { opacity: props.disabled ? 0.45 : 0.8 },
        props.style,
      ]}
    >
      <Text style={[s.btnText, kind === "ghost" && { color: C.muted }]}>{props.title}</Text>
    </Pressable>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1, backgroundColor: C.bg },
  center: { alignItems: "center", justifyContent: "center" },
  scroll: { padding: 18, paddingBottom: 48 },
  top: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 14 },
  brand: { color: C.text, fontSize: 19, fontWeight: "700" },
  h1: { color: C.text, fontSize: 30, fontWeight: "800", marginTop: 10, marginBottom: 6 },
  h2: { color: C.text, fontSize: 22, fontWeight: "700", marginBottom: 6 },
  muted: { color: C.muted },
  small: { color: C.muted, fontSize: 13, marginTop: 4 },
  hint: { color: C.muted, fontSize: 13, marginTop: 10 },
  title: { color: C.text, fontSize: 15, fontWeight: "600" },
  inputWrap: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: C.panel,
    borderColor: C.line,
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 10,
  },
  input: { flex: 1, color: C.text, fontSize: 16, paddingVertical: 14, paddingHorizontal: 6 },
  chip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
    fontSize: 12,
    fontWeight: "700",
    overflow: "hidden",
  },
  row: { flexDirection: "row", gap: 10, marginTop: 10 },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  btn: { borderRadius: 11, paddingVertical: 13, paddingHorizontal: 16, alignItems: "center", justifyContent: "center" },
  btnText: { color: C.text, fontWeight: "700", fontSize: 15 },
  linkBtn: { color: "#ff7a8f", fontWeight: "700", marginTop: 8 },
  error: {
    marginTop: 14,
    backgroundColor: "#ff6b6b14",
    borderColor: "#ff6b6b44",
    borderWidth: 1,
    borderRadius: 14,
    padding: 12,
  },
  errorText: { color: "#ffc9c9", marginTop: 4 },
  card: { marginTop: 16, backgroundColor: C.panel, borderColor: C.line, borderWidth: 1, borderRadius: 14, padding: 14 },
  media: { flexDirection: "row", gap: 12, alignItems: "center" },
  thumb: { width: 112, height: 70, borderRadius: 10, backgroundColor: C.panel2 },
  qualities: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 14 },
  previews: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 12 },
  preview: { width: 72, height: 72, borderRadius: 8, backgroundColor: C.panel2 },
  pickHead: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginTop: 12 },
  tile: { width: 76, height: 76, borderRadius: 10, borderWidth: 2, borderColor: "transparent", overflow: "hidden", opacity: 0.45 },
  tileOn: { borderColor: C.accent, opacity: 1 },
  tileImg: { width: "100%", height: "100%", backgroundColor: C.panel2 },
  tileTag: {
    position: "absolute",
    color: "#fff",
    fontSize: 11,
    fontWeight: "700",
    backgroundColor: "#000a",
    borderRadius: 99,
    paddingHorizontal: 6,
    paddingVertical: 2,
    overflow: "hidden",
  },
  tileCheck: {
    position: "absolute",
    top: 4,
    right: 4,
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: "#fff",
    backgroundColor: "#0008",
    alignItems: "center",
    justifyContent: "center",
  },
  tileCheckOn: { backgroundColor: C.accent, borderColor: C.accent },
  tileCheckMark: { color: "#fff", fontSize: 11, fontWeight: "800" },
  jobHead: { flexDirection: "row", alignItems: "center", gap: 10 },
  bar: { marginTop: 12, height: 8, backgroundColor: C.panel2, borderRadius: 99, overflow: "hidden", justifyContent: "center" },
  barFill: { height: 8, backgroundColor: C.accent, borderRadius: 99 },
  section: { color: C.muted, fontSize: 12, letterSpacing: 1, fontWeight: "700", marginTop: 30 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 12 },
  chipBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderColor: C.line,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  chipText: { color: C.text, fontSize: 12, fontWeight: "600" },
  dot: { width: 8, height: 8, borderRadius: 4 },
  backdrop: { flex: 1, backgroundColor: "#000a", justifyContent: "flex-end" },
  sheet: {
    backgroundColor: C.panel,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    padding: 20,
    paddingBottom: 34,
    gap: 6,
  },
  label: { color: C.muted, fontSize: 13, marginTop: 8 },
  field: {
    backgroundColor: C.panel2,
    borderColor: C.line,
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    color: C.text,
    fontSize: 15,
  },
});
