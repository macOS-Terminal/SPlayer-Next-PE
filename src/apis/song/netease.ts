import type { Track } from "@shared/types/player";
import { ErrorCode } from "@shared/types/errors";
import type { QualityLevel } from "@/utils/quality";
import { netease as neteaseApi, neteaseCall } from "@/apis/netease";
import { isExplicitNeteaseAuthFailure } from "@/apis/neteaseAuth";
import { songsToTracks } from "@/utils/format/netease";

/**
 * 按 ID 批量取歌曲详情
 * @param ids - 平台 songId 列表
 * @returns 与传入 ids 对应的 Track 列表
 */
export const songsByIds = async (ids: Array<string | number>): Promise<Track[]> => {
  const cleaned = ids.map((v) => String(v).trim()).filter(Boolean);
  if (cleaned.length === 0) return [];
  const body = await neteaseApi.song_detail({ ids: cleaned.join(",") });
  return songsToTracks(body?.songs, body?.privileges);
};

/** 项目音质档位 → 官方 song/url v1 的 level 参数 */
const NETEASE_LEVEL: Record<QualityLevel, string> = {
  lq: "standard",
  sq: "higher",
  hq: "exhigh",
  lossless: "lossless",
  "hi-res": "hires",
  dolby: "dolby",
};

export type NeteasePlayUrlResult =
  | { available: true; url: string; isTrial: boolean; level?: string; refreshAt?: number }
  | { available: false; errorCode: ErrorCode };

export interface NeteaseSessionRecovery {
  /** 发起请求前是否处于登录状态 */
  authenticated: boolean;
  /** 实时校验登录状态 */
  validate: () => Promise<boolean>;
}

/**
 * 判断 song/url 返回项是否真的是杜比全景声流
 *
 * 服务端在账号无杜比权限或音源没有杜比版本时不会报错，
 * 而是静默按权限下发给无损 / 320k，因此必须核对返回的 level / 容器 / 码率，
 * 否则会把降级结果当成杜比，界面上表现为「选了杜比却下到 HQ」。
 * @param item - song/url 返回的单曲数据
 * @returns 是否为杜比全景声流
 */
export const isNeteaseDolbyStream = (item: unknown): boolean => {
  if (!item || typeof item !== "object") return false;
  const data = item as { level?: unknown; type?: unknown; encodeType?: unknown; br?: unknown };
  const level = String(data.level ?? "").toLowerCase();
  if (level.includes("dolby") || level.includes("atmos")) return true;
  const type = String(data.type ?? data.encodeType ?? "").toLowerCase();
  return type === "mp4" || type === "eac3" || type === "ec-3" || type.includes("atmos");
};

/**
 * 分类官方播放地址响应
 * @param item - song/url 返回的单曲数据
 * @param requestedAt - 取址请求开始的时间戳，单位为毫秒
 * @returns 可播放地址或明确的不可播放原因
 */
export const classifyNeteasePlayUrl = (
  item: unknown,
  requestedAt: number,
): NeteasePlayUrlResult => {
  if (!item || typeof item !== "object") {
    return { available: false, errorCode: ErrorCode.NETEASE_UNAVAILABLE };
  }
  const data = item as {
    url?: unknown;
    freeTrialInfo?: unknown;
    fee?: unknown;
    level?: unknown;
    expi?: unknown;
  };
  if (typeof data.url === "string" && data.url) {
    const ttlMs = typeof data.expi === "number" ? data.expi * 1000 : NaN;
    const refreshAt = Number.isSafeInteger(ttlMs) && ttlMs > 0 ? requestedAt + ttlMs : undefined;
    return {
      available: true,
      url: data.url,
      isTrial: data.freeTrialInfo != null,
      level: typeof data.level === "string" ? data.level : undefined,
      refreshAt,
    };
  }
  const fee = Number(data.fee);
  if (fee === 1 || fee === 4) {
    return { available: false, errorCode: ErrorCode.NETEASE_VIP_REQUIRED };
  }
  return { available: false, errorCode: ErrorCode.NETEASE_UNAVAILABLE };
};

/**
 * 按指定音质请求播放地址（不做降级判断）
 * @param track - 目标歌曲
 * @param level - 官方 level 参数
 * @returns 原始响应中的单曲数据与分类结果
 */
const requestNeteaseSongUrl = async (
  track: Track,
  level: string,
): Promise<{ item: unknown; result: NeteasePlayUrlResult }> => {
  const requestedAt = Date.now();
  const body = await neteaseCall<{ data?: unknown[] }>(
    "song_url",
    { id: track.id, level },
    { notifyAuthFailure: false },
  );
  const item = body?.data?.[0];
  return { item, result: classifyNeteasePlayUrl(item, requestedAt) };
};

/**
 * 解析 Track 的播放 URL
 * 杜比全景声不可用时自动降级到 Hi-Res，避免直接失败或落到 320k
 * @param track - track.id 为云端 songId
 * @param songLevel - 音质偏好；实际可用级别取决于账号权限
 * @param recovery - 登录失效时的确认与恢复方法
 * @returns 播放地址解析结果
 */
export const resolveNeteaseUrl = async (
  track: Track,
  songLevel: QualityLevel,
  recovery?: NeteaseSessionRecovery,
): Promise<NeteasePlayUrlResult> => {
  const request = async (): Promise<NeteasePlayUrlResult> => {
    if (songLevel !== "dolby") {
      return (await requestNeteaseSongUrl(track, NETEASE_LEVEL[songLevel])).result;
    }
    try {
      const { item, result } = await requestNeteaseSongUrl(track, NETEASE_LEVEL.dolby);
      if (result.available && isNeteaseDolbyStream(item)) return result;
    } catch (err) {
      const failure = err as { status?: number; body?: unknown; message?: string };
      if (recovery && isExplicitNeteaseAuthFailure(failure)) throw err;
    }
    // 服务端未下发杜比流或无权限时自动降级到 Hi-Res
    return (await requestNeteaseSongUrl(track, NETEASE_LEVEL["hi-res"])).result;
  };

  let result: NeteasePlayUrlResult | null = null;
  let authFailure = false;
  try {
    result = await request();
  } catch (err) {
    const failure = err as { status?: number; body?: unknown; message?: string };
    if (!recovery || !isExplicitNeteaseAuthFailure(failure)) throw err;
    authFailure = true;
  }

  const shouldValidate = authFailure || (recovery?.authenticated && !result?.available);
  if (!recovery || !shouldValidate) return result!;

  const stillAuthenticated = await recovery.validate();
  if (!authFailure && stillAuthenticated) return result!;

  try {
    result = await request();
  } catch (err) {
    if (!stillAuthenticated && recovery.authenticated) {
      return { available: false, errorCode: ErrorCode.NETEASE_LOGIN_EXPIRED };
    }
    throw err;
  }
  if (!stillAuthenticated && recovery.authenticated && !result.available) {
    return { available: false, errorCode: ErrorCode.NETEASE_LOGIN_EXPIRED };
  }
  return result;
};

/** 下载源（带格式与体积） */
export interface NeteaseDownloadSource {
  url: string;
  /** 文件格式（flac/mp3 等） */
  format?: string;
  /** 体积（字节） */
  size?: number;
}

/** 官方下载接口（客户端下载，占用每日下载次数）；data 为单对象 */
const fetchNeteaseDownloadSource = async (
  id: string,
  level: string,
): Promise<NeteaseDownloadSource | null> => {
  try {
    const body = await neteaseApi.song_download_url({ id, level });
    const item = body?.data;
    if (!item?.url) return null;
    return { url: item.url, format: item.type, size: item.size };
  } catch {
    return null;
  }
};

/** 播放接口（不占用下载次数）；data 为数组、可能是试听片段 */
const fetchNeteasePlaySource = async (
  id: string,
  level: string,
  requireDolby = false,
): Promise<NeteaseDownloadSource | null> => {
  try {
    const body = await neteaseApi.song_url({ id, level });
    const item = body?.data?.[0];
    if (!item?.url || item.freeTrialInfo) return null;
    // 杜比必须核对返回项确实是杜比流，否则是服务端静默降级的结果
    if (requireDolby && !isNeteaseDolbyStream(item)) return null;
    const format = item.type === "mp4" ? "m4a" : item.type;
    return { url: item.url, format, size: item.size };
  } catch {
    return null;
  }
};

/**
 * 解析 Track 的官方下载源
 * 默认走官方下载接口（客户端下载），无果时回落播放接口；
 * 「模拟播放下载」开启时只用播放接口，避免占用每日下载次数。
 * 杜比档位不可用时自动降级为 Hi-Res
 * @param track - track.id 为 songId
 * @param songLevel - 下载音质
 * @param usePlayback - 模拟播放下载：跳过下载接口、直接用播放接口
 * @returns 下载源（带格式与体积）；试听 / 无版权返回 null
 */
export const resolveNeteaseDownloadUrl = async (
  track: Track,
  songLevel: QualityLevel,
  usePlayback = false,
): Promise<NeteaseDownloadSource | null> => {
  const level = NETEASE_LEVEL[songLevel];
  // 杜比全景声：下载 v1 端点不认 dolby 档位，会静默退回无损/高解析度，
  // 必须走播放接口（eapi + level=dolby + encodeType=mp4）取 5.1 E-AC-3 流
  if (songLevel === "dolby") {
    const dolby = await fetchNeteasePlaySource(track.id, level, true);
    if (dolby) return dolby;
    // 没有杜比版本 / 账号无杜比权限：自动降级到 Hi-Res 下载
    const hiResLevel = NETEASE_LEVEL["hi-res"];
    if (!usePlayback) {
      const downloaded = await fetchNeteaseDownloadSource(track.id, hiResLevel);
      if (downloaded) return downloaded;
    }
    return fetchNeteasePlaySource(track.id, hiResLevel);
  }
  if (!usePlayback) {
    const downloaded = await fetchNeteaseDownloadSource(track.id, level);
    if (downloaded) return downloaded;
  }
  return fetchNeteasePlaySource(track.id, level);
};
