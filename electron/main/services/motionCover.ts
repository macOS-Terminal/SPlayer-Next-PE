/**
 * 动态封面
 *
 * AM：iTunes Search 匹配专辑 → 公开专辑页 serialized-server-data 取 HLS 主列表
 * → 选 avc1 变体 → 下载 EXT-X-MAP 指向的单个 fMP4 到缓存目录，全程无需鉴权
 * NCM：登录后按歌曲 id 取在线 mp4，不落盘
 */

import crypto from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { ReadableStream } from "node:stream/web";
import {
  buildLyricSearchKeyword,
  normalize,
  pickBestCandidate,
  type LyricCandidate,
} from "@main/apis/common/lyric/utils";
import {
  fetchQmAlbumDynamicCover,
  fetchQmMotionCoverMp4Url,
  searchQmAlbumMidCandidates,
} from "@main/apis/qqmusic/modules/dynamic_cover";
import { callNetease, getNeteaseCookies } from "@main/apis/netease";
import { getDeveloperToken, invalidateDeveloperToken } from "./motionCoverToken";
import { buildFingerprint } from "@main/database/lyricMatchCache";
import { getMotionCoverRecord, setMotionCoverRecord } from "@main/database/motionCoverCache";
import { store } from "@main/store";
import { getMotionCoverCacheDir } from "@main/utils/config";
import { convertTexts } from "@main/services/opencc";
import {
  isRelatedAlbum,
  selectEditorialMotionCoverVideo,
  selectMotionCoverVideo,
  type EditorialVideoMap,
  type MotionCoverArtwork,
} from "./motionCoverUtils";
import { motionCoverLog } from "@main/utils/logger";
import { defaultCacheDir } from "@main/utils/paths";
import { toCacheUrl } from "@main/utils/protocol";
import type {
  MotionCoverResult,
  MotionCoverSource,
  MotionCoverVariant,
  Track,
} from "@shared/types/player";

/** 依次尝试的地区；CN 区 Search 接口不返回结果，专辑 ID 按区不同，详情页须用同一区 */
const STOREFRONTS = ["hk", "tw", "us"];
/** 变体短边下限（px） */
const TARGET_SIZE = 768;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** 方案 2 备选封面与原封面允许的最大全局 CIELAB 色差 */
export const MAX_FALLBACK_COVER_DELTA_E = 20;
/** 方案 2 备选封面 4x4 网格平均色差上限 */
export const MAX_FALLBACK_GRID_MEAN_DELTA_E = 20;
/** 方案 2 备选封面 4x4 网格 75% 分位色差上限 */
export const MAX_FALLBACK_GRID_P75_DELTA_E = 26;
/** 方案 2 备选封面 4x4 网格亮度分布皮尔逊相关系数下限（低于此值说明构图结构不同） */
export const MIN_FALLBACK_GRID_NCC = 0.72;
/** AM 动态封面缓存键版本号，逻辑严格化升级后自动隔离历史误匹配缓存 */
const AM_CACHE_VERSION = "v3|";

const toAmKey = (key: string): string => `${AM_CACHE_VERSION}${key}`;
/** 方案 2 允许的曲目时长差上限（ms） */
const MAX_FALLBACK_DURATION_DIFF_MS = 15_000;
/** 方案 2 默认排除的精选集/原声带/合辑名称特征（除非原曲所属专辑本身也包含同类关键词） */
const COMPILATION_ALBUM_RE =
  /\b(greatest\s+hits|best\s+of|essentials|anthology|soundtrack|various\s+artists|collection|complete)\b|精选|合辑|合集|群星|原声带/i;
/** iTunes Search 请求最小间隔，降低等待并兼顾限流重试 */
const ITUNES_INTERVAL_MS = 400;
/** AM 优先并发竞争上限，留足多门店检索与方案 2 主色校验耗时，超时后平滑回退到 QM / NCM */
const AM_RACE_TIMEOUT_MS = 9000;
const TIMEOUT_MS = 12_000;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";

const variantCachePart = (variant: MotionCoverVariant): string =>
  variant === "square" ? "" : `${variant}|`;

/** iTunes Search 单曲结果 */
interface ItunesSong {
  trackName?: string;
  artistName?: string;
  collectionName?: string;
  trackTimeMillis?: number;
  collectionId?: number;
  artworkUrl100?: string;
}

type FallbackCandidate = LyricCandidate<number> & { artworkUrl100?: string };

/**
 * 从 16x16 BGRA 位图提取饱和度加权主色 RGB（抑制黑白灰边框稀释封面主色调）
 * @param bgra - Electron nativeImage.toBitmap() 输出的 BGRA 像素缓冲区
 * @returns 主色 [R, G, B]（0..255），无有效不透明像素时返回 null
 */
export const extractDominantRgbFromBitmap = (bgra: Uint8Array): [number, number, number] | null => {
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let totalWeight = 0;
  for (let i = 0; i + 3 < bgra.length; i += 4) {
    const b = bgra[i]!;
    const g = bgra[i + 1]!;
    const r = bgra[i + 2]!;
    const a = bgra[i + 3]!;
    if (a < 16) continue;
    const maxCh = Math.max(r, g, b);
    const minCh = Math.min(r, g, b);
    const saturation = maxCh === 0 ? 0 : (maxCh - minCh) / maxCh;
    const weight = (1 + saturation * 2.5) * (a / 255);
    sumR += r * weight;
    sumG += g * weight;
    sumB += b * weight;
    totalWeight += weight;
  }
  if (totalWeight <= 0) return null;
  return [
    Math.round(sumR / totalWeight),
    Math.round(sumG / totalWeight),
    Math.round(sumB / totalWeight),
  ];
};

/** 4x4 网格（16 宫格）RGB 采样结果 */
export type GridRgbArray = [number, number, number][];

/**
 * 从 16x16 BGRA 位图提取 4x4 空间网格均色，用于方案 2 封面空间结构与色彩一致校验
 * @param bgra - Electron nativeImage.toBitmap() 输出的 BGRA 像素缓冲区
 * @param size - 正方形位图边长（默认 16）
 * @returns 长度 16 的按行主序 RGB 数组；任一单元格无有效像素时返回 null
 */
export const extractGridDominantRgbsFromBitmap = (
  bgra: Uint8Array,
  size = 16,
): GridRgbArray | null => {
  const grid = 4;
  if (size < grid || bgra.length < size * size * 4) return null;
  const cells = grid * grid;
  const sumR = new Array<number>(cells).fill(0);
  const sumG = new Array<number>(cells).fill(0);
  const sumB = new Array<number>(cells).fill(0);
  const weights = new Array<number>(cells).fill(0);

  for (let y = 0; y < size; y++) {
    const gy = Math.min(grid - 1, Math.floor((y * grid) / size));
    for (let x = 0; x < size; x++) {
      const gx = Math.min(grid - 1, Math.floor((x * grid) / size));
      const i = (y * size + x) * 4;
      const b = bgra[i]!;
      const g = bgra[i + 1]!;
      const r = bgra[i + 2]!;
      const a = bgra[i + 3]!;
      if (a < 16) continue;
      const cellIdx = gy * grid + gx;
      const maxCh = Math.max(r, g, b);
      const minCh = Math.min(r, g, b);
      const sat = maxCh === 0 ? 0 : (maxCh - minCh) / maxCh;
      const w = (1 + sat * 1.5) * (a / 255);
      sumR[cellIdx] += r * w;
      sumG[cellIdx] += g * w;
      sumB[cellIdx] += b * w;
      weights[cellIdx] += w;
    }
  }

  const out: GridRgbArray = [];
  for (let idx = 0; idx < cells; idx++) {
    if (weights[idx]! <= 0) return null;
    out.push([
      Math.round(sumR[idx]! / weights[idx]!),
      Math.round(sumG[idx]! / weights[idx]!),
      Math.round(sumB[idx]! / weights[idx]!),
    ]);
  }
  return out;
};

/**
 * 校验两张封面的全局主色、4x4 网格 ΔE 分布以及亮度空间相关系数是否满足方案 2 严格一致性阈值
 * @param orig - 原封面摘要（全局主色 + 4x4 网格）
 * @param cand - 候选封面摘要（全局主色 + 4x4 网格）
 * @returns 是否通过构图与色彩一致性校验
 */
export const isScheme2CoverColorMatch = (
  orig: { global: [number, number, number]; grid: GridRgbArray },
  cand: { global: [number, number, number]; grid: GridRgbArray },
): boolean => {
  if (orig.grid.length !== 16 || cand.grid.length !== 16) return false;
  if (colorDeltaE(orig.global, cand.global) > MAX_FALLBACK_COVER_DELTA_E) return false;

  const cellDeltas: number[] = [];
  const origLum: number[] = [];
  const candLum: number[] = [];
  let sumDelta = 0;

  for (let i = 0; i < 16; i++) {
    const lab1 = rgbToLab(orig.grid[i]!);
    const lab2 = rgbToLab(cand.grid[i]!);
    const delta = Math.hypot(lab1[0] - lab2[0], lab1[1] - lab2[1], lab1[2] - lab2[2]);
    cellDeltas.push(delta);
    sumDelta += delta;
    origLum.push(lab1[0]);
    candLum.push(lab2[0]);
  }

  const meanDelta = sumDelta / 16;
  if (meanDelta > MAX_FALLBACK_GRID_MEAN_DELTA_E) return false;
  cellDeltas.sort((a, b) => a - b);
  if ((cellDeltas[11] ?? 999) > MAX_FALLBACK_GRID_P75_DELTA_E) return false;

  const meanL1 = origLum.reduce((s, v) => s + v, 0) / 16;
  const meanL2 = candLum.reduce((s, v) => s + v, 0) / 16;
  let num = 0;
  let var1 = 0;
  let var2 = 0;
  for (let i = 0; i < 16; i++) {
    const d1 = origLum[i]! - meanL1;
    const d2 = candLum[i]! - meanL2;
    num += d1 * d2;
    var1 += d1 * d1;
    var2 += d2 * d2;
  }
  const std1 = Math.sqrt(var1 / 16);
  const std2 = Math.sqrt(var2 / 16);
  // 双图均近似纯色时依靠极严格网格 ΔE（<= 12）校验；若仅单侧有明显纹理构图则直接淘汰
  if (std1 < 3 && std2 < 3) return meanDelta <= 12;
  if (std1 < 2 || std2 < 2) return false;
  const ncc = num / Math.sqrt(var1 * var2);
  return ncc >= MIN_FALLBACK_GRID_NCC;
};

/**
 * 将 sRGB 颜色转换到 CIE L*a*b* 色彩空间（D65 标准光源）
 * @param rgb - RGB 颜色三元组（0..255）
 * @returns CIELAB [L, a, b]
 */
export const rgbToLab = ([r8, g8, b8]: [number, number, number]): [number, number, number] => {
  const linearize = (v: number): number => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const r = linearize(r8);
  const g = linearize(g8);
  const b = linearize(b8);
  const x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
  const y = (r * 0.2126729 + g * 0.7151522 + b * 0.072175) / 1.0;
  const z = (r * 0.0193339 + g * 0.119192 + b * 0.9503041) / 1.08883;
  const f = (t: number): number => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
};

/**
 * 计算两个 RGB 颜色的 CIE76 ΔE 感知色差
 * @param c1 - 第一组 RGB
 * @param c2 - 第二组 RGB
 * @returns CIELAB ΔE 距离
 */
export const colorDeltaE = (c1: [number, number, number], c2: [number, number, number]): number => {
  const [l1, a1, b1] = rgbToLab(c1);
  const [l2, a2, b2] = rgbToLab(c2);
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
};

interface CoverColorSignature {
  global: [number, number, number];
  grid: GridRgbArray;
}

/**
 * 判定方案 2 候选专辑名称是否属于精选/合辑/原声带等易串封面专辑
 * @param candidateAlbum - 候选专辑名
 * @param originalAlbum - 当前歌曲原始专辑名
 * @returns 是否应当因合辑特征跳过
 */
export const isCompilationAlbumName = (
  candidateAlbum: string | undefined,
  originalAlbum: string | undefined,
): boolean => {
  const cand = candidateAlbum?.trim() ?? "";
  if (!cand || !COMPILATION_ALBUM_RE.test(cand)) return false;
  const orig = originalAlbum?.trim() ?? "";
  return !COMPILATION_ALBUM_RE.test(orig);
};

/**
 * 加载封面缩略图并提取全局与 4x4 网格空间色彩签名（仅方案 2 严格校验使用）
 * @param coverUrl - 封面地址（支持 http/https/file/cover 协议）
 * @param signal - 中止信号
 * @returns 色彩签名或 null
 */
const loadCoverColorSignature = async (
  coverUrl: string | undefined,
  signal: AbortSignal,
): Promise<CoverColorSignature | null> => {
  const clean = coverUrl?.trim();
  if (!clean) return null;
  try {
    let buffer: Buffer;
    if (/^https?:\/\//i.test(clean)) {
      const res = await request(clean, signal);
      buffer = Buffer.from(await res.arrayBuffer());
    } else if (clean.startsWith("file://")) {
      buffer = await fs.readFile(new URL(clean));
    } else if (clean.startsWith("cover://")) {
      const fileName = path.basename(clean.slice("cover://".length).split("?")[0] || "");
      if (!fileName) return null;
      buffer = await fs.readFile(path.join(defaultCacheDir, "covers", fileName));
    } else {
      return null;
    }
    const { nativeImage } = await import("electron");
    const image = nativeImage.createFromBuffer(buffer);
    if (image.isEmpty()) return null;
    const resized = image.resize({ width: 16, height: 16 });
    const bitmap = resized.toBitmap();
    const global = extractDominantRgbFromBitmap(bitmap);
    const grid = extractGridDominantRgbsFromBitmap(bitmap, 16);
    if (!global || !grid) return null;
    return { global, grid };
  } catch (error) {
    if ((error as Error)?.name === "AbortError") throw error;
    return null;
  }
};

/** 专辑页数据中用到的部分 */
interface AlbumPageData {
  data?: {
    data?: {
      sections?: {
        id?: string;
        items?: { videoArtwork?: MotionCoverArtwork }[];
      }[];
    };
  }[];
}

/** 正在进行的动态封面任务池：按来源与画幅分组，仅在切换曲目时中止旧曲目任务 */
const inflightTasks = new Map<
  string,
  {
    trackFp: string;
    controller: AbortController;
    task: Promise<MotionCoverResult | null>;
  }
>();
/** 下一首后台预载任务池：独立于当前播放任务，避免预载打断当前曲目的动态封面解析 */
const preloadInflightTasks = new Map<
  string,
  {
    trackFp: string;
    controller: AbortController;
    task: Promise<MotionCoverResult | null>;
  }
>();
let itunesQueue: Promise<unknown> = Promise.resolve();
let lastSearchAt = 0;

/**
 * 判断两个异步信号任意一个触发中止并创建合并信号
 * @param parent - 外层控制信号
 * @param timeoutMs - 超时时间（ms）
 * @returns 组合信号
 */
const withTimeoutSignal = (parent: AbortSignal, timeoutMs = TIMEOUT_MS): AbortSignal =>
  AbortSignal.any([parent, AbortSignal.timeout(timeoutMs)]);

/**
 * 请求远端资源，非 2xx 抛错，避免把网络问题记成未命中
 * @param url - 地址
 * @param signal - 中止信号
 * @returns 响应
 */
const request = async (url: string, signal: AbortSignal): Promise<Response> => {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT },
    signal: withTimeoutSignal(signal),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res;
};

/**
 * 串行排队调用 iTunes Search（含 429 退避单次重试）
 * @param term - 关键词
 * @param storefront - 地区
 * @param signal - 中止信号
 * @returns 单曲结果
 */
const searchItunes = (
  term: string,
  storefront: string,
  signal: AbortSignal,
): Promise<ItunesSong[]> => {
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=10&country=${storefront}`;
  const task = itunesQueue.then(async () => {
    signal.throwIfAborted();
    await sleep(Math.max(0, lastSearchAt + ITUNES_INTERVAL_MS - Date.now()), undefined, {
      signal,
    });
    lastSearchAt = Date.now();
    try {
      const body = (await (await request(url, signal)).json()) as { results?: ItunesSong[] };
      return body.results ?? [];
    } catch (error) {
      if ((error as Error)?.message?.includes("HTTP 429")) {
        await sleep(1200, undefined, { signal });
        lastSearchAt = Date.now();
        const body = (await (await request(url, signal)).json()) as { results?: ItunesSong[] };
        return body.results ?? [];
      }
      throw error;
    }
  });
  itunesQueue = task.catch(() => {});
  return task;
};

/**
 * 通过 Apple Music Catalog `amp-api` 获取专辑动态封面（绕过网页端按 IP 重定向首页导致失败的问题）
 * @param collectionId - 专辑 ID
 * @param storefront - 地区
 * @param variant - 优先画幅
 * @param signal - 中止信号
 * @returns 主列表地址及实际画幅；无动态封面时为 null
 */
const fetchAlbumVideoFromCatalogApi = async (
  collectionId: number,
  storefront: string,
  variant: MotionCoverVariant,
  signal: AbortSignal,
  allowRetry = true,
): Promise<MotionCoverResult | null> => {
  const token = await getDeveloperToken();
  const url = `https://amp-api.music.apple.com/v1/catalog/${storefront}/albums/${collectionId}?extend=editorialVideo`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: "https://music.apple.com",
      Referer: "https://music.apple.com/",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
  });
  if (res.status === 401 && allowRetry) {
    invalidateDeveloperToken();
    return fetchAlbumVideoFromCatalogApi(collectionId, storefront, variant, signal, false);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`amp-api HTTP ${res.status} ${collectionId}`);
  const body = (await res.json()) as {
    data?: Array<{ attributes?: { editorialVideo?: EditorialVideoMap } }>;
  };
  return selectEditorialMotionCoverVideo(body.data?.[0]?.attributes?.editorialVideo, variant);
};

/**
 * 读取专辑动态封面主列表（优先 amp-api 官方目录接口，必要时回退专辑页提取）
 * @param collectionId - 专辑 ID
 * @param storefront - 地区
 * @param variant - 优先画幅
 * @param signal - 中止信号
 * @returns 主列表地址及实际画幅；无动态封面时为 null
 */
const fetchAlbumVideo = async (
  collectionId: number,
  storefront: string,
  variant: MotionCoverVariant,
  signal: AbortSignal,
): Promise<MotionCoverResult | null> => {
  try {
    return await fetchAlbumVideoFromCatalogApi(collectionId, storefront, variant, signal);
  } catch (apiError) {
    if ((apiError as Error)?.name === "AbortError") throw apiError;
    motionCoverLog.warn(
      `AM amp-api 获取失败 (${storefront}/${collectionId})，尝试网页回退`,
      apiError,
    );
  }
  const html = await (
    await request(`https://music.apple.com/${storefront}/album/x/${collectionId}`, signal)
  ).text();
  const json = html.match(/id="serialized-server-data">([\s\S]*?)<\/script>/)?.[1];
  // 页面结构变化或被跳转时抛错而不是记成未命中
  if (!json) throw new Error(`serialized-server-data missing ${collectionId}`);
  const page = JSON.parse(json) as AlbumPageData;
  const header = page.data?.[0]?.data?.sections?.find((section) =>
    section.id?.startsWith("album-detail-header"),
  );
  if (!header) throw new Error(`album-detail-header missing ${collectionId}`);
  return selectMotionCoverVideo(header.items?.[0]?.videoArtwork, variant);
};

/**
 * 匹配曲目并获取 AM 动态封面（方案 1：优先按专辑名匹配；方案 2：失败时按歌名+歌手名回退匹配）
 * @param track - 曲目
 * @param variant - 优先画幅
 * @param signal - 中止信号
 * @returns 主列表地址及实际画幅，未匹配或无动态封面时为 null
 */
export const matchVideoUrl = async (
  track: Track,
  variant: MotionCoverVariant,
  signal: AbortSignal,
): Promise<MotionCoverResult | null> => {
  const term = buildLyricSearchKeyword(track);
  // 港台区返回繁体，双方统一转简体再比对
  const [title, album, ...artistNames] = convertTexts(
    [track.title, track.album?.name ?? "", ...track.artists.map((artist) => artist.name)],
    "t2s",
  );
  const albumKey = album
    ? toAmKey(`album|${variantCachePart(variant)}${normalize(album)}|${normalize(artistNames[0])}`)
    : null;
  const albumRecord = albumKey ? getMotionCoverRecord(albumKey) : undefined;
  if (albumRecord) return albumRecord;

  const simplified: Track = {
    ...track,
    title,
    album: track.album && { ...track.album, name: album },
    artists: track.artists.map((artist, index) => ({ ...artist, name: artistNames[index] })),
  };
  const fallbackPool: Array<{ storefront: string; candidates: FallbackCandidate[] }> = [];
  const triedCollections = new Set<string>();
  let lastStorefrontError: unknown = null;
  let succeededStorefronts = 0;

  const normalizedTrackTitle = normalize(title);
  const normalizedArtist = normalize(artistNames[0]);
  const matchesArtist = (candidateArtist: string | undefined): boolean => {
    const normCand = normalize(candidateArtist ?? "");
    if (!normalizedArtist || !normCand) return true;
    return normCand.includes(normalizedArtist) || normalizedArtist.includes(normCand);
  };

  const fetchCollectionCached = async (
    storefront: string,
    collectionId: number,
  ): Promise<MotionCoverResult | null> => {
    const collectionKey = toAmKey(
      `collection|${variantCachePart(variant)}${storefront}|${collectionId}`,
    );
    triedCollections.add(collectionKey);
    let video = getMotionCoverRecord(collectionKey);
    if (video === undefined) {
      video = await fetchAlbumVideo(collectionId, storefront, variant, signal);
      setMotionCoverRecord(collectionKey, video);
    }
    return video;
  };

  // 方案 1（优先）：逐个尝试关联专辑版本（兼容 Fearless -> Fearless (Taylor's Version) 等重制版，过滤精选合辑与异名歌手）
  for (const storefront of STOREFRONTS) {
    try {
      const songs = (await searchItunes(term, storefront, signal)).filter(
        (song) => song.collectionId,
      );
      succeededStorefronts += 1;
      const texts = convertTexts(
        songs.flatMap((song) => [
          song.trackName ?? "",
          song.artistName ?? "",
          song.collectionName ?? "",
        ]),
        "t2s",
      );
      const candidates: FallbackCandidate[] = songs.map((song, index) => ({
        name: texts[index * 3],
        artist: texts[index * 3 + 1],
        album: texts[index * 3 + 2],
        duration: song.trackTimeMillis,
        extra: song.collectionId!,
        artworkUrl100: song.artworkUrl100,
      }));
      fallbackPool.push({ storefront, candidates });
      if (!normalize(album) || albumRecord === null) continue;
      const relatedCandidates = candidates.filter(
        (candidate) =>
          isRelatedAlbum(album, candidate.album ?? "") &&
          !isCompilationAlbumName(candidate.album, album) &&
          matchesArtist(candidate.artist),
      );
      const remainingRelated = [...relatedCandidates];
      while (remainingRelated.length > 0) {
        const best = pickBestCandidate(remainingRelated, simplified) as
          FallbackCandidate | undefined;
        if (!best) break;
        const idx = remainingRelated.indexOf(best);
        if (idx >= 0) remainingRelated.splice(idx, 1);
        const collectionKey = toAmKey(
          `collection|${variantCachePart(variant)}${storefront}|${best.extra}`,
        );
        if (triedCollections.has(collectionKey)) continue;
        const video = await fetchCollectionCached(storefront, best.extra);
        if (video) {
          if (albumKey && normalize(best.album) === normalize(album)) {
            setMotionCoverRecord(albumKey, video);
          }
          return video;
        }
      }
    } catch (error) {
      if ((error as Error)?.name === "AbortError") throw error;
      lastStorefrontError = error;
    }
  }

  // 方案 2（备选）：按歌名 + 歌手 + 时长 + 精选集过滤 + 严格四象限色彩签名匹配候选专辑
  const trackNoAlbum: Track = { ...simplified, album: undefined };
  let originalSigLoaded = false;
  let originalSig: CoverColorSignature | null = null;
  const ensureOriginalSig = async (): Promise<CoverColorSignature | null> => {
    if (!originalSigLoaded) {
      originalSigLoaded = true;
      originalSig = await loadCoverColorSignature(track.cover, signal);
    }
    return originalSig;
  };

  for (const { storefront, candidates } of fallbackPool) {
    const remaining = [...candidates];
    while (remaining.length > 0) {
      const bestByTrack = pickBestCandidate(remaining, trackNoAlbum) as
        FallbackCandidate | undefined;
      if (!bestByTrack) break;
      const idx = remaining.indexOf(bestByTrack);
      if (idx >= 0) remaining.splice(idx, 1);

      const collectionKey = toAmKey(
        `collection|${variantCachePart(variant)}${storefront}|${bestByTrack.extra}`,
      );
      if (triedCollections.has(collectionKey)) continue;

      if (isCompilationAlbumName(bestByTrack.album, album)) continue;
      if (normalize(bestByTrack.name) !== normalizedTrackTitle) continue;
      if (!matchesArtist(bestByTrack.artist)) {
        continue;
      }
      if (
        track.duration &&
        bestByTrack.duration &&
        Math.abs(track.duration - bestByTrack.duration) > MAX_FALLBACK_DURATION_DIFF_MS
      ) {
        continue;
      }

      // 方案 2 必须完成双封面严格校验，无法解码封面时宁可放弃，绝不误匹配无关动态封面
      const origSig = await ensureOriginalSig();
      const candSig = bestByTrack.artworkUrl100
        ? await loadCoverColorSignature(bestByTrack.artworkUrl100, signal)
        : null;
      if (!origSig || !candSig || !isScheme2CoverColorMatch(origSig, candSig)) {
        continue;
      }

      try {
        const video = await fetchCollectionCached(storefront, bestByTrack.extra);
        if (video) return video;
      } catch (error) {
        if ((error as Error)?.name === "AbortError") throw error;
        lastStorefrontError = error;
      }
    }
  }

  if (lastStorefrontError) {
    motionCoverLog.warn(`${track.title}：AM 门店查询异常`, lastStorefrontError);
    // 全部门店均因瞬态网络/超时异常失败时抛出，避免将临时故障负缓存为无动态封面
    if (succeededStorefronts === 0) throw lastStorefrontError;
  }
  motionCoverLog.info(`${track.title}：AM 未匹配`);
  return null;
};

/**
 * 选出短边不低于 TARGET_SIZE 的最小 avc1 变体，同尺寸取码率最高；都不够时取最大的
 * @param masterUrl - 主列表地址
 * @param signal - 中止信号
 * @returns 变体列表地址
 */
const pickVariant = async (masterUrl: string, signal: AbortSignal): Promise<string> => {
  const lines = (await (await request(masterUrl, signal)).text()).split(/\r?\n/);
  const variants = lines.flatMap((line, index) => {
    if (!line.startsWith("#EXT-X-STREAM-INF:") || !line.includes("avc1")) return [];
    const [width, height] = (line.match(/RESOLUTION=(\d+)x(\d+)/)?.slice(1) ?? []).map(Number);
    const uri = lines[index + 1];
    if (!width || !height || !uri || uri.startsWith("#")) return [];
    return [
      {
        size: Math.min(width, height),
        bandwidth: Number(line.match(/[,:]BANDWIDTH=(\d+)/)?.[1] ?? 0),
        url: new URL(uri, masterUrl).href,
      },
    ];
  });
  const eligible = variants.filter((variant) => variant.size >= TARGET_SIZE);
  const chosen = eligible.length
    ? eligible.sort((left, right) => left.size - right.size || right.bandwidth - left.bandwidth)[0]
    : variants.sort((left, right) => right.size - left.size || right.bandwidth - left.bandwidth)[0];
  if (!chosen) throw new Error(`no avc1 variant ${masterUrl}`);
  return chosen.url;
};

/** MP4 盒子头信息 */
interface Mp4Box {
  type: string;
  offset: number;
  headerSize: number;
  size: number;
  end: number;
}

/**
 * 枚举父盒子区间内的直接子 MP4 盒子
 * @param buf - MP4 字节缓冲
 * @param start - 起始偏移
 * @param end - 结束偏移（不含）
 * @returns 子盒子列表
 */
const scanMp4Boxes = (buf: Buffer, start: number, end: number): Mp4Box[] => {
  const boxes: Mp4Box[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      const big = buf.readBigUInt64BE(pos + 8);
      if (big > BigInt(end - pos)) break;
      size = Number(big);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    boxes.push({ type, offset: pos, headerSize, size, end: pos + size });
    pos += size;
  }
  return boxes;
};

/**
 * 规范化 Apple Music HLS 导出的分片 MP4（fMP4）：
 * 1. 将首个 moof 的非零 baseMediaDecodeTime（如 10.0s 偏移）整体归零；
 * 2. 把全部 moof/trun 的真实总时长回写到 mvhd / tkhd / mdhd 与 mvex/mehd；
 * 3. 在 moov 后补齐标准 ISO BMFF sidx（Segment Index）分片索引表，使 Chromium/Electron
 *    首包即知全部 moof+mdat 字节偏移与关键帧时长，杜绝 cache:// 多次随机 Range 探测导致播一半卡住
 * @param input - 原始 MP4 字节缓冲
 * @returns 需要修复时返回规范化后的新缓冲；非分片或已规范化时返回 null
 */
export const normalizeFragmentedMp4 = (input: Buffer): Buffer | null => {
  const topBoxes = scanMp4Boxes(input, 0, input.length);
  const moov = topBoxes.find((b) => b.type === "moov");
  const hasSidx = topBoxes.some((b) => b.type === "sidx");
  const moofs = topBoxes.filter((b) => b.type === "moof");
  if (!moov || moofs.length === 0) return null;

  const moovChildren = scanMp4Boxes(input, moov.offset + moov.headerSize, moov.end);
  const mvhd = moovChildren.find((b) => b.type === "mvhd");
  const trak = moovChildren.find((b) => b.type === "trak");
  const mvex = moovChildren.find((b) => b.type === "mvex");
  if (!mvhd || !trak || !mvex) return null;

  const mvhdVer = input[mvhd.offset + mvhd.headerSize]!;
  const mvhdTimescaleOff = mvhd.offset + mvhd.headerSize + (mvhdVer === 1 ? 20 : 12);
  const mvhdDurOff = mvhdTimescaleOff + 4;
  if (mvhdDurOff + (mvhdVer === 1 ? 8 : 4) > mvhd.end) return null;
  const mvhdTimescale = BigInt(input.readUInt32BE(mvhdTimescaleOff));
  const currentMvhdDur =
    mvhdVer === 1 ? input.readBigUInt64BE(mvhdDurOff) : BigInt(input.readUInt32BE(mvhdDurOff));

  const trakChildren = scanMp4Boxes(input, trak.offset + trak.headerSize, trak.end);
  const tkhd = trakChildren.find((b) => b.type === "tkhd");
  const mdia = trakChildren.find((b) => b.type === "mdia");
  const mdiaChildren = mdia ? scanMp4Boxes(input, mdia.offset + mdia.headerSize, mdia.end) : [];
  const mdhd = mdiaChildren.find((b) => b.type === "mdhd");
  const minf = mdiaChildren.find((b) => b.type === "minf");
  const stbl = minf
    ? scanMp4Boxes(input, minf.offset + minf.headerSize, minf.end).find((b) => b.type === "stbl")
    : undefined;
  const stco = stbl
    ? scanMp4Boxes(input, stbl.offset + stbl.headerSize, stbl.end).find((b) => b.type === "stco")
    : undefined;
  const stcoEmpty =
    !stco || (stco.offset + 16 <= stco.end && input.readUInt32BE(stco.offset + 12) === 0);

  let mdhdTimescale = mvhdTimescale;
  let mdhdVer = 0;
  let mdhdDurOff = -1;
  if (mdhd) {
    mdhdVer = input[mdhd.offset + mdhd.headerSize]!;
    const tsOff = mdhd.offset + mdhd.headerSize + (mdhdVer === 1 ? 20 : 12);
    const durOff = tsOff + 4;
    if (durOff + (mdhdVer === 1 ? 8 : 4) <= mdhd.end) {
      mdhdTimescale = BigInt(input.readUInt32BE(tsOff));
      mdhdDurOff = durOff;
    }
  }

  const mvexChildren = scanMp4Boxes(input, mvex.offset + mvex.headerSize, mvex.end);
  const trex = mvexChildren.find((b) => b.type === "trex");
  const mehd = mvexChildren.find((b) => b.type === "mehd");
  let trexDefaultDur = 0n;
  let referenceTrackId = 1;
  if (trex && trex.offset + trex.headerSize + 20 <= trex.end) {
    referenceTrackId = input.readUInt32BE(trex.offset + trex.headerSize + 4) || 1;
    trexDefaultDur = BigInt(input.readUInt32BE(trex.offset + trex.headerSize + 12));
  }

  // 遍历所有 moof，提取首个 tfdt 基准时间、每片时长及每片 moof+mdat 字节跨度
  const tfdtOffsets: Array<{ offset: number; ver: number; value: bigint }> = [];
  const sidxEntries: Array<{ byteSize: number; durationTicks: number }> = [];
  let hasBaseDataOffset = false;
  let totalMediaTicks = 0n;
  for (let mIdx = 0; mIdx < moofs.length; mIdx++) {
    const moof = moofs[mIdx]!;
    const nextMoof = moofs[mIdx + 1];
    const limitOffset = nextMoof ? nextMoof.offset : input.length;
    let fragEnd = moof.end;
    for (const box of topBoxes) {
      if (box.offset >= moof.end && box.end <= limitOffset && box.type === "mdat") {
        fragEnd = box.end;
      }
    }
    if (fragEnd <= moof.end) fragEnd = limitOffset;
    const fragBytes = Math.max(0, fragEnd - moof.offset);
    let fragTicks = 0n;
    const trafs = scanMp4Boxes(input, moof.offset + moof.headerSize, moof.end).filter(
      (b) => b.type === "traf",
    );
    for (const traf of trafs) {
      const children = scanMp4Boxes(input, traf.offset + traf.headerSize, traf.end);
      let defaultSampleDur = trexDefaultDur;
      const tfhd = children.find((b) => b.type === "tfhd");
      if (tfhd && tfhd.offset + tfhd.headerSize + 8 <= tfhd.end) {
        const flags =
          (input[tfhd.offset + tfhd.headerSize + 1]! << 16) |
          (input[tfhd.offset + tfhd.headerSize + 2]! << 8) |
          input[tfhd.offset + tfhd.headerSize + 3]!;
        let cursor = tfhd.offset + tfhd.headerSize + 8;
        if (flags & 0x000001) {
          hasBaseDataOffset = true;
          cursor += 8;
        }
        if (flags & 0x000002) cursor += 4;
        if (flags & 0x000008 && cursor + 4 <= tfhd.end) {
          defaultSampleDur = BigInt(input.readUInt32BE(cursor));
        }
      }
      const tfdt = children.find((b) => b.type === "tfdt");
      if (tfdt) {
        const ver = input[tfdt.offset + tfdt.headerSize]!;
        const valOff = tfdt.offset + tfdt.headerSize + 4;
        if (valOff + (ver === 1 ? 8 : 4) <= tfdt.end) {
          const val =
            ver === 1 ? input.readBigUInt64BE(valOff) : BigInt(input.readUInt32BE(valOff));
          tfdtOffsets.push({ offset: valOff, ver, value: val });
        }
      }
      for (const trun of children.filter((b) => b.type === "trun")) {
        if (trun.offset + trun.headerSize + 8 > trun.end) continue;
        const flags =
          (input[trun.offset + trun.headerSize + 1]! << 16) |
          (input[trun.offset + trun.headerSize + 2]! << 8) |
          input[trun.offset + trun.headerSize + 3]!;
        const sampleCount = input.readUInt32BE(trun.offset + trun.headerSize + 4);
        let cursor = trun.offset + trun.headerSize + 8;
        if (flags & 0x000001) cursor += 4;
        if (flags & 0x000004) cursor += 4;
        const hasDur = Boolean(flags & 0x000100);
        const perSampleBytes =
          (hasDur ? 4 : 0) +
          (flags & 0x000200 ? 4 : 0) +
          (flags & 0x000400 ? 4 : 0) +
          (flags & 0x000800 ? 4 : 0);
        if (hasDur) {
          for (let s = 0; s < sampleCount && cursor + 4 <= trun.end; s++) {
            const d = BigInt(input.readUInt32BE(cursor));
            fragTicks += d;
            totalMediaTicks += d;
            cursor += perSampleBytes;
          }
        } else {
          const d = defaultSampleDur * BigInt(sampleCount);
          fragTicks += d;
          totalMediaTicks += d;
        }
      }
    }
    if (fragBytes > 0 && fragBytes <= 0x7fffffff && fragTicks > 0n && fragTicks <= 0xffffffffn) {
      sidxEntries.push({ byteSize: fragBytes, durationTicks: Number(fragTicks) });
    }
  }

  const firstBaseTime = tfdtOffsets[0]?.value ?? 0n;
  const canInsertSidx =
    !hasSidx &&
    !hasBaseDataOffset &&
    stcoEmpty &&
    sidxEntries.length === moofs.length &&
    moofs[0]!.offset >= moov.end &&
    mdhdTimescale > 0n &&
    mdhdTimescale <= 0xffffffffn;
  const needsDurationFix = totalMediaTicks > 0n && (currentMvhdDur === 0n || !mehd);
  const needsTfdtRebase = firstBaseTime > 0n;
  if (!needsDurationFix && !needsTfdtRebase && !canInsertSidx) return null;

  const out = Buffer.from(input);
  if (needsTfdtRebase) {
    for (const item of tfdtOffsets) {
      const rebased = item.value >= firstBaseTime ? item.value - firstBaseTime : 0n;
      if (item.ver === 1) out.writeBigUInt64BE(rebased, item.offset);
      else out.writeUInt32BE(Number(rebased & 0xffffffffn), item.offset);
    }
  }

  const movieDur =
    totalMediaTicks > 0n && mdhdTimescale > 0n && mvhdTimescale > 0n
      ? (totalMediaTicks * mvhdTimescale) / mdhdTimescale
      : totalMediaTicks;

  let mehdBuf: Buffer | null = null;
  let mehdInsertAt = -1;
  if (movieDur > 0n) {
    if (mvhdVer === 1) out.writeBigUInt64BE(movieDur, mvhdDurOff);
    else out.writeUInt32BE(Number(movieDur > 0xffffffffn ? 0xffffffffn : movieDur), mvhdDurOff);

    if (tkhd) {
      const tkhdVer = out[tkhd.offset + tkhd.headerSize]!;
      const tkhdDurOff = tkhd.offset + tkhd.headerSize + (tkhdVer === 1 ? 28 : 20);
      if (tkhdDurOff + (tkhdVer === 1 ? 8 : 4) <= tkhd.end) {
        if (tkhdVer === 1) out.writeBigUInt64BE(movieDur, tkhdDurOff);
        else out.writeUInt32BE(Number(movieDur > 0xffffffffn ? 0xffffffffn : movieDur), tkhdDurOff);
      }
    }

    if (mdhdDurOff >= 0) {
      if (mdhdVer === 1) out.writeBigUInt64BE(totalMediaTicks, mdhdDurOff);
      else
        out.writeUInt32BE(
          Number(totalMediaTicks > 0xffffffffn ? 0xffffffffn : totalMediaTicks),
          mdhdDurOff,
        );
    }

    if (mehd) {
      const mehdVer = out[mehd.offset + mehd.headerSize]!;
      const mehdDurOff = mehd.offset + mehd.headerSize + 4;
      if (mehdDurOff + (mehdVer === 1 ? 8 : 4) <= mehd.end) {
        if (mehdVer === 1) out.writeBigUInt64BE(movieDur, mehdDurOff);
        else out.writeUInt32BE(Number(movieDur > 0xffffffffn ? 0xffffffffn : movieDur), mehdDurOff);
      }
    } else if (stcoEmpty && !hasBaseDataOffset && mvex.headerSize === 8 && moov.headerSize === 8) {
      // 插入标准 mehd（Movie Extends Header）声明总分片时长
      const useV1 = movieDur > 0xffffffffn;
      mehdBuf = Buffer.alloc(useV1 ? 20 : 16);
      mehdBuf.writeUInt32BE(mehdBuf.length, 0);
      mehdBuf.write("mehd", 4, "ascii");
      mehdBuf[8] = useV1 ? 1 : 0;
      if (useV1) mehdBuf.writeBigUInt64BE(movieDur, 12);
      else mehdBuf.writeUInt32BE(Number(movieDur), 12);

      mehdInsertAt = mvex.offset + mvex.headerSize;
      out.writeUInt32BE(mvex.size + mehdBuf.length, mvex.offset);
      out.writeUInt32BE(moov.size + mehdBuf.length, moov.offset);
    }
  }

  let sidxBuf: Buffer | null = null;
  if (canInsertSidx) {
    // 构造 ISO/IEC 14496-12 v0 sidx 索引盒，紧跟 moov 放置并精确指向全部 moof+mdat 分片
    const firstOffset = moofs[0]!.offset - moov.end;
    const sidxSize = 32 + sidxEntries.length * 12;
    sidxBuf = Buffer.alloc(sidxSize);
    sidxBuf.writeUInt32BE(sidxSize, 0);
    sidxBuf.write("sidx", 4, "ascii");
    sidxBuf.writeUInt32BE(0, 8); // version=0, flags=0
    sidxBuf.writeUInt32BE(referenceTrackId, 12);
    sidxBuf.writeUInt32BE(Number(mdhdTimescale), 16);
    sidxBuf.writeUInt32BE(0, 20); // earliest_presentation_time = 0
    sidxBuf.writeUInt32BE(firstOffset, 24); // first_offset 相对 sidx 结束位置
    sidxBuf.writeUInt16BE(0, 28); // reserved
    sidxBuf.writeUInt16BE(sidxEntries.length, 30);
    let pos = 32;
    for (const entry of sidxEntries) {
      // reference_type(1b)=0 | referenced_size(31b)
      sidxBuf.writeUInt32BE(entry.byteSize & 0x7fffffff, pos);
      sidxBuf.writeUInt32BE(entry.durationTicks >>> 0, pos + 4);
      // starts_with_SAP(1b)=1 | SAP_type(3b)=1 | SAP_delta_time(28b)=0 -> 0x90000000
      sidxBuf.writeUInt32BE(0x90000000 >>> 0, pos + 8);
      pos += 12;
    }
  }

  if (mehdBuf && sidxBuf) {
    return Buffer.concat([
      out.subarray(0, mehdInsertAt),
      mehdBuf,
      out.subarray(mehdInsertAt, moov.end),
      sidxBuf,
      out.subarray(moov.end),
    ]);
  }
  if (mehdBuf) {
    return Buffer.concat([out.subarray(0, mehdInsertAt), mehdBuf, out.subarray(mehdInsertAt)]);
  }
  if (sidxBuf) {
    return Buffer.concat([out.subarray(0, moov.end), sidxBuf, out.subarray(moov.end)]);
  }
  return out;
};

/**
 * 惰性检查并就地修复已缓存的旧版 Apple fMP4 动态封面（仅修复存在非零 tfdt 或缺少时长的文件）
 * @param file - 缓存 mp4 绝对路径
 */
const ensureNormalizedCachedMp4 = async (file: string): Promise<void> => {
  try {
    const stat = await fs.stat(file);
    if (stat.size <= 0 || stat.size > MAX_FILE_BYTES) return;
    const raw = await fs.readFile(file);
    const fixed = normalizeFragmentedMp4(raw);
    if (!fixed) return;
    const temp = `${file}.${crypto.randomUUID()}.norm`;
    try {
      await fs.writeFile(temp, fixed);
      await fs.rename(temp, file);
    } catch {
      await fs.rm(temp, { force: true }).catch(() => {});
    }
  } catch {
    // 忽略读取异常，保持原缓存文件可继续播放
  }
};

/**
 * 解析变体 m3u8 所需的下载 URL 列表：
 * 单文件字节区间模式返回单条完整 fMP4 地址；多独立分片模式按序返回初始化段 + 全部分片地址
 * @param variantUrl - 变体列表地址
 * @param signal - 中止信号
 * @returns 按序拼接或直下所需的地址列表
 */
const resolveHlsClipUrls = async (variantUrl: string, signal: AbortSignal): Promise<string[]> => {
  const text = await (await request(variantUrl, signal)).text();
  const mapUri = text.match(/#EXT-X-MAP:URI="([^"]+)"/)?.[1];
  const mapUrl = mapUri ? new URL(mapUri, variantUrl).href : null;
  const segmentUrls: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    segmentUrls.push(new URL(line, variantUrl).href);
  }
  if (!mapUrl && segmentUrls.length === 0) {
    throw new Error(`EXT-X-MAP missing ${variantUrl}`);
  }
  const uniqueSegments = [...new Set(segmentUrls)];
  if (
    mapUrl &&
    (uniqueSegments.length === 0 || (uniqueSegments.length === 1 && uniqueSegments[0] === mapUrl))
  ) {
    return [mapUrl];
  }
  return mapUrl ? [mapUrl, ...segmentUrls] : segmentUrls;
};

/**
 * 下载 HLS 单文件或多独立分片并规范化 fMP4 时间戳/总时长后原子落盘
 * @param urls - 待下载并按序拼接的 mp4/m4s 地址列表
 * @param dest - 目标路径
 * @param signal - 中止信号
 */
const downloadHlsClip = async (
  urls: string[],
  dest: string,
  signal: AbortSignal,
): Promise<void> => {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for (const url of urls) {
    const res = await request(url, signal);
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > MAX_FILE_BYTES || totalBytes + declared > MAX_FILE_BYTES) {
      throw new Error(`invalid clip ${url}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    totalBytes += buf.length;
    if (totalBytes > MAX_FILE_BYTES || buf.length === 0) {
      throw new Error(`invalid clip ${url}`);
    }
    chunks.push(buf);
  }
  const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
  const normalized = normalizeFragmentedMp4(combined) ?? combined;
  const temp = `${dest}.${crypto.randomUUID()}.part`;
  try {
    await fs.writeFile(temp, normalized);
    await fs.rename(temp, dest);
  } catch (err) {
    await fs.rm(temp, { force: true });
    throw err;
  }
};

/**
 * 下载到临时文件后改名，避免残缺文件被当作命中
 * @param url - mp4 地址
 * @param dest - 目标路径
 * @param signal - 中止信号
 */
const download = async (url: string, dest: string, signal: AbortSignal): Promise<void> => {
  const res = await request(url, signal);
  if (Number(res.headers.get("content-length") ?? 0) > MAX_FILE_BYTES || !res.body) {
    throw new Error(`invalid clip ${url}`);
  }
  // 同专辑切歌时旧下载可能尚未清理完，临时文件不能共用
  const temp = `${dest}.${crypto.randomUUID()}.part`;
  try {
    await pipeline(Readable.fromWeb(res.body as ReadableStream), createWriteStream(temp));
    await fs.rename(temp, dest);
  } catch (err) {
    await fs.rm(temp, { force: true });
    throw err;
  }
};

/**
 * 按修改时间淘汰最久未用的文件，直到总量不超过上限
 * @param dir - 缓存目录
 */
const trimCache = async (dir: string): Promise<void> => {
  // 跳过下载中的 .part
  const names = (await fs.readdir(dir)).filter((name) => name.endsWith(".mp4"));
  const files = await Promise.all(
    names.map(async (name) => {
      const full = path.join(dir, name);
      const stat = await fs.stat(full);
      return { full, size: stat.size, mtime: stat.mtimeMs };
    }),
  );
  files.sort((left, right) => right.mtime - left.mtime);
  const limit = store.get("cache.motionCoverSizeLimitMb") * 1024 * 1024;
  let total = 0;
  for (const file of files) {
    total += file.size;
    if (total > limit) await fs.rm(file.full, { force: true });
  }
};

/**
 * 动态封面在缓存目录中的路径，同专辑的曲目共用一个文件
 * @param videoUrl - 主列表地址
 * @returns 文件路径
 */
const clipPath = (videoUrl: string): string =>
  path.join(
    getMotionCoverCacheDir(),
    `${crypto.createHash("sha1").update(videoUrl).digest("hex").slice(0, 20)}.mp4`,
  );

/** 已缓存的 AM 动态封面，首次命中旧分片缓存时自动补齐 sidx 与时长并附带版本参数防 Chromium 陈旧缓存 */
const cachedAm = async (track: Track, fingerprint: string): Promise<MotionCoverResult | null> => {
  const record = getMotionCoverRecord(fingerprint);
  if (!record) return null;
  const file = clipPath(record.url);
  if (!existsSync(file)) return null;
  await ensureNormalizedCachedMp4(file);
  const now = new Date();
  await fs.utimes(file, now, now);
  const stat = await fs.stat(file).catch(() => null);
  motionCoverLog.info(`${track.title}：AM 已缓存`);
  const baseUrl = toCacheUrl(file);
  const url = baseUrl && stat ? `${baseUrl}?v=${Math.trunc(stat.size)}` : baseUrl;
  return url ? { url, variant: record.variant } : null;
};

/**
 * 解析 AM 动态封面并确保本地有缓存文件
 * @param track - 曲目
 * @param fingerprint - 含画幅变体的曲目指纹
 * @param variant - 优先画幅
 * @param signal - 中止信号
 * @returns cache:// 地址及实际画幅
 */
const resolveAmUncached = async (
  track: Track,
  fingerprint: string,
  variant: MotionCoverVariant,
  signal: AbortSignal,
): Promise<MotionCoverResult | null> => {
  const amKey = toAmKey(fingerprint);
  const cached = await cachedAm(track, amKey);
  if (cached) return cached;
  let video = getMotionCoverRecord(amKey);
  if (video === null) {
    motionCoverLog.info(`${track.title}：AM 无动态封面`);
    return null;
  }
  if (video === undefined) {
    video = await matchVideoUrl(track, variant, signal);
    setMotionCoverRecord(amKey, video);
    if (!video) return null;
    // 同专辑其他曲目可能已下载过
    const shared = await cachedAm(track, amKey);
    if (shared) return shared;
  }
  const file = clipPath(video.url);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const clipUrls = await resolveHlsClipUrls(await pickVariant(video.url, signal), signal);
  await downloadHlsClip(clipUrls, file, signal);
  motionCoverLog.info(`${track.title}：AM 已下载`);
  await trimCache(path.dirname(file));
  const stat = await fs.stat(file).catch(() => null);
  const baseUrl = toCacheUrl(file);
  const url = baseUrl && stat ? `${baseUrl}?v=${Math.trunc(stat.size)}` : baseUrl;
  return url ? { url, variant: video.variant } : null;
};

/**
 * 记录失败原因，下次重新尝试
 * @param track - 曲目
 * @returns 失败处理函数
 */
const logFailure =
  (track: Track) =>
  (err: Error & { cause?: { code?: string; message?: string } }): null => {
    if (err.name === "AbortError") return null;
    // fetch failed 的真实原因在 cause 里
    motionCoverLog.warn(
      `${track.title}：获取失败 ${err.cause?.code ?? err.cause?.message ?? err.message}`,
    );
    return null;
  };

const QM_CACHE_PREFIX = "qm:";

/** 生成带 `qm|` 命名空间隔离的匹配缓存键 */
const toQmKey = (key: string): string => `qm|${key}`;

/** 生成 QM 动态封面本地共享缓存标识符（同 vid 共用一个文件） */
const toQmClipKey = (vid: string): string => `${QM_CACHE_PREFIX}${vid}`;

/**
 * 读取本地已缓存的 QM 动态封面文件，命中时刷新访问时间以维持 LRU 顺序
 * @param track - 曲目
 * @param qmFingerprint - 含 `qm|` 前缀的曲目指纹
 * @returns cache:// 地址及实际画幅，未缓存时为 null
 */
const cachedQm = async (track: Track, qmFingerprint: string): Promise<MotionCoverResult | null> => {
  const record = getMotionCoverRecord(qmFingerprint);
  if (!record?.url.startsWith(QM_CACHE_PREFIX)) return null;
  const file = clipPath(record.url);
  if (!existsSync(file)) return null;
  const now = new Date();
  await fs.utimes(file, now, now);
  motionCoverLog.info(`${track.title}：QM 已缓存`);
  const url = toCacheUrl(file);
  return url ? { url, variant: record.variant } : null;
};

/**
 * 通过 QQ 音乐专辑或歌名+歌手回退匹配曲目动态封面 vid（方案 1 专辑名优先，方案 2 歌名+歌手备选）
 * @param track - 曲目
 * @param variant - 优先画幅
 * @param signal - 外部中止信号
 * @returns `qm:<vid>` 标识及实际画幅，无动态封面或未匹配时为 null
 */
const matchQmVideo = async (
  track: Track,
  variant: MotionCoverVariant,
  signal: AbortSignal,
): Promise<MotionCoverResult | null> => {
  // 方案 1（直查专辑 MID）：命中即返回；无动态封面时继续走歌名+歌手备选检索
  const directAlbumMid =
    track.source === "qqmusic" && track.album?.id && !/^\d+$/.test(track.album.id)
      ? track.album.id
      : "";
  if (directAlbumMid) {
    const midKey = toQmKey(`albumMid|${variantCachePart(variant)}${directAlbumMid}`);
    let record = getMotionCoverRecord(midKey);
    if (record === undefined) {
      const matched = await fetchQmAlbumDynamicCover(directAlbumMid, variant, signal);
      record = matched ? { url: toQmClipKey(matched.vid), variant: matched.variant } : null;
      setMotionCoverRecord(midKey, record);
    }
    if (record) return record;
  }

  const term = buildLyricSearchKeyword(track);
  const [title, album, ...artistNames] = convertTexts(
    [track.title, track.album?.name ?? "", ...track.artists.map((artist) => artist.name)],
    "t2s",
  );
  const albumKey = album
    ? toQmKey(`album|${variantCachePart(variant)}${normalize(album)}|${normalize(artistNames[0])}`)
    : null;
  const albumRecord = albumKey ? getMotionCoverRecord(albumKey) : undefined;
  if (albumRecord) return albumRecord;

  const simplified: Track = {
    ...track,
    title,
    album: track.album && { ...track.album, name: album },
    artists: track.artists.map((artist, index) => ({ ...artist, name: artistNames[index] })),
  };
  const songs = await searchQmAlbumMidCandidates(term, signal);
  const texts = convertTexts(
    songs.flatMap((song) => [song.name, song.artist, song.album]),
    "t2s",
  );
  const candidates: LyricCandidate<string>[] = songs.map((song, index) => ({
    name: texts[index * 3],
    artist: texts[index * 3 + 1],
    album: texts[index * 3 + 2],
    duration: song.duration,
    extra: song.albumMid,
  }));

  const fetchMidCached = async (albumMid: string): Promise<MotionCoverResult | null> => {
    const midKey = toQmKey(`albumMid|${variantCachePart(variant)}${albumMid}`);
    let record = getMotionCoverRecord(midKey);
    if (record === undefined) {
      const matched = await fetchQmAlbumDynamicCover(albumMid, variant, signal);
      record = matched ? { url: toQmClipKey(matched.vid), variant: matched.variant } : null;
      setMotionCoverRecord(midKey, record);
    }
    return record;
  };

  let triedAlbumMid = directAlbumMid;
  if (normalize(album) && albumRecord !== null) {
    const relatedCandidates = candidates.filter((candidate) =>
      isRelatedAlbum(album, candidate.album ?? ""),
    );
    const best = pickBestCandidate(relatedCandidates, simplified);
    if (best) {
      triedAlbumMid = best.extra;
      const record = await fetchMidCached(best.extra);
      if (albumKey && normalize(best.album) === normalize(album)) {
        setMotionCoverRecord(albumKey, record);
      }
      if (record) return record;
    }
  }

  // 方案 2（备选）：按歌名 + 歌手匹配最佳候选专辑（不污染 albumKey 共享缓存）
  const trackNoAlbum: Track = { ...simplified, album: undefined };
  const bestByTrack = pickBestCandidate(candidates, trackNoAlbum);
  if (bestByTrack && bestByTrack.extra !== triedAlbumMid) {
    const fallbackRecord = await fetchMidCached(bestByTrack.extra);
    if (fallbackRecord) return fallbackRecord;
  }

  motionCoverLog.info(`${track.title}：QM 未匹配`);
  return null;
};

/**
 * 解析 QQ 音乐动态封面并缓存 mp4 至本地目录
 * @param track - 曲目
 * @param fingerprint - 含画幅变体的曲目指纹
 * @param variant - 优先画幅
 * @param signal - 外部中止信号
 * @returns cache:// 地址及实际画幅，无动态封面时为 null
 */
const resolveQmUncached = async (
  track: Track,
  fingerprint: string,
  variant: MotionCoverVariant,
  signal: AbortSignal,
): Promise<MotionCoverResult | null> => {
  const qmFingerprint = toQmKey(fingerprint);
  const cached = await cachedQm(track, qmFingerprint);
  if (cached) return cached;
  let video = getMotionCoverRecord(qmFingerprint);
  if (video === null) {
    motionCoverLog.info(`${track.title}：QM 无动态封面`);
    return null;
  }
  if (video === undefined) {
    video = await matchQmVideo(track, variant, signal);
    setMotionCoverRecord(qmFingerprint, video);
    if (!video) return null;
    // 同专辑其他曲目可能已下载共享文件
    const shared = await cachedQm(track, qmFingerprint);
    if (shared) return shared;
  }
  if (!video.url.startsWith(QM_CACHE_PREFIX)) return null;
  const vid = video.url.slice(QM_CACHE_PREFIX.length);
  const mp4Url = await fetchQmMotionCoverMp4Url(vid, MAX_FILE_BYTES, signal);
  if (!mp4Url) return null;
  const file = clipPath(video.url);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await download(mp4Url, file, signal);
  motionCoverLog.info(`${track.title}：QM 已下载`);
  await trimCache(path.dirname(file));
  const stat = await fs.stat(file).catch(() => null);
  const baseUrl = toCacheUrl(file);
  const url = baseUrl && stat ? `${baseUrl}?v=${Math.trunc(stat.size)}` : baseUrl;
  return url ? { url, variant: video.variant } : null;
};

/** 获取 NCM 动态封面，仅限已登录时的网易云曲目 */
const resolveNcm = async (track: Track): Promise<MotionCoverResult | null> => {
  if (track.source !== "netease" || !getNeteaseCookies().MUSIC_U) return null;
  const { body } = await callNetease("song_dynamic_cover", { id: track.id });
  const url = body?.data?.videoPlayUrl;
  return url ? { url, variant: "square" } : null;
};

/**
 * 按 AM > QM > NCM 优先级并发解析动态封面，兼顾本地秒开与超时平滑降级
 * @param track - 曲目
 * @param fingerprint - 含画幅变体的曲目指纹
 * @param variant - 优先画幅
 * @param signal - 外部中止信号
 * @returns 动态封面结果或 null
 */
const resolveAmFirst = async (
  track: Track,
  fingerprint: string,
  variant: MotionCoverVariant,
  signal: AbortSignal,
): Promise<MotionCoverResult | null> => {
  const cachedHitAm = await cachedAm(track, toAmKey(fingerprint)).catch(() => null);
  if (cachedHitAm || signal.aborted) return cachedHitAm;
  const cachedHitQm = await cachedQm(track, toQmKey(fingerprint)).catch(() => null);
  if (cachedHitQm || signal.aborted) return cachedHitQm;

  const amController = new AbortController();
  const qmController = new AbortController();
  const onParentAbort = () => {
    amController.abort();
    qmController.abort();
  };
  signal.addEventListener("abort", onParentAbort, { once: true });

  const amPromise = resolveAmUncached(track, fingerprint, variant, amController.signal).catch(
    logFailure(track),
  );
  const qmPromise = resolveQmUncached(track, fingerprint, variant, qmController.signal).catch(
    logFailure(track),
  );
  const ncmPromise = resolveNcm(track).catch(logFailure(track));

  try {
    const timedRace = new AbortController();
    const amTimed = await Promise.race([
      amPromise.then((res) => ({ done: true as const, res })),
      sleep(
        AM_RACE_TIMEOUT_MS,
        { done: false as const, res: null },
        { signal: timedRace.signal },
      ).catch(() => ({ done: false as const, res: null })),
    ]);
    timedRace.abort();

    if (signal.aborted) return null;
    if (amTimed.done && amTimed.res) {
      qmController.abort();
      return amTimed.res;
    }

    const qmResult = await Promise.race([qmPromise, sleep(250, undefined)]);
    if (signal.aborted) return null;
    if (qmResult) {
      amController.abort();
      return qmResult;
    }

    const [amFull, qmFull, ncmFull] = await Promise.all([amPromise, qmPromise, ncmPromise]);
    if (amFull) return amFull;
    if (qmFull) return qmFull;
    return ncmFull ?? null;
  } finally {
    signal.removeEventListener("abort", onParentAbort);
    amController.abort();
    qmController.abort();
  }
};

/** 运行任务池去重调度（同任务池按曲目指纹保留或取消旧任务） */
const runInPool = (
  pool: typeof inflightTasks,
  key: string,
  trackFp: string,
  runner: (signal: AbortSignal) => Promise<MotionCoverResult | null>,
): Promise<MotionCoverResult | null> => {
  const existing = pool.get(key);
  if (existing) return existing.task;
  const controller = new AbortController();
  const task = runner(controller.signal).finally(() => {
    const current = pool.get(key);
    if (current?.task === task) pool.delete(key);
  });
  pool.set(key, { trackFp, controller, task });
  return task;
};

const abortPoolStaleTasks = (pool: typeof inflightTasks, keepTrackFp?: string): void => {
  for (const [key, entry] of pool) {
    if (!keepTrackFp || entry.trackFp !== keepTrackFp) {
      entry.controller.abort();
      pool.delete(key);
    }
  }
};

const resolveWithPool = async (
  pool: typeof inflightTasks,
  track: Track,
  source: MotionCoverSource,
  variant: MotionCoverVariant,
): Promise<MotionCoverResult | null> => {
  if (source === "off" || !track.title || track.artists.length === 0) {
    abortPoolStaleTasks(pool);
    return null;
  }
  const trackFp = buildFingerprint(track);
  const fingerprint = `${trackFp}${variant === "square" ? "" : `|${variant}`}`;
  const taskKey = `${source}|${fingerprint}`;
  abortPoolStaleTasks(pool, trackFp);

  if (source === "ncm") return resolveNcm(track).catch(logFailure(track));
  if (source === "qm") {
    return runInPool(pool, taskKey, trackFp, (signal) =>
      resolveQmUncached(track, fingerprint, variant, signal).catch(logFailure(track)),
    );
  }
  if (source === "am") {
    return runInPool(pool, taskKey, trackFp, (signal) =>
      resolveAmUncached(track, fingerprint, variant, signal).catch(logFailure(track)),
    );
  }
  // AM 优先（AM 最优先 → QM → NCM）
  return runInPool(pool, taskKey, trackFp, (signal) =>
    resolveAmFirst(track, fingerprint, variant, signal),
  );
};

/**
 * 获取当前正在播放曲目的动态封面
 * @param track - 曲目
 * @param source - 来源模式
 * @param variant - 优先画幅
 * @returns 视频地址及实际画幅，无动态封面或失败时为 null
 */
export const resolveMotionCover = (
  track: Track,
  source: MotionCoverSource,
  variant: MotionCoverVariant = "square",
): Promise<MotionCoverResult | null> => resolveWithPool(inflightTasks, track, source, variant);

/**
 * 后台静默预加载下一首曲目的动态封面（使用独立任务池，绝不打断当前歌曲动态封面加载）
 * @param track - 下一首曲目
 * @param source - 来源模式
 * @param variant - 优先画幅
 * @returns 视频地址及实际画幅，无动态封面或失败时为 null
 */
export const preloadMotionCover = (
  track: Track,
  source: MotionCoverSource,
  variant: MotionCoverVariant = "square",
): Promise<MotionCoverResult | null> =>
  resolveWithPool(preloadInflightTasks, track, source, variant);
