import type { AudioQuality, Track, TrackSource } from "@shared/types/player";
import type { Platform } from "@shared/types/platform";
import type { QualityLevel } from "@/utils/quality";
import { streamingSourceForTrack } from "@shared/utils/streamingSource";
import { useSettingsStore } from "@/stores/settings";
import { usePluginsStore } from "@/stores/plugins";
import { useUserStore } from "@/stores/user";
import { resolveNeteaseUrl } from "@/apis/song/netease";
import { resolveQQMusicUrl } from "@/apis/song/qqmusic";
import { resolveKugouUrl } from "@/apis/song/kugou";
import { normalizeCloudLevel } from "@/utils/format/netease";
import { ErrorCode } from "@shared/types/errors";
import { handleError } from "@/utils/errors";

/** 在线平台 source → 插件 source key */
const PLATFORM_TO_PLUGIN_SOURCE: Record<Platform, string> = {
  netease: "wy",
  qqmusic: "tx",
  kugou: "kg",
};

/** 解析选项 */
export interface ResolveTrackSourceOptions {
  /** 当前磁盘缓存已读失败，恢复时直接选择其他源 */
  skipCache?: boolean;
  /** 已下载文件加载失败时跳过，继续解析缓存或在线音源 */
  skipDownloaded?: boolean;
  /** 将解析失败原因交给播放流程，供提示和跳曲决策使用 */
  onError?: (error: string) => void;
  /** 要跳过的插件 ID 列表 */
  skipPluginIds?: readonly string[];
  /** 是否跳过官方在线接口，直接进入插件兜底 */
  skipOfficialOnline?: boolean;
  /** 是否静默解析 */
  silent?: boolean;
}

/**
 * 检查给定 source 是否为在线平台
 * @param source - 要检查的 source
 */
const isOnlinePlatform = (source: TrackSource): source is Platform =>
  source === "netease" || source === "qqmusic" || source === "kugou";

/**
 * 派生缓存键
 * netease / qqmusic 把音质档位并入键，使不同音质的同一首歌互不覆盖
 * @param track - 要解析的 track
 * @param songLevel - 在线歌曲音质档位
 * @returns 派生缓存键，如果该 track 不参与歌曲缓存则返回 null
 */
const cacheKeyForTrack = (track: Track, songLevel: QualityLevel): string | null => {
  if (track.source === "streaming" && track.serverId && track.originalId) {
    return `s:${track.serverId}:${track.originalId}:${track.serverRevision ? `r${track.serverRevision}` : ""}`;
  }
  /**
   * 曲目版本指纹
   *
   * 缓存只按「平台:ID:档位」建键时，一旦某次取址拿到的是翻唱/错版音频，
   * 这份错音频会永远命中该键（真实案例：《夜曲》缓存里躺着 225s 的 vorbis 翻唱，
   * 而原版是 227s，之后每次都直接播它）。
   * 把标题+歌手+时长并入键，曲目信息或时长一变就自然走到新键，不再复用脏缓存。
   * @returns 稳定短指纹
   */
  const versionTag = (() => {
    const title = (track.title ?? "").trim();
    const artists = (track.artists ?? []).map((a) => a.name).join("/");
    if (!title) return "";
    const seconds = Math.round((track.duration ?? 0) / 1000);
    let hash = 0;
    for (const ch of `${title}|${artists}|${seconds}`) {
      hash = (hash * 31 + ch.codePointAt(0)!) | 0;
    }
    return `:v${(hash >>> 0).toString(36)}`;
  })();
  if (track.source === "kugou" && track.id) {
    return `o:kugou:${track.id}:${track.extId ?? ""}:${songLevel}${versionTag}`;
  }
  if (isOnlinePlatform(track.source) && track.id) {
    return `o:${track.source}:${track.id}:${songLevel}${versionTag}`;
  }
  return null;
};

/** 在线 URL 解析结果 */
export type OnlineResolveResult =
  | {
      ok: true;
      url: string;
      isTrial: boolean;
      refreshAt?: number;
      provider: "official" | "plugin" | "trial";
      pluginId?: string;
    }
  | { ok: false; errorCode: ErrorCode };

/** 音质档位从低到高排序，用于缓存回放时约束档位上限 */
const QUALITY_RANK: Record<QualityLevel, number> = {
  lq: 0,
  sq: 1,
  hq: 2,
  lossless: 3,
  "hi-res": 4,
  dolby: 5,
};

/**
 * 用服务端实际返回的档位校准曲目的音质标注
 *
 * 云端元数据只代表曲库理论最高档位，账号权限不足或该档下线时服务端会返回实际档位；
 * 播放时以实际拉取的档位为准，界面才会如实显示 SQ（无损）或 Hi-Res（高解析度无损）
 * @param track - 正在解析的曲目
 * @param level - 服务端实际返回的音质档位
 */
const applyResolvedStreamLevel = (track: Track, level: AudioQuality["level"]): void => {
  if (!level) return;
  if (track.quality) {
    if (track.quality.level === level) return;
    track.quality = { ...track.quality, level };
    return;
  }
  const codec =
    level === "dolby" ? "eac3" : level === "hi-res" || level === "lossless" ? "flac" : "mp3";
  track.quality = {
    codec,
    sampleRate: 44_100,
    bitsPerSample: level === "hi-res" ? 24 : 16,
    bitRate: 0,
    channels: level === "dolby" ? 6 : 2,
    level,
  };
};

/**
 * 采纳插件回报的实测档位
 *
 * 插件会按解密后的真实采样率/位深判定档位，比云端标称更准；但只接受上调，
 * 免得只按请求参数原样回传档位的老插件把界面档位拉低。
 * @param track - 正在解析的曲目
 * @param quality - 插件回报的档位
 */
const adoptPluginQuality = (track: Track, quality: QualityLevel | undefined): void => {
  if (!quality) return;
  // 杜比全景声必须是真的 E-AC-3 / JOC 码流，插件交付的解密流是立体声或 5.1 PCM 封装，
  // 谎报 dolby 会让渲染器以为该启用 JOC，实际解码器却拿不到 eac3，因此一律拒绝。
  if (quality === "dolby") return;
  const current = track.quality?.level;
  if (current && QUALITY_RANK[quality] <= QUALITY_RANK[current]) return;
  applyResolvedStreamLevel(track, quality);
};

/**
 * 读取档位排名，未知档位按最低处理
 * @param level - 档位
 * @returns 排名数值
 */
const rankOf = (level: AudioQuality["level"] | undefined): number =>
  level ? (QUALITY_RANK[level as QualityLevel] ?? -1) : -1;

/**
 * 官方实际档位是否低于偏好档位
 * @param track - 已由官方接口解析出的曲目
 * @param songLevel - 用户偏好的档位
 * @returns 是否仍有提升空间
 */
const isQualityShortfall = (track: Track, songLevel: QualityLevel): boolean => {
  const actual = track.quality?.level;
  if (!actual) return false;
  return QUALITY_RANK[actual] < QUALITY_RANK[songLevel];
};

/**
 * 判定插件解析异常是否为可静默重试的网络或超时异常
 * @param err - 异常对象
 * @returns 是否可重试
 */
const isRetryableResolveError = (err: unknown): boolean => {
  if (!err) return false;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("timeout") ||
    msg.includes("network") ||
    msg.includes("fetch failed") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout")
  );
};

/**
 * 通过插件解析曲目音频地址，独立来源直接调用所属插件
 * @param track - 待播放曲目
 * @param quality - 请求的音质档位，默认 hq
 * @param skipPluginIds - 本轮音源恢复中已失败的插件标识
 * @returns 音频地址或解析失败原因
 */
export const resolveByPlugin = async (
  track: Track,
  quality: QualityLevel = "hq",
  skipPluginIds: readonly string[] = [],
): Promise<OnlineResolveResult> => {
  const fail = (errorCode: ErrorCode): OnlineResolveResult => ({ ok: false, errorCode });
  const plugins = usePluginsStore();
  if (track.source === "plugin") {
    const origin = track.plugin;
    if (!origin || skipPluginIds.includes(origin.pluginId)) {
      return fail(ErrorCode.NO_PLUGIN_AVAILABLE);
    }
    const plugin = plugins.list.find((info) => info.manifest.id === origin.pluginId);
    if (
      !plugin?.enabled ||
      plugin.status.state !== "ready" ||
      !plugin.status.sources[origin.source]?.actions.includes("musicUrl")
    ) {
      return fail(ErrorCode.NO_PLUGIN_AVAILABLE);
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await window.api.plugins.resolveUrl({
          pluginId: origin.pluginId,
          source: origin.source,
          quality,
          musicInfo: { ...origin.musicInfo, songmid: origin.musicInfo.id },
        });
        const current = plugins.list.find((info) => info.manifest.id === origin.pluginId);
        if (
          !current?.enabled ||
          current.status.state !== "ready" ||
          !current.status.sources[origin.source]?.actions.includes("musicUrl")
        ) {
          return fail(ErrorCode.NO_PLUGIN_AVAILABLE);
        }
        // 需要解密或补请求头的音频已由主进程换成 127.0.0.1 回环地址，这里直接用
        if (res?.url) {
          adoptPluginQuality(track, res.quality);
          return {
            ok: true,
            url: res.url,
            isTrial: false,
            provider: "plugin",
            pluginId: origin.pluginId,
          };
        }
        return fail(ErrorCode.URL_RESOLVE_FAILED);
      } catch (err) {
        if (attempt === 0 && isRetryableResolveError(err)) {
          console.info(`[plugin] ${origin.pluginId} 解析遇瞬态超时/网络波动，500ms 后静默重试`);
          await new Promise((resolve) => setTimeout(resolve, 500));
          continue;
        }
        console.warn("[plugin] resolveUrl failed", origin.pluginId, err);
        return fail(ErrorCode.URL_RESOLVE_FAILED);
      }
    }
  }
  if (!isOnlinePlatform(track.source)) return fail(ErrorCode.URL_RESOLVE_FAILED);
  const pluginSource = PLATFORM_TO_PLUGIN_SOURCE[track.source];
  if (!pluginSource) return fail(ErrorCode.URL_RESOLVE_FAILED);
  const skip = new Set(skipPluginIds);
  const candidates = plugins.list.filter(
    (info) =>
      !skip.has(info.manifest.id) &&
      info.enabled &&
      info.status.state === "ready" &&
      info.status.sources[pluginSource]?.actions.includes("musicUrl"),
  );
  if (candidates.length === 0) return fail(ErrorCode.NO_PLUGIN_AVAILABLE);
  // 补齐 id / songmid / songId / hash / albumId 等字段
  const totalSec = track.duration > 0 ? Math.round(track.duration / 1000) : 0;
  const interval =
    totalSec > 0
      ? `${Math.floor(totalSec / 60)
          .toString()
          .padStart(2, "0")}:${(totalSec % 60).toString().padStart(2, "0")}`
      : null;
  const singer = track.artists.map((artist) => artist.name).join("/");
  const songId = track.id;
  const isHash =
    typeof songId === "string" && songId.length === 32 && /^[0-9a-fA-F]{32}$/.test(songId);
  const hash = isHash || track.source === "kugou" ? songId : undefined;
  const musicInfo = {
    id: songId,
    songmid: songId,
    songId,
    name: track.title,
    singer,
    source: pluginSource,
    interval,
    img: track.cover ?? null,
    ...(hash ? { hash } : {}),
    albumId: track.album?.id ?? "",
    albumName: track.album?.name ?? "",
    meta: {
      songId,
      albumName: track.album?.name ?? "",
      albumId: track.album?.id ?? "",
      picUrl: track.cover ?? null,
      ...(track.isrc ? { isrc: track.isrc } : {}),
      ...(hash ? { hash } : {}),
    },
  };
  for (const plugin of candidates) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await window.api.plugins.resolveUrl({
          pluginId: plugin.manifest.id,
          source: pluginSource,
          quality,
          musicInfo,
        });
        if (res?.url) {
          adoptPluginQuality(track, res.quality);
          return {
            ok: true,
            // 需要 Referer 或 QMC 解密的地址已由主进程换成 127.0.0.1 回环地址
            url: res.url,
            isTrial: false,
            provider: "plugin",
            pluginId: plugin.manifest.id,
          };
        }
        break;
      } catch (err) {
        if (attempt === 0 && isRetryableResolveError(err)) {
          console.info(`[plugin] ${plugin.manifest.id} 解析遇瞬态超时/网络波动，500ms 后静默重试`);
          await new Promise((resolve) => setTimeout(resolve, 500));
          continue;
        }
        console.warn("[plugin] resolveUrl failed", plugin.manifest.id, err);
        break;
      }
    }
  }
  return fail(ErrorCode.URL_RESOLVE_FAILED);
};

/**
 * 官方在线平台接口解析结果
 */
interface OfficialResolveOutcome {
  resolved: OnlineResolveResult | null;
  trial: { url: string; refreshAt?: number } | null;
  officialErrorCode: ErrorCode | null;
}

/**
 * 解析官方内置在线接口
 */
const resolveOfficialOnlineUrl = async (
  track: Track,
  songLevel: QualityLevel,
  options: ResolveTrackSourceOptions,
): Promise<OfficialResolveOutcome> => {
  let trial: { url: string; refreshAt?: number } | null = null;
  let officialErrorCode: ErrorCode | null = null;

  if (track.source === "netease" && !options.skipOfficialOnline) {
    const user = useUserStore();
    try {
      let resolved = await resolveNeteaseUrl(track, songLevel, {
        authenticated: user.isLoggedIn,
        validate: () => user.fetchStatus(),
      });
      // 网易云部分曲目没有杜比母带时，`level=dolby + encodeType=mp4` 会被服务端直接降级到标准/极高（如 lq）而跳过无损；
      // 若此时请求无损/Hi-Res 可获得更高真实音质，自动改用无损流，避免“选杜比反而退化成低音质”
      if (resolved.available && !resolved.isTrial && songLevel === "dolby") {
        const dolbyLevel = normalizeCloudLevel(resolved.level);
        if (dolbyLevel && dolbyLevel !== "dolby") {
          const fallback = await resolveNeteaseUrl(track, "hi-res", {
            authenticated: user.isLoggedIn,
            validate: () => user.fetchStatus(),
          }).catch(() => null);
          const fallbackLevel = fallback?.available
            ? normalizeCloudLevel(fallback.level)
            : undefined;
          if (
            fallback?.available &&
            !fallback.isTrial &&
            rankOf(fallbackLevel) > rankOf(dolbyLevel)
          ) {
            resolved = fallback;
          }
        }
      }
      if (!resolved.available) {
        officialErrorCode = resolved.errorCode;
      } else if (!resolved.isTrial) {
        applyResolvedStreamLevel(track, normalizeCloudLevel(resolved.level));
        return {
          resolved: {
            ok: true,
            url: resolved.url,
            refreshAt: resolved.refreshAt,
            isTrial: false,
            provider: "official",
          },
          trial: null,
          officialErrorCode: null,
        };
      } else {
        trial = resolved;
      }
    } catch (err) {
      console.warn("[audio-source] official URL resolve failed:", err);
      officialErrorCode = ErrorCode.NETWORK_ERROR;
    }
  }

  if (track.source === "qqmusic" && !options.skipOfficialOnline) {
    try {
      const resolved = await resolveQQMusicUrl(track, songLevel);
      if (resolved.available) {
        applyResolvedStreamLevel(track, resolved.level);
        return {
          resolved: { ok: true, url: resolved.url, isTrial: false, provider: "official" },
          trial: null,
          officialErrorCode: null,
        };
      }
      officialErrorCode = resolved.errorCode;
    } catch (err) {
      console.warn("[audio-source] official QM URL resolve failed:", err);
      officialErrorCode = ErrorCode.NETWORK_ERROR;
    }
  }

  if (track.source === "kugou" && !options.skipOfficialOnline) {
    try {
      const resolved = await resolveKugouUrl(track, songLevel);
      if (!resolved.available) {
        officialErrorCode = resolved.errorCode;
      } else if (!resolved.isTrial) {
        applyResolvedStreamLevel(track, resolved.level);
        return {
          resolved: { ok: true, url: resolved.url, isTrial: false, provider: "official" },
          trial: null,
          officialErrorCode: null,
        };
      } else {
        trial = resolved;
      }
    } catch (err) {
      console.warn("[audio-source] official KG URL resolve failed:", err);
      officialErrorCode = ErrorCode.NETWORK_ERROR;
    }
  }

  return { resolved: null, trial, officialErrorCode };
};

/**
 * 解析在线音频源 URL
 * @param track - 要解析的 track
 * @param songLevel - 在线歌曲音质档位
 */
const resolveOnlineUrl = async (
  track: Track,
  songLevel: QualityLevel,
  options: ResolveTrackSourceOptions = {},
): Promise<OnlineResolveResult> => {
  const settings = useSettingsStore();
  // 杜比全景声必须由宿主账号（或平台原生接口）提供，才能拿到真正的 E-AC-3 / JOC 码流；
  // 插件解密出来的流是立体声或 5.1 PCM 封装，冒充全景声会让渲染器走错分支，
  // 因此该档位无视「插件优先」设置，一律先走官方接口。
  const preferPlugin = settings.player.preferPluginSource && songLevel !== "dolby";

  // 若开启插件音源优先，先尝试音源插件
  if (preferPlugin) {
    const pluginResolved = await resolveByPlugin(track, songLevel, options.skipPluginIds ?? []);
    if (pluginResolved.ok && !pluginResolved.isTrial) {
      return pluginResolved;
    }
  }

  // 尝试官方内置在线接口
  const {
    resolved: officialResolved,
    trial,
    officialErrorCode,
  } = await resolveOfficialOnlineUrl(track, songLevel, options);
  if (officialResolved) {
    // 提升音质不再有宿主开关，是否抬档完全由音源插件自己的「提升音质」选项决定。
    // 这里只在官方实际给流低于所选档位时把同一档位再问插件一次，由插件抬高并回报实测档位。
    //
    // 杜比全景声特殊处理：插件永远无法交付真杜比（JOC 需要宿主账号下发的 E-AC-3 码流），
    // 所以该档位只有在官方连无损都没给到时才值得问插件。
    // 否则「偏好杜比 + 官方已给 hi-res/无损」会白跑一趟插件（实测每次白等 2~6 秒），
    // 这正是《夜曲》等曲目「拉取很慢」的主因，且插件结果必然更低、一定会被丢弃。
    if (officialResolved.ok && !officialResolved.isTrial && isQualityShortfall(track, songLevel)) {
      const before = track.quality?.level;
      const dolbyHopeless = songLevel === "dolby" && rankOf(before) >= QUALITY_RANK.lossless;
      if (!dolbyHopeless) {
        const upgradeTarget: QualityLevel = songLevel === "dolby" ? "hi-res" : songLevel;
        const upgraded = await resolveByPlugin(track, upgradeTarget, options.skipPluginIds ?? []);
        if (upgraded.ok && !upgraded.isTrial) {
          const after = track.quality?.level;
          // 只有确实抬上去了才替换；否则保留官方结果，别把 5.1 换成更差的立体声
          if (rankOf(after) > rankOf(before)) return upgraded;
          if (before) track.quality = { ...track.quality!, level: before };
        }
      }
    }
    return officialResolved;
  }

  // 若未开启插件优先（插件作为兜底），在官方失败后尝试插件
  let pluginResolved: OnlineResolveResult | null = null;
  if (!preferPlugin) {
    pluginResolved = await resolveByPlugin(track, songLevel, options.skipPluginIds ?? []);
    if (pluginResolved.ok) return pluginResolved;
  }

  // 试听及错误回退处理
  if (trial && settings.player.allowTrialPlay) {
    return {
      ok: true,
      url: trial.url,
      refreshAt: trial.refreshAt,
      isTrial: true,
      provider: "trial",
    };
  }
  if (trial) return { ok: false, errorCode: ErrorCode.NETEASE_TRIAL_DISABLED };
  if (officialErrorCode) return { ok: false, errorCode: officialErrorCode };
  if (pluginResolved) return pluginResolved;

  return { ok: false, errorCode: ErrorCode.URL_RESOLVE_FAILED };
};

/**
 * 解析结果
 * - fromCache 为 true 时表示音源直接命中本地缓存
 * - cacheRequest 存在时表示尚未缓存，调用方应在合适时机（如播放达到阈值后）触发它
 */
export interface ResolvedTrackSource {
  source: string;
  /** 下次打开网络音源前应当重新取址的时间戳，单位为毫秒 */
  refreshAt?: number;
  fromCache: boolean;
  provider: "local" | "download" | "cache" | "streaming" | "official" | "plugin" | "trial";
  pluginId?: string;
  /**
   * 下载音源并返回可供原生预载使用的缓存路径
   * @param preloadId - 可选的预载消费者标识，用于缓存租约和独立取消
   * @param signal - 在解析下载地址期间取消任务的信号
   * @returns 缓存路径，未完成下载或已取消时返回 null
   */
  cacheRequest?: (preloadId?: string, signal?: AbortSignal) => Promise<string | null>;
}

/**
 * 记录解析错误，支持静默模式抑制
 * @param err - 错误信息或错误码
 * @param options - 提示方式和错误接收回调
 */
const reportLoadError = (err: ErrorCode | string, options: ResolveTrackSourceOptions): void => {
  options.onError?.(err);
  if (!options.silent) handleError(err);
};

/**
 * 解析歌曲的可播放音源及缓存下载入口
 * @param track - 要解析的歌曲
 * @param options - 错误提示、流媒体会话及在线来源重试选项
 * @returns 本地路径或远端地址及缓存入口，无法解析时返回 null
 */
export const resolveTrackSource = async (
  track: Track,
  options: ResolveTrackSourceOptions = {},
): Promise<ResolvedTrackSource | null> => {
  // 本地文件
  if (track.source === "local") {
    const localPath = track.cueAudioPath ?? track.path;
    if (!localPath) reportLoadError(ErrorCode.FILE_NOT_FOUND, options);
    return localPath ? { source: localPath, fromCache: false, provider: "local" } : null;
  }
  const settings = useSettingsStore();
  const songLevel = settings.player.songLevel;
  if (track.source === "plugin") {
    const resolved = await resolveByPlugin(track, songLevel, options.skipPluginIds);
    if (!resolved.ok) {
      reportLoadError(resolved.errorCode, options);
      return null;
    }
    return {
      source: resolved.url,
      fromCache: false,
      provider: "plugin",
      pluginId: resolved.pluginId,
    };
  }
  if (!options.skipDownloaded) {
    try {
      const downloaded = await window.api.download.lookup({
        source: track.source,
        id: track.id,
        ...(track.source === "streaming"
          ? {
              serverId: track.serverId,
              originalId: track.originalId,
              serverRevision: track.serverRevision,
            }
          : {}),
      });
      if (downloaded) return { source: downloaded, fromCache: false, provider: "download" };
    } catch (err) {
      console.warn("[audio-source] download lookup failed:", err);
    }
  }
  const cacheKey = cacheKeyForTrack(track, songLevel);
  const cacheEnabled = settings.system.cache?.songCache?.enabled === true && cacheKey !== null;
  if (cacheEnabled && !options.skipCache) {
    const cached = await window.api.cache.song.lookup(cacheKey!);
    if (cached) {
      if (track.quality?.level && QUALITY_RANK[track.quality.level] > QUALITY_RANK[songLevel]) {
        track.quality = { ...track.quality, level: songLevel };
      }
      return { source: cached, fromCache: true, provider: "cache" };
    }
  }
  // 流媒体
  if (track.source === "streaming") {
    try {
      const source = streamingSourceForTrack(track);
      const result: ResolvedTrackSource = {
        source,
        fromCache: false,
        provider: "streaming",
      };
      if (cacheEnabled && settings.system.cache.songCache.cacheStreaming) {
        // 缓存下载用独立 PlaySessionId
        result.cacheRequest = async (preloadId, signal) => {
          try {
            if (signal?.aborted) return null;
            return await window.api.cache.song.fetch(cacheKey, "streaming", source, preloadId);
          } catch (err) {
            console.warn("[cache] 流媒体缓存失败", err);
            return null;
          }
        };
      }
      return result;
    } catch (err) {
      reportLoadError(err instanceof Error ? err.message : String(err), options);
      return null;
    }
  }
  // 在线源（netease / qqmusic / kugou）
  if (isOnlinePlatform(track.source)) {
    try {
      const resolved = await resolveOnlineUrl(track, songLevel, options);
      if (!resolved.ok) {
        reportLoadError(resolved.errorCode, options);
        return null;
      }
      const url = resolved.url;
      const result: ResolvedTrackSource = {
        source: url,
        refreshAt: resolved.refreshAt,
        fromCache: false,
        provider: resolved.provider,
        pluginId: resolved.pluginId,
      };
      if (cacheEnabled && !resolved.isTrial) {
        result.cacheRequest = async (preloadId, signal) => {
          if (signal?.aborted) return null;
          if (resolved.refreshAt != null && resolved.refreshAt <= Date.now()) return null;
          return window.api.cache.song.fetch(cacheKey, track.source, url, preloadId);
        };
      }
      return result;
    } catch (err) {
      reportLoadError(err instanceof Error ? err.message : String(err), options);
      return null;
    }
  }
  return null;
};
