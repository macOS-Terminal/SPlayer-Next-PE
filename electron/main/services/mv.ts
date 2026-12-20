/**
 * 主进程 MV 聚合服务（支持 NCM / QM / KG 的详情、清晰度直链、相关推荐、评论、补查与下载）
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { session } from "electron";
import { callNetease } from "@main/apis/netease";
import { callQQMusic } from "@main/apis/qqmusic";
import { callKugou } from "@main/apis/kugou";
import { broadcast } from "@main/utils/broadcast";
import { getDownloadDir } from "@main/utils/config";
import { coreLog } from "@main/utils/logger";
import { MAIN_PARTITION } from "@main/utils/protocol";
import type {
  MvCommentItem,
  MvCommentPage,
  MvDetail,
  MvDownloadProgress,
  MvDownloadRequest,
  MvDownloadResult,
  MvPlatform,
  MvRelatedItem,
  MvSourceUrl,
  TrackMvLookupItem,
} from "@shared/types/mv";

/** 有界详情缓存（避免反复重复请求，同时保证直链时效） */
const MAX_DETAIL_CACHE = 24;
const DETAIL_TTL_MS = 5 * 60 * 1000;
const detailCache = new Map<string, { detail: MvDetail; expireAt: number }>();

/** 有界歌曲 → MV ID 补查缓存（供首页已播历史卡片补全 MV 标识） */
const MAX_LOOKUP_CACHE = 256;
const mvLookupCache = new Map<string, string>();

/** 进行中的 MV 下载控制器 */
const activeDownloads = new Map<string, AbortController>();

/** 防止重复挂载视频防盗链请求头拦截器 */
let mvHeadersInstalled = false;

/**
 * 按平台返回视频播放与下载所需的防盗链 Referer
 * @param source - 平台标识
 * @returns Referer URL
 */
const getPlatformReferer = (source: MvPlatform): string => {
  if (source === "netease") return "https://music.163.com/";
  if (source === "qqmusic") return "https://y.qq.com/";
  return "https://www.kugou.com/";
};

/**
 * 为主窗口分区挂载 MV 视频流防盗链请求头，确保 NCM/QM/KG 的 MP4 直链可由 <video> 原生硬解直播
 */
export const installMvStreamHeaders = (): void => {
  if (mvHeadersInstalled) return;
  mvHeadersInstalled = true;
  try {
    const ses = session.fromPartition(MAIN_PARTITION);
    ses.webRequest.onBeforeSendHeaders(
      {
        urls: [
          "*://*.vod.126.net/*",
          "*://*.music.126.net/*",
          "*://*.qqmusic.qq.com/*",
          "*://*.music.tc.qq.com/*",
          "*://*.v.qq.com/*",
          "*://*.kugou.com/*",
          "*://*.kgimg.com/*",
        ],
      },
      (details, callback) => {
        const url = details.url.toLowerCase();
        const isVideo =
          details.resourceType === "media" ||
          url.includes(".mp4") ||
          url.includes("vod.126.net") ||
          url.includes("mv.music.tc.qq.com");
        if (!isVideo) {
          callback({ requestHeaders: details.requestHeaders });
          return;
        }
        const headers = { ...details.requestHeaders };
        if (url.includes("126.net")) {
          headers.Referer = "https://music.163.com/";
        } else if (url.includes("qq.com")) {
          headers.Referer = "https://y.qq.com/";
        } else if (url.includes("kugou.com") || url.includes("kgimg.com")) {
          headers.Referer = "https://www.kugou.com/";
        }
        delete headers.Origin;
        callback({ requestHeaders: headers });
      },
    );
  } catch (error) {
    coreLog.warn("[mv] 注册视频防盗链头失败:", error);
  }
};

/**
 * 写入有界详情缓存
 * @param key - 缓存键
 * @param detail - MV 详情
 */
const rememberDetail = (key: string, detail: MvDetail): void => {
  if (detailCache.has(key)) detailCache.delete(key);
  detailCache.set(key, { detail, expireAt: Date.now() + DETAIL_TTL_MS });
  if (detailCache.size > MAX_DETAIL_CACHE) {
    const oldest = detailCache.keys().next().value;
    if (oldest) detailCache.delete(oldest);
  }
};

/**
 * 写入有界曲目 MV 映射缓存
 * @param key - source:trackId 键
 * @param mvId - 解析到的 MV ID（无 MV 时记录空串避免重复查询）
 */
const rememberLookup = (key: string, mvId: string): void => {
  if (mvLookupCache.has(key)) mvLookupCache.delete(key);
  mvLookupCache.set(key, mvId);
  if (mvLookupCache.size > MAX_LOOKUP_CACHE) {
    const oldest = mvLookupCache.keys().next().value;
    if (oldest) mvLookupCache.delete(oldest);
  }
};

/**
 * 将 HTTP 地址统一升级为 HTTPS（避免混合内容拦截）
 * @param url - 原始地址
 * @returns 安全地址
 */
const toHttps = (url: string | undefined): string | undefined => {
  if (!url) return undefined;
  return url.replace(/^http:\/\//i, "https://");
};

/**
 * 将 Unix 秒级时间戳格式化为 YYYY-MM-DD
 * @param sec - Unix 秒级时间戳
 * @returns 日期字符串
 */
const formatUnixDate = (sec: number | undefined): string | undefined => {
  if (!sec || !Number.isFinite(sec)) return undefined;
  const date = new Date(sec > 1e11 ? sec : sec * 1000);
  if (Number.isNaN(date.getTime())) return undefined;
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
};

/**
 * 解析 NCM MV 详情、多档清晰度与相似推荐
 * @param mvId - NCM MV 数字 ID
 * @returns 统一 MV 详情
 */
const fetchNeteaseMvDetail = async (mvId: string): Promise<MvDetail> => {
  const [detailRes, simiRes] = await Promise.all([
    callNetease("mv_detail", { mvid: mvId }),
    callNetease("simi_mv", { mvid: mvId }).catch(() => null),
  ]);

  const body = detailRes.body as {
    code?: number;
    data?: {
      id?: number;
      name?: string;
      cover?: string;
      artistId?: number;
      artistName?: string;
      artists?: Array<{ id?: number; name?: string; img1v1Url?: string }>;
      playCount?: number;
      subCount?: number;
      commentCount?: number;
      duration?: number;
      publishTime?: string;
      desc?: string;
      briefDesc?: string;
      brs?: Array<{ br?: number; size?: number }>;
    };
  };
  const data = body?.data;
  if (!data) throw new Error("未找到 NCM MV 信息");

  const brs = (data.brs ?? [])
    .map((item) => ({ br: Number(item.br ?? 0), size: item.size }))
    .filter((item) => item.br > 0)
    .sort((a, b) => b.br - a.br);
  const candidateBrs =
    brs.length > 0
      ? brs
      : [
          { br: 1080, size: undefined },
          { br: 720, size: undefined },
        ];

  const resolvedUrls = await Promise.all(
    candidateBrs.map(async (item) => {
      try {
        const res = await callNetease("mv_url", { id: mvId, r: item.br });
        const urlData = (res.body as { data?: { url?: string; r?: number; size?: number } })?.data;
        const url = toHttps(urlData?.url);
        if (!url) return null;
        const resolution = Number(urlData?.r || item.br);
        return {
          label: `${resolution}P`,
          resolution,
          qualityKey: String(resolution),
          url,
          size: urlData?.size || item.size || undefined,
        } satisfies MvSourceUrl;
      } catch {
        return null;
      }
    }),
  );

  const deduped = new Map<number, MvSourceUrl>();
  for (const src of resolvedUrls) {
    if (!src) continue;
    if (!deduped.has(src.resolution)) deduped.set(src.resolution, src);
  }
  const sources = [...deduped.values()].sort((a, b) => b.resolution - a.resolution);

  const simiBody = simiRes?.body as {
    mvs?: Array<{
      id?: number;
      name?: string;
      cover?: string;
      artistName?: string;
      duration?: number;
      playCount?: number;
    }>;
  };
  const related: MvRelatedItem[] = (simiBody?.mvs ?? [])
    .filter((m) => m.id)
    .map((m) => ({
      id: String(m.id),
      source: "netease" as const,
      title: m.name ?? "",
      artist: m.artistName ?? "",
      cover: toHttps(m.cover),
      duration: Number(m.duration ?? 0),
      playCount: m.playCount,
    }));

  const artists = data.artists?.length
    ? data.artists.map((a) => ({
        id: a.id ? String(a.id) : undefined,
        name: a.name ?? "",
        avatar: toHttps(a.img1v1Url),
      }))
    : data.artistName
      ? [{ id: data.artistId ? String(data.artistId) : undefined, name: data.artistName }]
      : [];

  return {
    id: String(data.id ?? mvId),
    source: "netease",
    title: data.name ?? "",
    artists,
    cover: toHttps(data.cover),
    duration: Number(data.duration ?? 0),
    playCount: data.playCount,
    publishTime: data.publishTime || undefined,
    desc: data.desc || data.briefDesc || undefined,
    subCount: data.subCount,
    commentCount: data.commentCount,
    sources,
    related,
  };
};

/**
 * 解析 QM MV 详情、多档清晰度与相关推荐
 * @param vid - QM MV 视频 ID
 * @returns 统一 MV 详情
 */
const fetchQQMusicMvDetail = async (vid: string): Promise<MvDetail> => {
  const [detailRes, urlRes, simiRes] = await Promise.all([
    callQQMusic("mv_detail", { vid }),
    callQQMusic("mv_url", { vid }),
    callQQMusic("mv_simi", { vid }).catch(() => null),
  ]);

  const info = (
    detailRes as {
      data?: {
        vid?: string;
        name?: string;
        cover_pic?: string;
        duration?: number;
        playcnt?: number;
        pubdate?: number;
        desc?: string;
        comment_cnt?: number;
        fav_cnt?: number;
        singers?: Array<{ id?: number; mid?: string; name?: string; picurl?: string }>;
      };
    }
  )?.data;
  const sources = ((urlRes as { sources?: MvSourceUrl[] })?.sources ?? []).map((s) => ({
    ...s,
    url: toHttps(s.url) ?? s.url,
  }));
  if (!info && sources.length === 0) throw new Error("未找到 QM MV 信息");

  const simiList =
    (
      simiRes as {
        list?: Array<{
          vid?: string;
          name?: string;
          cover_pic?: string;
          duration?: number;
          playcnt?: number;
          singers?: Array<{ name?: string }>;
        }>;
      }
    )?.list ?? [];

  const related: MvRelatedItem[] = simiList
    .filter((item) => item.vid && item.vid !== vid)
    .map((item) => ({
      id: item.vid!,
      source: "qqmusic" as const,
      title: item.name ?? "",
      artist: (item.singers ?? [])
        .map((s) => s.name)
        .filter(Boolean)
        .join(" / "),
      cover: toHttps(item.cover_pic),
      duration: Number(item.duration ?? 0) * 1000,
      playCount: item.playcnt,
    }));

  const artists = (info?.singers ?? [])
    .filter((s) => s.name)
    .map((s) => ({
      id: s.mid || (s.id ? String(s.id) : undefined),
      name: s.name!,
      avatar: toHttps(s.picurl),
    }));

  return {
    id: info?.vid || vid,
    source: "qqmusic",
    title: info?.name ?? "",
    artists,
    cover: toHttps(info?.cover_pic),
    duration: Number(info?.duration ?? 0) * 1000,
    playCount: info?.playcnt,
    publishTime: formatUnixDate(info?.pubdate),
    desc: info?.desc || undefined,
    subCount: info?.fav_cnt,
    commentCount: info?.comment_cnt,
    sources,
    related,
  };
};

/**
 * 解析 KG MV 详情、多档清晰度与相关推荐
 * @param hash - KG MV 哈希
 * @returns 统一 MV 详情
 */
const fetchKugouMvDetail = async (hash: string): Promise<MvDetail> => {
  const [detailRes, simiRes] = await Promise.all([
    callKugou("mv_detail", { hash }),
    callKugou("mv_simi", { hash }).catch(() => null),
  ]);

  const data = (
    detailRes as {
      data?: {
        id?: string;
        title?: string;
        artists?: Array<{ id?: string; name: string; avatar?: string }>;
        cover?: string;
        duration?: number;
        playCount?: number;
        publishTime?: string;
        desc?: string;
        sources?: MvSourceUrl[];
      };
    }
  )?.data;
  if (!data) throw new Error("未找到 KG MV 信息");

  const rawSimi =
    (
      simiRes as {
        list?: Array<{
          id: string;
          title: string;
          artist: string;
          cover?: string;
          duration: number;
          playCount?: number;
        }>;
      }
    )?.list ?? [];

  const related: MvRelatedItem[] = rawSimi
    .filter((item) => item.id && item.id.toLowerCase() !== hash.toLowerCase())
    .map((item) => ({
      id: item.id,
      source: "kugou" as const,
      title: item.title,
      artist: item.artist,
      cover: toHttps(item.cover),
      duration: item.duration,
      playCount: item.playCount,
    }));

  return {
    id: data.id || hash,
    source: "kugou",
    title: data.title ?? "",
    artists: data.artists ?? [],
    cover: toHttps(data.cover),
    duration: data.duration ?? 0,
    playCount: data.playCount,
    publishTime: data.publishTime,
    desc: data.desc,
    sources: (data.sources ?? []).map((s) => ({ ...s, url: toHttps(s.url) ?? s.url })),
    related,
  };
};

/**
 * 获取指定平台的 MV 完整详情（含所有可用清晰度与相关推荐）
 * @param source - 音乐平台（netease / qqmusic / kugou）
 * @param mvId - 平台 MV 标识
 * @returns 统一 MV 详情
 */
export const getMvDetail = async (source: MvPlatform, mvId: string): Promise<MvDetail> => {
  const cleanId = String(mvId ?? "").trim();
  if (!cleanId) throw new Error("MV ID 不能为空");
  const cacheKey = `${source}:${cleanId}`;
  const cached = detailCache.get(cacheKey);
  if (cached && cached.expireAt > Date.now() && cached.detail.sources.length > 0) {
    return cached.detail;
  }

  let detail: MvDetail;
  if (source === "netease") detail = await fetchNeteaseMvDetail(cleanId);
  else if (source === "qqmusic") detail = await fetchQQMusicMvDetail(cleanId);
  else if (source === "kugou") detail = await fetchKugouMvDetail(cleanId);
  else throw new Error(`不支持的 MV 平台: ${source}`);

  if (detail.sources.length > 0) rememberDetail(cacheKey, detail);
  return detail;
};

/**
 * 按指定清晰度重新获取新鲜 MV 播放/下载直链
 * @param source - 音乐平台
 * @param mvId - MV 标识
 * @param qualityKey - 清晰度键
 * @returns 对应清晰度视频流或 null
 */
export const getMvUrl = async (
  source: MvPlatform,
  mvId: string,
  qualityKey?: string,
): Promise<MvSourceUrl | null> => {
  if (source === "netease") {
    const r = Number(qualityKey || 1080) || 1080;
    const res = await callNetease("mv_url", { id: mvId, r });
    const data = (res.body as { data?: { url?: string; r?: number; size?: number } })?.data;
    const url = toHttps(data?.url);
    if (!url) return null;
    const resolution = Number(data?.r || r);
    return {
      label: `${resolution}P`,
      resolution,
      qualityKey: String(resolution),
      url,
      size: data?.size || undefined,
    };
  }
  const detail = await getMvDetail(source, mvId);
  if (qualityKey) {
    const matched = detail.sources.find(
      (s) => s.qualityKey === qualityKey || s.label === qualityKey,
    );
    if (matched) return matched;
  }
  return detail.sources[0] ?? null;
};

/**
 * 获取 MV 评论列表（NCM / QM 支持；KG 暂无公开 MV 评论接口时返回空列表）
 * @param source - 音乐平台
 * @param mvId - MV 标识
 * @param page - 从 1 开始的页码
 * @param limit - 每页条数
 * @returns 归一化评论分页结果
 */
export const getMvComments = async (
  source: MvPlatform,
  mvId: string,
  page = 1,
  limit = 20,
): Promise<MvCommentPage> => {
  const safePage = Math.max(1, page);
  const safeLimit = Math.min(50, Math.max(1, limit));

  if (source === "netease") {
    const res = await callNetease("comment_mv", {
      id: mvId,
      limit: safeLimit,
      offset: (safePage - 1) * safeLimit,
    });
    const body = res.body as {
      total?: number;
      more?: boolean;
      hotComments?: Array<{
        commentId?: number;
        content?: string;
        time?: number;
        timeStr?: string;
        likedCount?: number;
        user?: { nickname?: string; avatarUrl?: string };
      }>;
      comments?: Array<{
        commentId?: number;
        content?: string;
        time?: number;
        timeStr?: string;
        likedCount?: number;
        user?: { nickname?: string; avatarUrl?: string };
      }>;
    };
    const raw =
      safePage === 1 && body.hotComments?.length
        ? [...body.hotComments, ...(body.comments ?? [])]
        : (body.comments ?? []);
    const seen = new Set<string>();
    const comments: MvCommentItem[] = [];
    for (const item of raw) {
      const id = String(item.commentId ?? `${item.time ?? 0}-${comments.length}`);
      if (seen.has(id) || !item.content) continue;
      seen.add(id);
      comments.push({
        id,
        userName: item.user?.nickname ?? "",
        avatar: toHttps(item.user?.avatarUrl),
        content: item.content,
        time: item.time,
        timeStr: item.timeStr || formatUnixDate(item.time),
        likedCount: item.likedCount ?? 0,
      });
    }
    return {
      total: body.total ?? comments.length,
      hasMore: Boolean(body.more),
      comments,
    };
  }

  if (source === "qqmusic") {
    const res = (await callQQMusic("mv_comment", {
      vid: mvId,
      page: safePage,
      limit: safeLimit,
    })) as {
      comments?: Array<{
        CmId?: string;
        Nick?: string;
        Avatar?: string;
        Content?: string;
        PubTime?: number;
        PraiseNum?: number;
      }>;
      total?: number;
      hasMore?: boolean;
    };
    const comments: MvCommentItem[] = (res.comments ?? [])
      .filter((item) => item.Content)
      .map((item, idx) => ({
        id: item.CmId || `${item.PubTime ?? 0}-${idx}`,
        userName: item.Nick ?? "",
        avatar: toHttps(item.Avatar),
        content: item.Content!,
        time: item.PubTime ? item.PubTime * 1000 : undefined,
        timeStr: formatUnixDate(item.PubTime),
        likedCount: item.PraiseNum ?? 0,
      }));
    return {
      total: res.total ?? comments.length,
      hasMore: Boolean(res.hasMore),
      comments,
    };
  }

  return { total: 0, hasMore: false, comments: [] };
};

/**
 * 批量补查历史记录曲目缺失的 MV ID（供首页歌曲卡片展示 MV 标记与右键菜单入口）
 * @param items - 待查曲目列表（仅处理 netease / qqmusic / kugou）
 * @returns `source:id` → `mvId` 映射
 */
export const resolveTrackMvIds = async (
  items: TrackMvLookupItem[],
): Promise<Record<string, string>> => {
  const result: Record<string, string> = {};
  const missingNcm: TrackMvLookupItem[] = [];
  const missingQm: TrackMvLookupItem[] = [];
  const missingKg: TrackMvLookupItem[] = [];

  for (const item of items) {
    if (!item?.id) continue;
    const key = `${item.source}:${item.id}`;
    const cached = mvLookupCache.get(key);
    if (cached !== undefined) {
      if (cached) result[key] = cached;
      continue;
    }
    if (item.source === "netease" && /^\d+$/.test(item.id)) {
      missingNcm.push(item);
    } else if (item.source === "qqmusic") {
      missingQm.push(item);
    } else if (item.source === "kugou" && /^[0-9a-f]{32}$/i.test(item.id)) {
      missingKg.push(item);
    }
  }

  if (missingNcm.length > 0) {
    try {
      const ids = missingNcm
        .slice(0, 20)
        .map((item) => item.id)
        .join(",");
      const res = await callNetease("song_detail", { ids });
      const songs = (res.body as { songs?: Array<{ id?: number; mv?: number }> })?.songs ?? [];
      const found = new Map<string, string>();
      for (const song of songs) {
        if (!song.id) continue;
        found.set(String(song.id), song.mv && song.mv > 0 ? String(song.mv) : "");
      }
      for (const item of missingNcm.slice(0, 20)) {
        const key = `netease:${item.id}`;
        const mvId = found.get(item.id) ?? "";
        rememberLookup(key, mvId);
        if (mvId) result[key] = mvId;
      }
    } catch {
      // 补查失败静默忽略，不影响首页渲染
    }
  }

  if (missingQm.length > 0) {
    await Promise.all(
      missingQm.slice(0, 8).map(async (item) => {
        const key = `qqmusic:${item.id}`;
        try {
          const res = (await callQQMusic("song_info", { mid: item.id })) as {
            song?: { mvId?: string };
          };
          const mvId = res?.song?.mvId?.trim() || "";
          rememberLookup(key, mvId);
          if (mvId) result[key] = mvId;
        } catch {
          rememberLookup(key, "");
        }
      }),
    );
  }

  if (missingKg.length > 0) {
    await Promise.all(
      missingKg.slice(0, 8).map(async (item) => {
        const key = `kugou:${item.id}`;
        try {
          const res = await fetch(
            `https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=${encodeURIComponent(item.id)}`,
            { signal: AbortSignal.timeout(6000) },
          );
          if (!res.ok) {
            rememberLookup(key, "");
            return;
          }
          const body = (await res.json()) as { mvhash?: string };
          const raw = (body?.mvhash ?? "").trim();
          const mvId = raw && !/^0+$/.test(raw) ? raw : "";
          rememberLookup(key, mvId);
          if (mvId) result[key] = mvId;
        } catch {
          rememberLookup(key, "");
        }
      }),
    );
  }

  return result;
};

/**
 * 清洗文件名中的非法路径字符
 * @param raw - 原始名称
 * @returns 安全的单段文件名
 */
const sanitizeFilename = (raw: string): string =>
  raw
    // eslint-disable-next-line no-control-regex -- 文件名需剔除控制字符
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "MV";

/**
 * 在目标目录中分配不冲突的输出 MP4 路径
 * @param dir - 目标目录
 * @param baseName - 不含扩展名的文件名
 * @returns 可写入的完整文件路径
 */
const allocateOutputPath = async (dir: string, baseName: string): Promise<string> => {
  await fsp.mkdir(dir, { recursive: true });
  let candidate = path.join(dir, `${baseName}.mp4`);
  let seq = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${baseName} (${seq}).mp4`);
    seq += 1;
  }
  return candidate;
};

/**
 * 启动 MV MP4 下载任务并通过 mv:download-progress 持续推送进度
 * @param req - MV 下载请求
 * @returns 启动结果（成功时返回 taskId 与最终路径）
 */
export const downloadMv = async (req: MvDownloadRequest): Promise<MvDownloadResult> => {
  let streamUrl = req.url?.trim();
  if (!streamUrl) {
    const resolved = await getMvUrl(req.source, req.mvId, req.qualityKey);
    streamUrl = resolved?.url ?? "";
  }
  if (!streamUrl || !/^https?:\/\//i.test(streamUrl)) {
    return { ok: false, error: "未获取到可用的 MV 下载地址" };
  }

  const taskId = randomUUID();
  const controller = new AbortController();
  activeDownloads.set(taskId, controller);

  const mvDir = path.join(getDownloadDir(), "MV");
  const titlePart = sanitizeFilename(req.title);
  const artistPart = req.artist ? sanitizeFilename(req.artist) : "";
  const qualityPart = sanitizeFilename(req.qualityLabel || req.qualityKey || "HD");
  const baseName = artistPart
    ? `${titlePart} - ${artistPart} [${qualityPart}]`
    : `${titlePart} [${qualityPart}]`;

  const outputPath = await allocateOutputPath(mvDir, baseName);
  const partPath = `${outputPath}.part`;

  const emitProgress = (payload: MvDownloadProgress): void => {
    broadcast("mv:download-progress", payload);
  };

  // 后台异步流式落盘，IPC 立即返回 taskId 供前端展示进度条和取消按钮
  void (async () => {
    let writeStream: fs.WriteStream | null = null;
    try {
      emitProgress({
        taskId,
        mvId: req.mvId,
        source: req.source,
        qualityLabel: req.qualityLabel,
        status: "downloading",
        receivedBytes: 0,
        totalBytes: 0,
        progress: 0,
      });

      const response = await fetch(streamUrl, {
        headers: {
          Referer: getPlatformReferer(req.source),
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        },
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status}`);
      }

      const totalBytes = Number(response.headers.get("content-length") ?? 0) || 0;
      let receivedBytes = 0;
      let lastEmit = 0;

      writeStream = fs.createWriteStream(partPath);
      const reader = response.body.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        receivedBytes += value.byteLength;
        if (!writeStream.write(Buffer.from(value))) {
          await new Promise<void>((resolve, reject) => {
            writeStream!.once("drain", resolve);
            writeStream!.once("error", reject);
          });
        }
        const now = Date.now();
        if (now - lastEmit >= 120) {
          lastEmit = now;
          emitProgress({
            taskId,
            mvId: req.mvId,
            source: req.source,
            qualityLabel: req.qualityLabel,
            status: "downloading",
            receivedBytes,
            totalBytes,
            progress: totalBytes > 0 ? Math.min(0.99, receivedBytes / totalBytes) : 0,
          });
        }
      }

      await new Promise<void>((resolve, reject) => {
        writeStream!.end(() => resolve());
        writeStream!.once("error", reject);
      });
      writeStream = null;
      await fsp.rename(partPath, outputPath);

      emitProgress({
        taskId,
        mvId: req.mvId,
        source: req.source,
        qualityLabel: req.qualityLabel,
        status: "done",
        receivedBytes,
        totalBytes: totalBytes || receivedBytes,
        progress: 1,
        filePath: outputPath,
      });
    } catch (error) {
      if (writeStream) {
        writeStream.destroy();
        writeStream = null;
      }
      await fsp.unlink(partPath).catch(() => {});
      const canceled = controller.signal.aborted;
      emitProgress({
        taskId,
        mvId: req.mvId,
        source: req.source,
        qualityLabel: req.qualityLabel,
        status: canceled ? "canceled" : "error",
        receivedBytes: 0,
        totalBytes: 0,
        progress: 0,
        error: canceled ? undefined : error instanceof Error ? error.message : String(error),
      });
    } finally {
      activeDownloads.delete(taskId);
    }
  })();

  return { ok: true, taskId, filePath: outputPath };
};

/**
 * 取消正在进行的 MV 下载任务
 * @param taskId - 下载任务标识
 */
export const cancelMvDownload = (taskId: string): void => {
  const controller = activeDownloads.get(taskId);
  if (controller) {
    controller.abort();
    activeDownloads.delete(taskId);
  }
};
