import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserWindow, dialog } from "electron";
import yazl from "yazl";
import yauzl from "yauzl";
import type { Track } from "@shared/types/player";
import type {
  PlaylistDetail,
  PlaylistExportZipOptions,
  PlaylistZipActionResult,
} from "@shared/types/playlist";
import {
  addPlaylistTracks,
  createPlaylist,
  getPlaylist,
  getPlaylists,
  setPlaylistCustomCover,
} from "@main/database/playlists";
import { getAppCacheDir, getCoverCacheDir } from "@main/utils/config";
import { dataRoot } from "@main/utils/paths";
import { toCacheUrl } from "@main/utils/protocol";

const MANIFEST_NAME = "playlist.json";
const MAX_MANIFEST_BYTES = 20 * 1024 * 1024;
const LYRIC_EXTS = [".ttml", ".lrc", ".yrc", ".qrc", ".krc", ".lys", ".ass", ".srt"] as const;

interface PlaylistArchiveTrackEntry {
  track: Track;
  audioFile?: string;
  lyricFiles?: string[];
}

interface PlaylistArchiveManifest {
  version: number;
  exportedAt: number;
  title: string;
  description?: string;
  customCoverFile?: string;
  tracks: PlaylistArchiveTrackEntry[];
}

/** 清理文件名中的非法字符 */
const sanitizeFilename = (name: string): string =>
  name
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .trim() || "playlist";

/** 校验 ZIP 内相对路径，阻止路径穿越 */
const sanitizeZipEntryPath = (rawName: string): string | null => {
  const normalized = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0")) return null;
  const parts = normalized.split("/");
  if (parts.some((p) => p === "..")) return null;
  return normalized;
};

/** 将封面地址解析为本机可读磁盘路径（仅处理 cache:// / file:// / 本地路径） */
const resolveLocalCoverFile = (rawCover: string | undefined, cacheDir: string): string | null => {
  if (!rawCover) return null;
  try {
    if (rawCover.startsWith("cache://")) {
      const clean = decodeURIComponent(rawCover.split("?")[0].slice("cache://".length));
      const root = path.resolve(cacheDir);
      const resolved = path.resolve(root, clean);
      const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
      if (resolved.startsWith(rootWithSep) && fsSync.existsSync(resolved)) {
        return resolved;
      }
      return null;
    }
    if (rawCover.startsWith("file://")) {
      const diskPath = fileURLToPath(rawCover);
      return fsSync.existsSync(diskPath) ? diskPath : null;
    }
    return fsSync.existsSync(rawCover) ? rawCover : null;
  } catch {
    return null;
  }
};

export interface CloudAudioAsset {
  filePath?: string;
  buffer?: Buffer;
  ext: string;
}

export interface WriteZipOptions {
  excludeLocalAudio?: boolean;
  excludeCloudAudio?: boolean;
  cacheRootDir?: string;
  resolveTrackPath?: (track: Track) => string | null;
  resolveTrackLyricFiles?: (track: Track, audioDiskPath: string | null) => Promise<string[]>;
  resolveCloudAudio?: (track: Track) => Promise<CloudAudioAsset | null>;
}

/** 将可能是 file:// 的本地路径转为可读磁盘路径，不存在返回 null */
const normalizeDiskPath = (rawPath: string | undefined): string | null => {
  if (!rawPath) return null;
  try {
    const resolved = rawPath.startsWith("file://") ? fileURLToPath(rawPath) : rawPath;
    return fsSync.existsSync(resolved) ? resolved : null;
  } catch {
    return null;
  }
};

/** 解析曲目的本地音频磁盘路径（优先显式字段，必要时回退主库 tracks 表） */
const defaultResolveTrackPath = async (track: Track): Promise<string | null> => {
  const direct = normalizeDiskPath(track.cueAudioPath) ?? normalizeDiskPath(track.path);
  if (direct) return direct;
  if (track.source !== "local" || !track.id) return null;
  try {
    const { getTracksByIds } = await import("@main/database/queries");
    const candidates = track.id.startsWith("local:") ? [track.id, track.id.slice(6)] : [track.id];
    const found = getTracksByIds(candidates);
    for (const row of found) {
      const hit = normalizeDiskPath(row.cueAudioPath) ?? normalizeDiskPath(row.path);
      if (hit) return hit;
    }
  } catch {
    // 非数据库上下文（或单元测试精简环境）静默跳过
  }
  return null;
};

/** 收集曲目同目录旁路歌词与本地歌词库匹配到的歌词磁盘路径 */
const defaultResolveTrackLyricFiles = async (
  track: Track,
  audioDiskPath: string | null,
): Promise<string[]> => {
  const collected: string[] = [];
  const seen = new Set<string>();
  const pushIfExists = (filePath: string | null | undefined): void => {
    if (!filePath) return;
    const normalized = path.resolve(filePath);
    if (seen.has(normalized)) return;
    if (fsSync.existsSync(normalized)) {
      seen.add(normalized);
      collected.push(normalized);
    }
  };

  const scanSidecarsForBase = (targetPath: string | undefined | null): void => {
    if (!targetPath) return;
    try {
      const disk = targetPath.startsWith("file://") ? fileURLToPath(targetPath) : targetPath;
      const parsed = path.parse(disk);
      if (!parsed.dir || !parsed.name) return;
      for (const ext of LYRIC_EXTS) {
        pushIfExists(path.join(parsed.dir, `${parsed.name}${ext}`));
        pushIfExists(path.join(parsed.dir, `${parsed.name}${ext.toUpperCase()}`));
      }
    } catch {
      // 忽略无效路径
    }
  };

  scanSidecarsForBase(audioDiskPath);
  scanSidecarsForBase(track.cuePath);

  try {
    const { matchLocalLyricFile } = await import("@main/services/localLyricRepo");
    const matched = await matchLocalLyricFile(track);
    if (matched) pushIfExists(matched.filePath);
  } catch {
    // 无本地歌词库环境时忽略
  }

  return collected;
};

/** 为云盘曲目拉取可随包导出的音频数据 */
const defaultResolveCloudAudio = async (track: Track): Promise<CloudAudioAsset | null> => {
  if (track.cloud !== true) return null;
  const localCache = normalizeDiskPath(track.path);
  if (localCache) {
    return { filePath: localCache, ext: path.extname(localCache) || ".mp3" };
  }
  if (!track.id) return null;
  try {
    const [{ callNetease }, { fetchWithProxy }] = await Promise.all([
      import("@main/apis/netease"),
      import("@main/utils/proxy"),
    ]);
    const res = await callNetease("song_url_v1", { id: track.id, level: "jymaster" });
    const rows = (
      res.body as { data?: Array<{ url?: string | null; type?: string | null }> } | undefined
    )?.data;
    const item = rows?.find((entry) => Boolean(entry?.url));
    if (!item?.url) return null;
    const response = await fetchWithProxy(item.url, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return null;
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length === 0) return null;
    const rawType = item.type?.trim().toLowerCase();
    let ext = rawType ? `.${rawType.replace(/^\./, "")}` : "";
    if (!ext) {
      try {
        ext = path.extname(new URL(item.url).pathname) || ".mp3";
      } catch {
        ext = ".mp3";
      }
    }
    return { buffer: buf, ext };
  } catch {
    return null;
  }
};

/**
 * 将本地歌单完整打包写入指定 ZIP 文件路径（支持本地音频、本地/TTML 歌词与云盘歌曲）
 * @param detail - 歌单详情
 * @param zipPath - 输出 ZIP 路径
 * @param options - 导出选项与测试注入解析器
 */
export const writePlaylistZipToPath = async (
  detail: PlaylistDetail,
  zipPath: string,
  options: WriteZipOptions = {},
): Promise<void> => {
  const excludeLocal = options.excludeLocalAudio === true;
  const excludeCloud = options.excludeCloudAudio ?? excludeLocal;
  const cacheRoot = options.cacheRootDir ?? getAppCacheDir();
  const zipfile = new yazl.ZipFile();

  await fs.mkdir(path.dirname(zipPath), { recursive: true });

  let customCoverFile: string | undefined;
  const coverDiskPath = resolveLocalCoverFile(detail.customCover, cacheRoot);
  if (coverDiskPath) {
    const ext = path.extname(coverDiskPath) || ".jpg";
    customCoverFile = `cover${ext}`;
    zipfile.addFile(coverDiskPath, customCoverFile);
  }

  const manifestTracks: PlaylistArchiveTrackEntry[] = [];
  for (let idx = 0; idx < detail.tracks.length; idx++) {
    const track = detail.tracks[idx]!;
    const cloned: Track = { ...track };
    let audioFile: string | undefined;
    const seqPrefix = String(idx + 1).padStart(4, "0");

    const diskPath = options.resolveTrackPath
      ? options.resolveTrackPath(track)
      : await defaultResolveTrackPath(track);

    if (track.cloud === true) {
      if (!excludeCloud) {
        const cloudAsset = options.resolveCloudAudio
          ? await options.resolveCloudAudio(track)
          : await defaultResolveCloudAudio(track);
        if (cloudAsset) {
          const ext = cloudAsset.ext.startsWith(".") ? cloudAsset.ext : `.${cloudAsset.ext}`;
          const cloudBase = sanitizeFilename(track.title || track.id || "cloud-track");
          if (cloudAsset.filePath && fsSync.existsSync(cloudAsset.filePath)) {
            audioFile = `cloud/${seqPrefix}_${cloudBase}${ext}`;
            zipfile.addFile(cloudAsset.filePath, audioFile);
          } else if (cloudAsset.buffer && cloudAsset.buffer.length > 0) {
            audioFile = `cloud/${seqPrefix}_${cloudBase}${ext}`;
            zipfile.addBuffer(cloudAsset.buffer, audioFile);
          }
        } else if (!excludeLocal && diskPath && fsSync.existsSync(diskPath)) {
          const base = sanitizeFilename(path.basename(diskPath));
          audioFile = `audio/${seqPrefix}_${base}`;
          zipfile.addFile(diskPath, audioFile);
        }
      }
    } else if (!excludeLocal && diskPath && fsSync.existsSync(diskPath)) {
      const base = sanitizeFilename(path.basename(diskPath));
      audioFile = `audio/${seqPrefix}_${base}`;
      zipfile.addFile(diskPath, audioFile);
    }

    const lyricPaths = options.resolveTrackLyricFiles
      ? await options.resolveTrackLyricFiles(track, diskPath)
      : await defaultResolveTrackLyricFiles(track, diskPath);
    const lyricFiles: string[] = [];
    for (let lIdx = 0; lIdx < lyricPaths.length; lIdx++) {
      const lyricDiskPath = lyricPaths[lIdx]!;
      if (!fsSync.existsSync(lyricDiskPath)) continue;
      const base = sanitizeFilename(path.basename(lyricDiskPath));
      const rel = `lyrics/${seqPrefix}_${String(lIdx + 1).padStart(2, "0")}_${base}`;
      zipfile.addFile(lyricDiskPath, rel);
      lyricFiles.push(rel);
    }

    manifestTracks.push(
      lyricFiles.length > 0
        ? { track: cloned, audioFile, lyricFiles }
        : { track: cloned, audioFile },
    );
  }

  const manifest: PlaylistArchiveManifest = {
    version: 2,
    exportedAt: Date.now(),
    title: detail.title,
    description: detail.description,
    customCoverFile,
    tracks: manifestTracks,
  };

  zipfile.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2), "utf8"), MANIFEST_NAME);

  await new Promise<void>((resolve, reject) => {
    const out = fsSync.createWriteStream(zipPath);
    out.on("close", resolve);
    out.on("error", reject);
    zipfile.outputStream.on("error", reject);
    zipfile.outputStream.pipe(out);
    zipfile.end();
  });
};

export interface ImportZipOptions {
  importsRootDir?: string;
  coversDir?: string;
  resolveCoverUrl?: (destPath: string) => string | undefined;
}

/** 从 yauzl 读取条目全部文本内容（限上限） */
const readEntryBuffer = (
  zip: yauzl.ZipFile,
  entry: yauzl.Entry,
  maxBytes: number,
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    if (entry.uncompressedSize > maxBytes) {
      reject(new Error("歌单元数据过大"));
      return;
    }
    zip.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        reject(err ?? new Error("无法读取 ZIP 条目"));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      stream.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          stream.destroy(new Error("ZIP 元数据超限"));
          return;
        }
        chunks.push(chunk);
      });
      stream.on("end", () => resolve(Buffer.concat(chunks)));
      stream.on("error", reject);
    });
  });

/** 将 ZIP 条目流式写出到目标磁盘文件 */
const extractEntryToFile = (
  zip: yauzl.ZipFile,
  entry: yauzl.Entry,
  destPath: string,
): Promise<void> =>
  new Promise((resolve, reject) => {
    fs.mkdir(path.dirname(destPath), { recursive: true })
      .then(() => {
        zip.openReadStream(entry, (err, stream) => {
          if (err || !stream) {
            reject(err ?? new Error("无法读取 ZIP 条目"));
            return;
          }
          const out = fsSync.createWriteStream(destPath);
          stream.on("error", reject);
          out.on("error", reject);
          out.on("close", resolve);
          stream.pipe(out);
        });
      })
      .catch(reject);
  });

/**
 * 从指定 ZIP 文件读取并导入创建新的本地歌单（恢复顺序、自定义封面及随包本地音频）
 * @param zipPath - 输入 ZIP 路径
 * @param options - 解包目录覆盖（用于隔离存储或测试）
 * @returns 新建的歌单摘要
 */
export const readAndImportPlaylistZipFromPath = async (
  zipPath: string,
  options: ImportZipOptions = {},
): Promise<PlaylistZipActionResult> => {
  const importsRoot = options.importsRootDir ?? path.join(dataRoot, "playlists", "imports");
  const coversDir = options.coversDir ?? getCoverCacheDir();
  const resolveCover = options.resolveCoverUrl ?? ((dest: string) => toCacheUrl(dest) ?? dest);

  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: false }, (err, z) => {
      if (err || !z) reject(err ?? new Error("无法打开 ZIP 文件"));
      else resolve(z);
    });
  });

  try {
    let manifest: PlaylistArchiveManifest | null = null;
    const tempDir = path.join(importsRoot, `tmp_${crypto.randomUUID()}`);
    const extractedMap = new Map<string, string>();

    await new Promise<void>((resolve, reject) => {
      zip.readEntry();
      zip.on("entry", (entry: yauzl.Entry) => {
        if (/\/$/.test(entry.fileName)) {
          zip.readEntry();
          return;
        }
        const safeRel = sanitizeZipEntryPath(entry.fileName);
        if (!safeRel) {
          zip.readEntry();
          return;
        }
        if (safeRel === MANIFEST_NAME) {
          readEntryBuffer(zip, entry, MAX_MANIFEST_BYTES)
            .then((buf) => {
              manifest = JSON.parse(buf.toString("utf8")) as PlaylistArchiveManifest;
              zip.readEntry();
            })
            .catch(reject);
        } else {
          const tempDest = path.resolve(tempDir, safeRel);
          if (!tempDest.startsWith(path.resolve(tempDir) + path.sep)) {
            zip.readEntry();
            return;
          }
          extractEntryToFile(zip, entry, tempDest)
            .then(() => {
              extractedMap.set(safeRel, tempDest);
              zip.readEntry();
            })
            .catch(reject);
        }
      });
      zip.on("end", resolve);
      zip.on("error", reject);
    });

    if (!manifest || !Array.isArray((manifest as PlaylistArchiveManifest).tracks)) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      throw new Error("无效的本地歌单压缩包（缺少 playlist.json）");
    }
    const parsedManifest = manifest as PlaylistArchiveManifest;

    const existingTitles = new Set(getPlaylists().map((p) => p.title));
    const baseTitle = parsedManifest.title?.trim() || path.parse(zipPath).name || "导入的歌单";
    let finalTitle = baseTitle;
    let suffix = 2;
    while (existingTitles.has(finalTitle)) {
      finalTitle = `${baseTitle} (${suffix++})`;
    }

    let created = createPlaylist({
      type: "local",
      title: finalTitle,
      description: parsedManifest.description,
    });

    const playlistImportDir = path.join(importsRoot, created.id);
    if (fsSync.existsSync(tempDir)) {
      await fs.mkdir(path.dirname(playlistImportDir), { recursive: true });
      await fs.rename(tempDir, playlistImportDir);
    }

    const resolveExtracted = (relPath: string | undefined): string | null => {
      if (!relPath) return null;
      const safe = sanitizeZipEntryPath(relPath);
      if (!safe || !extractedMap.has(safe)) return null;
      return path.join(playlistImportDir, safe);
    };

    const customCoverSrc = resolveExtracted(parsedManifest.customCoverFile);
    if (customCoverSrc && fsSync.existsSync(customCoverSrc)) {
      await fs.mkdir(coversDir, { recursive: true });
      const ext = path.extname(customCoverSrc) || ".jpg";
      const coverDest = path.join(coversDir, `pl_cover_${created.id}_${Date.now()}${ext}`);
      await fs.copyFile(customCoverSrc, coverDest);
      const coverUrl = resolveCover(coverDest);
      if (coverUrl) {
        created = setPlaylistCustomCover(created.id, coverUrl) ?? created;
      }
    }

    const tracksToInsert: Track[] = [];
    for (const entry of parsedManifest.tracks) {
      const nextTrack: Track = { ...entry.track };
      const extractedAudio = resolveExtracted(entry.audioFile);
      if (extractedAudio && fsSync.existsSync(extractedAudio)) {
        if (nextTrack.cueAudioPath) {
          nextTrack.cueAudioPath = extractedAudio;
        } else {
          nextTrack.path = extractedAudio;
        }
        // 随包导出的云盘音频在导入后转为本地可直放音源，离线/跨账号亦可直接播放并挂载旁路歌词
        if (nextTrack.cloud && nextTrack.source !== "local") {
          nextTrack.source = "local";
          nextTrack.path = extractedAudio;
        }
      }

      if (entry.lyricFiles?.length) {
        const audioTarget =
          extractedAudio ??
          normalizeDiskPath(nextTrack.cueAudioPath) ??
          normalizeDiskPath(nextTrack.path);
        if (audioTarget) {
          const targetDir = path.dirname(audioTarget);
          const targetStem = path.parse(audioTarget).name;
          const usedExts = new Set<string>();
          for (const relLyric of entry.lyricFiles) {
            const extractedLyric = resolveExtracted(relLyric);
            if (!extractedLyric || !fsSync.existsSync(extractedLyric)) continue;
            const ext = (path.extname(extractedLyric) || ".lrc").toLowerCase();
            if (usedExts.has(ext)) continue;
            usedExts.add(ext);
            const sidecarDest = path.join(targetDir, `${targetStem}${ext}`);
            if (path.resolve(extractedLyric) !== path.resolve(sidecarDest)) {
              await fs.copyFile(extractedLyric, sidecarDest).catch(() => undefined);
            }
          }
        }
      }

      tracksToInsert.push(nextTrack);
    }

    if (tracksToInsert.length > 0) {
      addPlaylistTracks(created.id, tracksToInsert, { append: true });
    }

    const finalSummary = getPlaylists().find((p) => p.id === created.id) ?? created;
    return { playlist: finalSummary, filePath: zipPath };
  } finally {
    try {
      zip.close();
    } catch {
      // 忽略关闭异常
    }
  }
};

/**
 * 弹出图片文件选择框并为本地歌单设置自定义封面
 * @param id - 歌单 ID
 * @returns 更新后的歌单摘要（取消则返回 null）
 */
export const pickAndSetPlaylistCover = async (id: string) => {
  const detail = getPlaylist(id);
  if (!detail) return null;
  const win = BrowserWindow.getFocusedWindow();
  const res = win
    ? await dialog.showOpenDialog(win, {
        properties: ["openFile"],
        filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "bmp"] }],
      })
    : await dialog.showOpenDialog({
        properties: ["openFile"],
        filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "bmp"] }],
      });
  if (res.canceled || res.filePaths.length === 0) return null;

  const srcFile = res.filePaths[0];
  const coversDir = getCoverCacheDir();
  await fs.mkdir(coversDir, { recursive: true });
  const ext = path.extname(srcFile) || ".jpg";
  const destFile = path.join(coversDir, `pl_cover_${id}_${Date.now()}${ext}`);
  await fs.copyFile(srcFile, destFile);
  const url = `${toCacheUrl(destFile)}?v=${Date.now()}`;
  return setPlaylistCustomCover(id, url);
};

/**
 * 弹出保存框并将本地歌单导出为 ZIP 压缩包
 * @param id - 歌单 ID
 * @param options - ZIP 导出选项（或兼容旧布尔参数表示是否排除本地音频）
 */
export const exportPlaylistZipDialog = async (
  id: string,
  options: PlaylistExportZipOptions | boolean = false,
): Promise<PlaylistZipActionResult> => {
  const resolvedOptions: PlaylistExportZipOptions =
    typeof options === "boolean" ? { excludeLocalAudio: options } : options;
  const detail = getPlaylist(id);
  if (!detail) throw new Error("歌单不存在");
  const defaultFile = `${sanitizeFilename(detail.title)}.zip`;
  const win = BrowserWindow.getFocusedWindow();
  const res = win
    ? await dialog.showSaveDialog(win, {
        defaultPath: defaultFile,
        filters: [{ name: "Zip Archive", extensions: ["zip"] }],
      })
    : await dialog.showSaveDialog({
        defaultPath: defaultFile,
        filters: [{ name: "Zip Archive", extensions: ["zip"] }],
      });
  if (res.canceled || !res.filePath) return { canceled: true };

  await writePlaylistZipToPath(detail, res.filePath, {
    excludeLocalAudio: resolvedOptions.excludeLocalAudio === true,
    excludeCloudAudio: resolvedOptions.excludeCloudAudio === true,
  });
  return { filePath: res.filePath };
};

/** 弹出打开文件框并从 ZIP 导入为新本地歌单 */
export const importPlaylistZipDialog = async (): Promise<PlaylistZipActionResult> => {
  const win = BrowserWindow.getFocusedWindow();
  const res = win
    ? await dialog.showOpenDialog(win, {
        properties: ["openFile"],
        filters: [{ name: "Zip Archive", extensions: ["zip"] }],
      })
    : await dialog.showOpenDialog({
        properties: ["openFile"],
        filters: [{ name: "Zip Archive", extensions: ["zip"] }],
      });
  if (res.canceled || res.filePaths.length === 0) return { canceled: true };
  return readAndImportPlaylistZipFromPath(res.filePaths[0]);
};
