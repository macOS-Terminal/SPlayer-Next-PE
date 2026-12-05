/**
 * AMLL TTML DB 抓取
 *
 * 设计：
 * - 默认请求官方 API（api.amll.dev），按平台 ID 查询，返回 JSON 中的 TTML 文本
 * - 用户配置了镜像模板时改走镜像：模板含 %s（id），可选 %p（平台目录），代码替换
 *   - NCM → "ncm-lyrics"
 *   - QM  → "qq-lyrics"（mid 或数字 id 都可能命中，由调用方传入候选）
 * - 没有可用 ID 或 ID 未命中时按歌名搜索，镜像不提供搜索，始终走官方 API
 */

import { buildFingerprint } from "@main/database/lyricMatchCache";
import { appVersion } from "@main/utils/config";
import { coreLog } from "@main/utils/logger";
import { store } from "@main/store";
import {
  getCachedTTML,
  setCachedTTML,
  type Platform as TtmlPlatform,
} from "@main/database/lyricTtmlCache";
import type { Track } from "@shared/types/player";
import { getTTMLSearchText, normalize, pickBestCandidate, type LyricCandidate } from "./utils";

const TIMEOUT_MS = 12000;
/** 网络抖动时的重试次数，AMLL 官方 API 偶发 TLS 断连 */
const FETCH_RETRIES = 2;
/** 重试前的退避基数（毫秒） */
const RETRY_BACKOFF_MS = 600;

/** AMLL */
const OFFICIAL_API = "https://api.amll.dev/v1/lyrics";

const SEARCH_PAGE_SIZE = "50";

const USER_AGENT = `SPlayer-Next-PE/${appVersion} (https://github.com/macOS-Terminal/SPlayer-Next-PE)`;

/**
 * 带重试的 fetch
 *
 * api.amll.dev 在并发或跨境网络下偶发 `fetch failed` / TLS 断连，
 * 单次请求失败就放弃会让本就收录不全的曲目更难命中，这里做一次短退避重试。
 * @param url - 目标地址
 * @param init - fetch 选项
 * @returns 响应
 */
const fetchWithRetry = async (url: string, init: RequestInit): Promise<Response> => {
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= FETCH_RETRIES; attempt++) {
    try {
      return await fetch(url, init);
    } catch (err) {
      lastError = err;
      // 5xx / 429 交给调用方判状态码，这里只处理网络层失败
      if (attempt < FETCH_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_BACKOFF_MS * (attempt + 1)));
      }
    }
  }
  throw lastError;
};

/** 搜索接口单条结果中用到的部分 */
interface AmllSong {
  id: number;
  musicNames: string[];
  artistNames: string[];
  albumNames: string[];
}

const inflight = new Map<string, Promise<string | null>>();

/**
 * 拼装请求地址
 *
 * 配置了镜像时只把镜像当作首选，未命中仍要回退官方 API：
 * 社区镜像的目录覆盖率远低于官方库（实测 ncm-lyrics 里没有的条目官方常常能取到），
 * 只走镜像会让大量本可命中的曲目变成 404。
 * @param platform - 平台
 * @param id - 平台歌曲 ID
 * @returns 按优先级排列的请求地址
 */
const buildUrls = (
  platform: TtmlPlatform,
  id: string,
): Array<{ url: string; official: boolean }> => {
  const query = platform === "netease" ? "ncmMusicId" : "qqMusicId";
  const officialUrl = `${OFFICIAL_API}/get?${query}=${encodeURIComponent(id)}`;
  const mirror = store.get("lyric.amllDbServer");
  if (!mirror) return [{ url: officialUrl, official: true }];
  const path = platform === "netease" ? "ncm-lyrics" : "qq-lyrics";
  return [
    { url: mirror.replace("%p", path).replace("%s", encodeURIComponent(id)), official: false },
    { url: officialUrl, official: true },
  ];
};

/** 真正发起一次抓取，处理缓存读写、URL 拼装、错误分类 */
const doFetch = async (platform: TtmlPlatform, id: string): Promise<string | null> => {
  // 开关关闭时短路，让预热调用零成本
  if (!store.get("lyric.enableOnlineTTMLLyric")) return null;

  const cached = getCachedTTML(platform, id);
  if (cached?.fresh) return cached.content;
  const stale = cached?.content ?? null;

  for (const { url, official } of buildUrls(platform, id)) {
    try {
      const res = await fetchWithRetry(url, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 200) {
        const content = official
          ? ((await res.json()) as { data?: { lyrics?: string } }).data?.lyrics
          : await res.text();
        // 接口偶尔会返回 200 但 body 为空，换下一个来源
        if (!content?.trim()) continue;
        setCachedTTML(platform, id, content);
        return content;
      }
      if (res.status !== 404) {
        // 429 / 5xx 不写缓存，下次重试
        coreLog.warn(`[ttml] ${platform}:${id} HTTP ${res.status}`);
        return stale;
      }
      // 404：该来源没有这条，继续试下一个
    } catch (err) {
      coreLog.warn(`[ttml] ${platform}:${id} fetch failed:`, err);
    }
  }
  setCachedTTML(platform, id, null);
  return stale;
};

/** 单 id 抓取 + inflight 去重，仅内部使用 */
const fetchOne = (platform: TtmlPlatform, id: string): Promise<string | null> => {
  const key = `${platform}:${id}`;
  const existing = inflight.get(key);
  if (existing) return existing;
  const promise = doFetch(platform, id).finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
};

/**
 * 依次尝试多个候选 id，命中即停。
 * - NCM 通常只传 [id]
 * - QM 传 [mid, id]：AMLL DB 里两种 key 都可能存在，逐一回落
 * 失败的 id 会被写入负缓存，后续重试零网络。
 */
export const fetchTTML = async (
  platform: TtmlPlatform,
  ids: readonly string[],
): Promise<string | null> => {
  if (!store.get("lyric.enableOnlineTTMLLyric")) return null;
  for (const id of ids) {
    if (!id) continue;
    const result = await fetchOne(platform, id);
    if (result) return result;
  }
  return null;
};

/**
 * 预热抓取：在 id 已确定的最早瞬间发出 TTML 请求。
 * 渲染端后续的 fetchTTMLOverlay 调用会通过 inflight Map 复用同一个 Promise。
 */
export const prefetchTTML = (platform: TtmlPlatform, ids: readonly string[]): void => {
  void fetchTTML(platform, ids);
};

/**
 * 请求官方 API，非 2xx 抛错，避免把网络问题记成未命中
 * @param path - 接口路径与查询参数
 * @returns 响应中的 data
 */
const requestOfficial = async <T>(path: string): Promise<T> => {
  const res = await fetchWithRetry(`${OFFICIAL_API}/${path}`, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}`);
  return ((await res.json()) as { data: T }).data;
};

/**
 * 按关键词搜索 TTML 候选，开关关闭时不发请求
 * @param keyword - 搜索关键词
 * @param track - 歌曲信息，条目有多个歌名时优先展示与它一致的
 * @returns 归一化后的候选列表，extra 为 AMLL 条目 id
 */
export const searchTTMLCandidates = async (
  keyword: string,
  track: Track,
): Promise<LyricCandidate<string>[]> => {
  if (!store.get("lyric.enableOnlineTTMLLyric")) return [];
  const query = new URLSearchParams({
    q: getTTMLSearchText(keyword, track),
    pageSize: SEARCH_PAGE_SIZE,
  });
  const { items } = await requestOfficial<{ items: AmllSong[] }>(`search?${query}`);
  const title = normalize(track.title);
  return items.map((item) => ({
    name: item.musicNames.find((name) => normalize(name) === title) ?? item.musicNames[0],
    artist: item.artistNames.join(" / "),
    album: item.albumNames[0],
    extra: String(item.id),
  }));
};

/**
 * 按 AMLL 条目 id 取 TTML，开关关闭时不发请求
 * @param id - AMLL 条目 id
 * @returns TTML 文本，不存在时为 null
 */
export const fetchTTMLById = async (id: string): Promise<string | null> => {
  if (!store.get("lyric.enableOnlineTTMLLyric")) return null;
  const cached = getCachedTTML("amll", id);
  if (cached?.fresh) return cached.content;
  try {
    const { lyrics } = await requestOfficial<{ lyrics: string }>(
      `get?id=${encodeURIComponent(id)}`,
    );
    setCachedTTML("amll", id, lyrics);
    return lyrics;
  } catch (err) {
    coreLog.warn(`[ttml] get ${id} failed:`, err);
    return cached?.content ?? null;
  }
};

/**
 * 按歌曲元数据搜索 TTML，用于没有可用平台 ID 或 ID 未命中的歌曲
 * @param track - 歌曲信息
 * @returns TTML 文本，未匹配时为 null
 */
export const searchTTML = async (track: Track): Promise<string | null> => {
  if (!store.get("lyric.enableOnlineTTMLLyric") || !track.title) return null;
  const fingerprint = buildFingerprint(track);
  const cached = getCachedTTML("search", fingerprint);
  if (cached?.fresh) return cached.content;
  try {
    const query = new URLSearchParams({ musicName: track.title, pageSize: SEARCH_PAGE_SIZE });
    const { items } = await requestOfficial<{ items: AmllSong[] }>(`search?${query}`);
    // 接口的歌手条件要求整串包含，多歌手会漏，交给本地比对
    const candidates: LyricCandidate<number>[] = items.flatMap((item) =>
      item.musicNames.map((name) => ({
        name,
        artist: item.artistNames.join("&"),
        album: item.albumNames[0],
        extra: item.id,
      })),
    );
    const best = pickBestCandidate(candidates, track);
    const content = best
      ? (await requestOfficial<{ lyrics: string }>(`get?id=${best.extra}`)).lyrics
      : null;
    setCachedTTML("search", fingerprint, content);
    return content;
  } catch (err) {
    coreLog.warn(`[ttml] search ${track.title} failed:`, err);
    return cached?.content ?? null;
  }
};
