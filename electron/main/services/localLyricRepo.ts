/**
 * 本地歌词库
 *
 * 支持多个目录与多种格式（.ttml / .lrc / .lys / .ass / .srt）：
 * - 按 Apple Music ID / 网易云 ID / QQ ID / 文件名纯数字 ID / ISRC / 多语种标题建索引
 * - 结合用户配置的 matchLevel（strict | standard | loose）与歌词格式顺序挑选最佳候选
 * - 通过 FSWatcher 监听目录增删改，目录移除或停用时主动释放监听
 */

import { watch, type FSWatcher } from "node:fs";
import { readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import type { LyricFormat } from "lyric-kit";
import {
  artistMatches,
  bothContains,
  normalize,
  normalizeTrackArtists,
} from "@main/apis/common/lyric/utils";
import { buildFingerprint, getMatchedId } from "@main/database/lyricMatchCache";
import { store } from "@main/store";
import { readFileAutoEncoding } from "@main/utils/encoding";
import { DEFAULT_LYRIC_FORMAT_ORDER } from "@shared/types/lyrics";
import type { Track } from "@shared/types/player";
import type { LocalLyricMatchLevel } from "@shared/types/settings";

const formats: Record<string, LyricFormat> = {
  ".ttml": "ttml",
  ".lrc": "lrc",
  ".lys": "lys",
  ".ass": "ass",
  ".srt": "srt",
};

interface Candidate {
  file: string;
  format: LyricFormat;
  artists: string[];
  albums: string[];
}

type RepoIndex = Map<string, Candidate[]>;
const repositories = new Map<string, { watcher: FSWatcher; index: Promise<RepoIndex> }>();

interface ExtractedMeta {
  names: string[];
  artists: string[];
  albums: string[];
  ncmIds: string[];
  qqIds: string[];
  appleMusicIds: string[];
  isrcs: string[];
}

/** XML 预定义命名实体映射 */
const XML_NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/**
 * 解码 XML 属性值中的命名实体与数字字符引用（单次扫描避免双重解码）
 * @param raw - 属性原始值
 * @returns 解码后的文本
 */
const decodeXmlEntities = (raw: string): string =>
  raw.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/gi,
    (match, dec?: string, hex?: string, named?: string) => {
      if (named) return XML_NAMED_ENTITIES[named.toLowerCase()] ?? match;
      const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex!, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    },
  );

/**
 * 从 TTML 文本头部提取 AMLL 元信息
 * @param text - TTML 文本
 * @returns 提取的歌曲名、歌手、专辑与平台 ID 集合
 */
const extractTtmlMeta = (text: string): ExtractedMeta => {
  const bodyAt = text.indexOf("<body");
  const head = bodyAt > 0 ? text.slice(0, bodyAt) : text.slice(0, 8000);
  const meta: ExtractedMeta = {
    names: [],
    artists: [],
    albums: [],
    ncmIds: [],
    qqIds: [],
    appleMusicIds: [],
    isrcs: [],
  };

  for (const tag of head.matchAll(/<amll:meta\b[^>]*>/gi)) {
    const key = tag[0].match(/\bkey=(?:"([^"]*)"|'([^']*)')/);
    const val = tag[0].match(/\bvalue=(?:"([^"]*)"|'([^']*)')/);
    const k = key?.[1] ?? key?.[2];
    const rawVal = val?.[1] ?? val?.[2];
    if (!k || !rawVal) continue;
    const value = decodeXmlEntities(rawVal).trim();
    if (!value) continue;

    if (k === "musicName" || k === "title") {
      if (!meta.names.includes(value)) meta.names.push(value);
    } else if (k === "artists" || k === "artist") {
      if (!meta.artists.includes(value)) meta.artists.push(value);
    } else if (k === "album" || k === "albumName" || k === "albumTitle") {
      if (!meta.albums.includes(value)) meta.albums.push(value);
    } else if (k === "ncmMusicId" || k === "ncmId") {
      if (!meta.ncmIds.includes(value)) meta.ncmIds.push(value);
    } else if (k === "qqMusicId" || k === "qqId") {
      if (!meta.qqIds.includes(value)) meta.qqIds.push(value);
    } else if (k === "appleMusicId" || k === "amMusicId" || k === "itunesId") {
      if (!meta.appleMusicIds.includes(value)) meta.appleMusicIds.push(value);
    } else if (k === "isrc") {
      const upper = value.toUpperCase();
      if (!meta.isrcs.includes(upper)) meta.isrcs.push(upper);
    }
  }
  return meta;
};

/**
 * 递归索引单个歌词目录
 * @param root - 歌词库根目录
 * @returns 索引映射
 */
const buildIndex = async (root: string): Promise<RepoIndex> => {
  const index: RepoIndex = new Map();
  const push = (key: string, candidate: Candidate) => {
    const list = index.get(key);
    if (list) list.push(candidate);
    else index.set(key, [candidate]);
  };

  const visit = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(file);
        continue;
      }
      const format = formats[extname(entry.name).toLowerCase()];
      if (!entry.isFile() || !format) continue;

      const keys: string[] = [];
      const names: string[] = [];
      const artists: string[] = [];
      const albums: string[] = [];
      let hasExplicitPlatformId = false;

      if (format === "ttml" || format === "lrc" || format === "lys") {
        const text = await readFileAutoEncoding(file).catch(() => "");
        if (format === "ttml") {
          const meta = extractTtmlMeta(text);
          names.push(...meta.names);
          artists.push(...meta.artists);
          albums.push(...meta.albums);
          for (const id of meta.ncmIds) {
            keys.push(`netease:${id}`);
            hasExplicitPlatformId = true;
          }
          for (const id of meta.qqIds) {
            keys.push(`qqmusic:${id}`);
            hasExplicitPlatformId = true;
          }
          for (const id of meta.appleMusicIds) {
            keys.push(`applemusic:${id}`);
            hasExplicitPlatformId = true;
          }
          for (const isrc of meta.isrcs) keys.push(`isrc:${isrc}`);
        } else {
          const tags = text.slice(0, 4096).matchAll(/^[ \t]*\[(ti|ar|al):(.+?)\][ \t]*\r?$/gim);
          for (const [, key, value] of tags) {
            const trimmed = value.trim();
            if (!trimmed) continue;
            const lower = key.toLowerCase();
            if (lower === "ti") names.push(trimmed);
            else if (lower === "ar") artists.push(trimmed);
            else albums.push(trimmed);
          }
        }
      }

      // 带平台 ID 的 TTML 只按其声明的 ID 建索引，避免不同平台的数字 ID 串歌
      const fileId = entry.name.match(/(?:^|\.)(\d+)\.[^.]+$/)?.[1];
      if (fileId && !hasExplicitPlatformId) keys.push(`file:${fileId}`);

      const seenTitle = new Set<string>();
      for (const rawName of names) {
        const titleKey = normalize(rawName);
        if (titleKey && !seenTitle.has(titleKey)) {
          seenTitle.add(titleKey);
          keys.push(`title:${titleKey}`);
        }
      }

      const candidate: Candidate = { file, format, artists, albums };
      for (const key of keys) push(key, candidate);
    }
  };

  await visit(root);
  return index;
};

/** 释放已移除或停用目录的监听器与索引 */
export const pruneLocalLyricRepos = (): void => {
  const dirs = store.get("localLyric.enableLocalLyricOverride")
    ? (store.get("localLyric.repoDirs") ?? [])
    : [];
  for (const [dir, repo] of repositories) {
    if (dirs.includes(dir)) continue;
    repo.watcher.close();
    repositories.delete(dir);
  }
};

/**
 * 复用目录索引及进行中的扫描，文件变化后交给下次匹配重建
 * @param dir - 歌词库根目录
 * @returns 目录索引
 */
const getIndex = (dir: string): Promise<RepoIndex> => {
  const cached = repositories.get(dir);
  if (cached) return cached.index;

  let watcher: FSWatcher;
  const invalidate = (): void => {
    if (repositories.get(dir)?.watcher === watcher) repositories.delete(dir);
    watcher.close();
  };
  try {
    watcher = watch(dir, { recursive: true, persistent: false }, (event, name) => {
      if (event === "rename" || !name || formats[extname(name).toLowerCase()]) invalidate();
    });
    watcher.once("error", invalidate);
  } catch {
    return buildIndex(dir);
  }
  const index = buildIndex(dir).catch((error) => {
    invalidate();
    throw error;
  });
  repositories.set(dir, { watcher, index });
  return index;
};

/**
 * 计算候选文件的歌手与专辑匹配分，null 表示在当前强度下拒绝该候选
 * @param candidate - 候选歌词条目
 * @param trackArtists - 目标歌曲归一化歌手列表
 * @param trackAlbum - 目标歌曲归一化专辑名
 * @param level - 当前匹配强度
 * @returns 匹配分或 null
 */
const scoreCandidate = (
  candidate: Candidate,
  trackArtists: readonly string[],
  trackAlbum: string,
  level: LocalLyricMatchLevel,
): number | null => {
  let matchExact = false;
  let matchContains = false;
  for (const candArtist of candidate.artists) {
    const res = artistMatches(candArtist, trackArtists);
    if (res.exact) matchExact = true;
    if (res.contains) matchContains = true;
  }

  let albumExact = false;
  let albumContains = false;
  if (trackAlbum) {
    for (const rawAlbum of candidate.albums) {
      const candAlbum = normalize(rawAlbum);
      if (!candAlbum) continue;
      if (candAlbum === trackAlbum) {
        albumExact = true;
        break;
      }
      if (bothContains(candAlbum, trackAlbum)) albumContains = true;
    }
  }

  if (level === "strict") {
    if (trackArtists.length === 0 || !trackAlbum || !matchExact || !albumExact) return null;
    return 130;
  }

  if (level === "loose") {
    let score = matchExact ? 100 : matchContains ? 50 : 0;
    if (albumExact) score += 20;
    else if (albumContains) score += 10;
    return score;
  }

  let score: number;
  if (trackArtists.length > 0) {
    if (matchExact) score = 100;
    else if (matchContains) score = 60;
    else if (candidate.artists.length === 0) score = 20;
    else return null;
  } else {
    score = 20;
  }
  if (trackAlbum && candidate.albums.length > 0) {
    score += albumExact ? 30 : albumContains ? 15 : -10;
  }
  return score;
};

interface MatchedLocalLyric {
  filePath: string;
  format: LyricFormat;
  content: string;
}

/**
 * 内部共享匹配：按平台 ID、ISRC、标题和指纹缓存顺序解析最佳本地歌词文件路径与正文
 * @param track - 当前歌曲
 * @param order - 用户设置的歌词格式顺序
 * @returns 命中的文件、格式与内容，未命中返回 null
 */
const resolveMatchedLocalLyric = async (
  track: Track,
  order: readonly LyricFormat[] = DEFAULT_LYRIC_FORMAT_ORDER,
): Promise<MatchedLocalLyric | null> => {
  const dirs = store.get("localLyric.repoDirs") ?? [];
  if (!store.get("localLyric.enableLocalLyricOverride") || dirs.length === 0) return null;
  const indexes = await Promise.all(dirs.map(getIndex));
  if (indexes.every((index) => index.size === 0)) return null;

  const matchLevel = (store.get("localLyric.matchLevel") as LocalLyricMatchLevel) || "standard";
  const ranks = order.length > 0 ? order : DEFAULT_LYRIC_FORMAT_ORDER;
  const trackArtists = normalizeTrackArtists(track);
  const trackAlbum = normalize(track.album?.name);
  const attempted = new Set<string>();

  const readMatch = async (
    keys: string[],
    verifyMetadata: boolean,
  ): Promise<MatchedLocalLyric | null> => {
    const scored: { file: string; format: LyricFormat; formatRank: number; score: number }[] = [];
    for (const index of indexes) {
      for (const key of keys) {
        const list = index.get(key);
        if (!list) continue;
        for (const candidate of list) {
          const score = verifyMetadata
            ? scoreCandidate(candidate, trackArtists, trackAlbum, matchLevel)
            : 0;
          if (score === null) continue;
          const idx = ranks.indexOf(candidate.format);
          scored.push({
            file: candidate.file,
            format: candidate.format,
            formatRank: idx < 0 ? ranks.length : idx,
            score,
          });
        }
      }
    }
    scored.sort((a, b) => b.score - a.score || a.formatRank - b.formatRank);
    for (const { file, format } of scored) {
      if (attempted.has(file)) continue;
      attempted.add(file);
      const text = await readFileAutoEncoding(file).catch(() => "");
      if (text.trim()) return { filePath: file, format, content: text };
    }
    return null;
  };

  /**
   * 在对应平台查 ID，纯数字歌曲 ID 同时兼容文件名匹配
   * @param platform - ID 所属平台
   * @param id - 歌曲主 ID
   * @param extraId - QM 的备用歌曲 ID
   * @returns 匹配到的歌词原文
   */
  const readById = (
    platform: "netease" | "qqmusic" | "applemusic",
    id: string,
    extraId?: string,
  ): Promise<MatchedLocalLyric | null> => {
    const keys = [`${platform}:${id}`];
    if (extraId) keys.push(`${platform}:${extraId}`);
    if (platform !== "applemusic") {
      const numericId = platform === "qqmusic" && extraId && /^\d+$/.test(extraId) ? extraId : id;
      if (/^\d+$/.test(numericId)) keys.push(`file:${numericId}`);
    }
    return readMatch(keys, false);
  };

  const isAppleMusic =
    (track.source as string) === "appleMusic" || (track.source as string) === "applemusic";
  if (isAppleMusic && track.id) {
    const hit = await readById("applemusic", track.id, track.extId);
    if (hit) return hit;
  }
  const amId = (track as { appleMusicId?: string }).appleMusicId;
  if (amId) {
    const hit = await readById("applemusic", amId);
    if (hit) return hit;
  }

  if (track.source === "netease" || track.source === "qqmusic") {
    const hit = await readById(
      track.source,
      track.id,
      track.source === "qqmusic" ? track.extId : undefined,
    );
    if (hit) return hit;
  }

  if (track.isrc) {
    const hit = await readMatch([`isrc:${track.isrc.trim().toUpperCase()}`], true);
    if (hit) return hit;
  }

  const titleKey = normalize(track.title);
  if (titleKey) {
    const titleHit = await readMatch([`title:${titleKey}`], true);
    if (titleHit) return titleHit;
  }

  if (matchLevel === "strict") return null;

  const fingerprint = buildFingerprint(track);
  for (const platform of ["netease", "qqmusic"] as const) {
    const match = getMatchedId(fingerprint, platform);
    if (!match) continue;
    const hit = await readById(platform, match.platformId, match.extra?.mid);
    if (hit) return hit;
  }
  return null;
};

/**
 * 按平台 ID、ISRC、标题和指纹缓存顺序在本地歌词库中查找歌词
 * @param track - 当前歌曲
 * @param order - 用户设置的歌词格式顺序
 * @returns 首份可用歌词原文，未命中返回 null
 */
export const matchLocalLyric = async (
  track: Track,
  order: readonly LyricFormat[] = DEFAULT_LYRIC_FORMAT_ORDER,
): Promise<string | null> => {
  const hit = await resolveMatchedLocalLyric(track, order);
  return hit?.content ?? null;
};

/**
 * 在本地歌词库中查找与曲目匹配的歌词文件磁盘路径（供歌单导出打包使用）
 * @param track - 目标曲目
 * @param order - 歌词格式优先级顺序
 * @returns 命中的磁盘路径与格式，未命中返回 null
 */
export const matchLocalLyricFile = async (
  track: Track,
  order: readonly LyricFormat[] = DEFAULT_LYRIC_FORMAT_ORDER,
): Promise<{ filePath: string; format: LyricFormat } | null> => {
  const hit = await resolveMatchedLocalLyric(track, order);
  return hit ? { filePath: hit.filePath, format: hit.format } : null;
};
