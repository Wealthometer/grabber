import { File, Paths } from "expo-file-system";
import { Album, Asset, requestPermissionsAsync } from "expo-media-library";
import * as Sharing from "expo-sharing";
import { Platform } from "react-native";

const ALBUM = "Grabber";

/** Keep only characters every file system accepts. */
function safeName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim();
  return (cleaned || `video-${Date.now()}.mp4`).slice(-120);
}

export interface SaveResult {
  name: string;
  savedToGallery: boolean;
}

/**
 * Downloads one finished file from the server into the phone's cache,
 * then saves it to the gallery (in a "Grabber" album).
 * If the gallery refuses it (e.g. MP3 on iPhone), opens the share sheet instead.
 */
export async function downloadAndSave(
  url: string,
  fileName: string,
  headers: Record<string, string>,
  onProgress?: (fraction: number) => void,
): Promise<SaveResult> {
  const name = safeName(fileName);
  const dest = new File(Paths.cache, name);
  const file = await File.downloadFileAsync(url, dest, {
    idempotent: true,
    headers,
    onProgress: ({ bytesWritten, totalBytes }) => {
      if (totalBytes > 0) onProgress?.(Math.min(1, bytesWritten / totalBytes));
    },
  });

  const isAudio = /\.(mp3|m4a|opus|ogg|wav|aac|flac)$/i.test(name);
  const isImage = /\.(jpe?g|png|webp|gif|heic|heif|avif|bmp)$/i.test(name);
  const perm = await requestPermissionsAsync(true, isAudio ? ["audio"] : isImage ? ["photo"] : ["video"]);

  if (perm.granted && !(isAudio && Platform.OS === "ios")) {
    try {
      const existing = await Album.get(ALBUM);
      if (existing) {
        await Asset.create(file.uri, existing);
      } else {
        const asset = await Asset.create(file.uri);
        try {
          await Album.create(ALBUM, [asset], false);
        } catch {
          /* album is a nice-to-have; the file is already in the gallery */
        }
      }
      deleteQuietly(file);
      return { name, savedToGallery: true };
    } catch {
      /* fall through to the share sheet */
    }
  }

  if (await Sharing.isAvailableAsync()) {
    await Sharing.shareAsync(file.uri, { dialogTitle: "Save or share" });
    return { name, savedToGallery: false };
  }
  throw new Error(
    perm.granted ? "Couldn't save the file to your gallery." : "Gallery permission was denied. Allow it in your phone's settings.",
  );
}

function deleteQuietly(file: File) {
  try {
    if (file.exists) file.delete();
  } catch {
    /* ignore */
  }
}
