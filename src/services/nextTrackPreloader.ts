/**
 * 下一首歌曲预载服务
 */

import type { Track } from "@shared/types/player";
import type { ResolvedTrackSource } from "@/services/audioSource";
import { resolveTrackSource } from "@/services/audioSource";
import { getNextTrackCandidate } from "@/core/player/candidate";
import { invalidatePreloadedLyric, preloadLyricForTrack } from "@/services/lyric/preload";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { useStreamingStore } from "@/stores/streaming";
import { usePluginsStore } from "@/stores/plugins";
import { useMediaStore } from "@/stores/media";
import * as queue from "@/stores/queue";
import { isAutoMixReady, connectAutoMixComponents } from "@/services/automix";
import { AUTOMIX_ARM_LEAD_MS } from "@shared/constants/playback";
import { seedResolvedMotionCache } from "@/components/player/FullPlayer/shared/PlayerCover.vue";

/** 预载结果 */
export interface NextTrackPreloadResult {
  trackId: string;
  /** 已就绪的原生槽位标识，缺省表示仅解析或缓存了音源 */
  preparedId?: string;
  /** 仅在 AutoMix 就绪时存在，使用当前曲的展示时间轴 */
  autoMixStartMs?: number;
  /** 高克制策略判定的实际过渡模式（例如同专辑连播强制 gapless） */
  resolvedMode?: "automix" | "automix-pro" | "crossfade" | "gapless";
  source: ResolvedTrackSource | null;
  contextKey: string;
}

let currentToken = 0;
let nativePreloadId: string | null = null;
let preloadAbort: AbortController | null = null;
let cachedResult: NextTrackPreloadResult | null = null;
let currentContextKey: string | null = null;
let pendingCover: HTMLImageElement | null = null;
let transitionPreparedId: string | null = null;
let stopContextWatch: (() => void) | null = null;
let stopAutoMixComponents: (() => void) | null = null;

const UNSUITED_AUTOMIX_GENRE_RE =
  /\b(rock|metal|punk|grunge|jazz|bebop|swing|classical|symphony|concerto|sonata|opera|chamber|orchestra|acoustic|unplugged)\b|摇滚|重金属|朋克|爵士|古典|交响|协奏|奏鸣|室内乐|不插电|纯音乐/i;
/** 歌名与专辑名只识别明确的现场/不插电标注，避免误杀含 rock/live/swing 等常见词的流行或电子曲目 */
const EXPLICIT_LIVE_TITLE_RE =
  /[([（【][^)\]）】]*\b(live|unplugged|acoustic|orchestra|symphony)\b[^)\]）】]*[)\]）】]|\b(live\s+at|live\s+in|live\s+version|unplugged)\b|现场版|演唱会|不插电|交响乐团|纯音乐/i;

/**
 * 评估 AutoMix 场景是否应高克制回退：整张专辑顺序连播保原味无缝，或摇滚/爵士/古典等曲风改用短平滑淡化
 * @param currentTrack - 当前曲目
 * @param nextTrack - 下一曲候选
 * @returns 高克制回退的过渡模式与偏好，允许常规 AutoMix 时返回 `"automix"`
 */
const resolveRestrainedTransition = (
  currentTrack: Track | null | undefined,
  nextTrack: Track,
): { mode: "automix" | "crossfade" | "gapless"; preference?: "conservative" } => {
  const status = useStatusStore();
  const media = useMediaStore();
  if (status.shuffleMode !== "on" && currentTrack) {
    const sameAlbumId =
      Boolean(currentTrack.album?.id && nextTrack.album?.id) &&
      currentTrack.album?.id === nextTrack.album?.id;
    const sameAlbumName =
      Boolean(currentTrack.album?.name?.trim() && nextTrack.album?.name?.trim()) &&
      currentTrack.album?.name?.trim().toLowerCase() ===
        nextTrack.album?.name?.trim().toLowerCase();
    const isAlbumOrigin = media.playbackContext?.originType === "album";
    const isSequentialTrack =
      currentTrack.track != null &&
      nextTrack.track != null &&
      (nextTrack.track === currentTrack.track + 1 ||
        ((currentTrack.disc ?? 1) + 1 === (nextTrack.disc ?? 1) && nextTrack.track === 1));
    if (sameAlbumId || (sameAlbumName && (isAlbumOrigin || isSequentialTrack))) {
      return { mode: "gapless" };
    }
  }
  const genreText = [currentTrack?.genre, nextTrack.genre].filter(Boolean).join(" ");
  const titleText = [
    currentTrack?.title,
    nextTrack.title,
    currentTrack?.album?.name,
    nextTrack.album?.name,
  ]
    .filter(Boolean)
    .join(" ");
  if (UNSUITED_AUTOMIX_GENRE_RE.test(genreText) || EXPLICIT_LIVE_TITLE_RE.test(titleText)) {
    return { mode: "crossfade", preference: "conservative" };
  }
  return { mode: "automix" };
};

/**
 * 拼装上下文指纹，用于去重与作废
 * @param track - 下一曲候选及其本地文件或 CUE 信息
 * @returns 包含音源、音质和解析环境的上下文指纹
 */
const buildContextKey = (track: Track): string => {
  const settings = useSettingsStore();
  const streaming = useStreamingStore();
  const plugins = usePluginsStore();
  const status = useStatusStore();

  const parts = [
    track.id,
    track.source,
    track.serverId ?? "",
    track.originalId ?? "",
    track.serverRevision ?? "",
    track.path ?? "",
    track.cueAudioPath ?? "",
    track.cueStartMs ?? "",
    track.cueEndMs ?? "",
    settings.player.songLevel,
    settings.player.transitionMode,
    settings.player.transitionPreference,
    ...(settings.player.transitionMode === "automix"
      ? [isAutoMixReady(), status.speed, status.pitch, status.currentTrack?.id, status.shuffleMode]
      : settings.player.transitionMode === "automix-pro"
        ? [
            settings.player.automixProPreset,
            settings.player.automixProUseModels,
            status.speed,
            status.pitch,
            status.currentTrack?.id,
            status.shuffleMode,
          ]
        : []),
    settings.player.allowTrialPlay,
    streaming.activeServerId ?? "",
    plugins.list
      .map((plugin) =>
        JSON.stringify([
          plugin.manifest.id,
          plugin.enabled,
          plugin.status.state,
          plugin.status.state === "ready" ? plugin.status.sources : null,
        ]),
      )
      .join(";"),
  ];

  return parts.join("::");
};

/**
 * 提前解码封面图片，仅利用 Chromium 渲染引擎缓存
 * @param url - 要预载的封面地址
 */
const preloadCover = async (url: string): Promise<void> => {
  if (!url) return;
  if (pendingCover) pendingCover.src = "";
  const image = new Image();
  pendingCover = image;
  try {
    image.decoding = "async";
    image.src = url;
    await image.decode();
  } catch {
    // ignore
  } finally {
    if (pendingCover === image) pendingCover = null;
  }
};

/**
 * 作废当前的预载缓存
 */
export const invalidateNextTrackPreload = (): void => {
  currentToken++;
  preloadAbort?.abort();
  preloadAbort = null;
  if (nativePreloadId) void window.api.player.cancelPrepared(nativePreloadId).catch(console.warn);
  nativePreloadId = null;
  cachedResult = null;
  currentContextKey = null;
  if (pendingCover) {
    pendingCover.src = "";
    pendingCover = null;
  }
  invalidatePreloadedLyric();
};

/**
 * 消费预载结果
 * @param track - 正在切入播放的目标歌曲
 * @returns 匹配的预载结果，未命中或已作废则返回 null
 */
export const consumePreloadedTrack = (track: Track): NextTrackPreloadResult | null => {
  if (!useSettingsStore().player.preloadNextTrack) {
    invalidateNextTrackPreload();
    return null;
  }
  const currentKey = buildContextKey(track);
  if (!cachedResult) {
    invalidateNextTrackPreload();
    return null;
  }
  if (cachedResult.trackId !== track.id) {
    invalidateNextTrackPreload();
    return null;
  }
  const refreshAt = cachedResult.source?.refreshAt;
  if (cachedResult.contextKey !== currentKey || (refreshAt != null && refreshAt <= Date.now())) {
    // 上下文已改变（如切换了音质），当前缓存作废
    invalidateNextTrackPreload();
    return null;
  }
  const result = cachedResult;
  nativePreloadId = null;
  preloadAbort = null;
  currentToken++;
  cachedResult = null;
  currentContextKey = null;
  return result;
};

/**
 * 查询与候选曲目匹配的原生备用槽位，不改变其所有权
 * @param track - 即将交接的目标曲目
 * @returns 仍有效且原生 PCM 已就绪的预载结果
 */
export const peekPreparedTrack = (track: Track): NextTrackPreloadResult | null => {
  if (!useSettingsStore().player.preloadNextTrack) return null;
  if (cachedResult?.trackId !== track.id || !cachedResult.preparedId) return null;
  return cachedResult.contextKey === buildContextKey(track) ? cachedResult : null;
};

/**
 * 将可交接槽位交给在途过渡，无对拍计划时由调用方安排交叉过渡
 * @param track - 本次交接的目标曲目
 * @param expectedId - 后台通知对应的槽位标识
 * @param positionMs - 当前曲展示时间，用于只在入场前提交变速
 * @returns 已接管的预载结果，迟到通知或槽位失效时返回 null
 */
export const beginPreparedTransition = (
  track: Track,
  expectedId?: string,
  positionMs?: number,
): NextTrackPreloadResult | null => {
  if (transitionPreparedId) return null;
  const prepared = peekPreparedTrack(track);
  if (!prepared?.source || (expectedId && prepared.preparedId !== expectedId)) return null;
  if (
    positionMs != null &&
    prepared.autoMixStartMs != null &&
    positionMs < prepared.autoMixStartMs - AUTOMIX_ARM_LEAD_MS
  )
    return null;
  const result = consumePreloadedTrack(track);
  if (!result?.preparedId) return null;
  transitionPreparedId = result.preparedId;
  return result;
};

/**
 * 释放交接所有权，再按最新设置调度下一曲
 * @param id - 本次交接持有的槽位标识
 * @param rejected - 交接失败时保留的音源缓存，同一上下文不再重建 PCM 重试
 */
export const finishPreparedTransition = (id: string, rejected?: NextTrackPreloadResult): void => {
  if (transitionPreparedId !== id) return;
  transitionPreparedId = null;
  if (rejected) {
    cachedResult = { ...rejected, preparedId: undefined, autoMixStartMs: undefined };
    currentContextKey = rejected.contextKey;
  }
  void window.api.player.cancelPrepared(id).catch(console.warn);
  scheduleNextTrackPreload();
};

/**
 * 调度下一首预载任务
 */
export const scheduleNextTrackPreload = (): void => {
  if (transitionPreparedId) return;
  const settings = useSettingsStore();
  if (!settings.player.preloadNextTrack) {
    invalidateNextTrackPreload();
    return;
  }

  const status = useStatusStore();
  if (status.state === "stopped" || status.state === "idle") {
    invalidateNextTrackPreload();
    return;
  }
  if (status.trackLoading || status.state === "loading") return;
  const currentTrack = status.currentTrack;
  if (!currentTrack || useMediaStore().track?.id !== currentTrack.id) {
    invalidateNextTrackPreload();
    return;
  }
  const candidateResult = getNextTrackCandidate({
    playIndex: status.playIndex,
    queue: queue.queue.value,
    fmMode: status.fmMode,
    skipKeywordsSongs: settings.preset.skipKeywordsSongs,
    skipTrackKeywords: settings.preset.skipTrackKeywords,
    shuffleMode: status.shuffleMode,
  });

  if (!candidateResult) {
    invalidateNextTrackPreload();
    return;
  }

  const candidateTrack = candidateResult.track;
  const isStreaming = candidateTrack.source === "streaming";
  const songCache = settings.system.cache.songCache;
  if (
    candidateTrack.source !== "local" &&
    (!songCache.enabled ||
      (isStreaming && !songCache.cacheStreaming) ||
      (settings.player.transitionMode === "none" && !songCache.cacheStreaming))
  ) {
    invalidateNextTrackPreload();
    return;
  }
  const contextKey = buildContextKey(candidateTrack);
  // 上下文指纹一致且已有缓存，避免重复触发
  if (cachedResult && cachedResult.contextKey === contextKey) {
    preloadLyricForTrack(candidateTrack);
    return;
  }

  // 避免在异步生成过程中重复调度同一 contextKey
  if (currentContextKey === contextKey && !cachedResult) {
    preloadLyricForTrack(candidateTrack);
    return;
  }

  invalidateNextTrackPreload();
  preloadLyricForTrack(candidateTrack);
  const token = ++currentToken;
  const id = crypto.randomUUID();
  const abort = new AbortController();
  preloadAbort = abort;
  nativePreloadId = id;
  currentContextKey = contextKey;
  cachedResult = null;

  void (async () => {
    try {
      if (candidateTrack.cover) {
        void preloadCover(candidateTrack.cover);
      }
      // 音源预拉取
      let source = await resolveTrackSource(candidateTrack, {
        silent: true,
      });
      if (token !== currentToken) return;
      if (!source) {
        invalidateNextTrackPreload();
        return;
      }
      if (source.cacheRequest) {
        const cachedPath = await source.cacheRequest(id, abort.signal);
        if (token !== currentToken) return;
        if (cachedPath) source = { source: cachedPath, fromCache: true, provider: "cache" };
      }
      let preparedId: string | undefined;
      let autoMixStartMs: number | undefined;
      let resolvedMode: "automix" | "automix-pro" | "crossfade" | "gapless" | undefined;
      if (source.provider === "local" || source.provider === "download" || source.fromCache) {
        const isPro = settings.player.transitionMode === "automix-pro";
        const isAutoMixKind = settings.player.transitionMode === "automix" || isPro;
        const effectiveAutoMix = isAutoMixKind
          ? resolveRestrainedTransition(status.currentTrack, candidateTrack)
          : null;
        resolvedMode =
          effectiveAutoMix?.mode === "automix" && isPro ? "automix-pro" : effectiveAutoMix?.mode;
        const effectivePreference =
          effectiveAutoMix?.preference ??
          (settings.player.transitionMode !== "none"
            ? settings.player.transitionPreference
            : undefined);
        const { cueStartMs, cueEndMs } = candidateTrack;
        const effectiveOptions = isAutoMixKind
          ? effectiveAutoMix!.mode === "gapless"
            ? { mode: "gapless" as const, endMs: cueEndMs }
            : effectiveAutoMix!.mode === "crossfade"
              ? { mode: "crossfade" as const, endMs: cueEndMs }
              : isPro
                ? {
                    mode: "automix-pro" as const,
                    endMs: cueEndMs,
                    proPreset: settings.player.automixProPreset,
                    proUseModels: settings.player.automixProUseModels,
                  }
                : { mode: "automix" as const, endMs: cueEndMs }
          : settings.player.transitionMode === "none"
            ? { mode: "gapless" as const, endMs: cueEndMs }
            : cueEndMs != null
              ? { mode: settings.player.transitionMode, endMs: cueEndMs }
              : undefined;
        const result = await window.api.player.prepareNext(
          id,
          source.source,
          cueStartMs,
          effectiveAutoMix?.mode === "gapless" ? undefined : effectivePreference,
          effectiveOptions,
        );
        if (token !== currentToken) return;
        if (result.ready) preparedId = id;
        autoMixStartMs = result.autoMixStartMs;
      }
      if (!preparedId) {
        await window.api.player.cancelPrepared(id);
        if (token !== currentToken) return;
        nativePreloadId = null;
      }
      cachedResult = {
        trackId: candidateTrack.id,
        source,
        contextKey,
        preparedId,
        autoMixStartMs,
        resolvedMode,
      };
    } catch (err) {
      if (token !== currentToken) return;
      console.warn("[player:preload] 下一曲预载失败", {
        trackId: candidateTrack.id,
        title: candidateTrack.title,
        error: err,
      });
      invalidateNextTrackPreload();
    }
  })();
};

let motionPreloadToken = 0;
let lastMotionPreloadKey = "";

/**
 * 在播放当前歌曲期间始终静默预加载下一首动态封面（默认强制开启，无开关）
 */
const scheduleNextTrackMotionCoverPreload = (): void => {
  const settings = useSettingsStore();
  const status = useStatusStore();
  const source = settings.player.motionCoverSource;
  if (
    source === "off" ||
    status.state === "stopped" ||
    status.state === "idle" ||
    status.trackLoading
  ) {
    return;
  }
  const candidateResult = getNextTrackCandidate({
    playIndex: status.playIndex,
    queue: queue.queue.value,
    fmMode: status.fmMode,
    skipKeywordsSongs: settings.preset.skipKeywordsSongs,
    skipTrackKeywords: settings.preset.skipTrackKeywords,
    shuffleMode: status.shuffleMode,
  });
  const nextTrack = candidateResult?.track;
  if (!nextTrack?.title || !nextTrack.artists?.length) return;
  const isPortraitWindow =
    typeof window !== "undefined" &&
    window.innerHeight > 0 &&
    window.innerWidth / window.innerHeight < 0.85;
  const variant =
    isPortraitWindow && settings.player.portraitImmersiveCover !== "off" ? "tall" : "square";
  const key = `${source}:${variant}:${nextTrack.source}:${nextTrack.serverId ?? ""}:${nextTrack.id}`;
  if (key === lastMotionPreloadKey) return;
  lastMotionPreloadKey = key;
  const token = ++motionPreloadToken;
  void window.api?.motionCover
    ?.preload(toRaw(nextTrack), source, variant)
    .then((result) => {
      if (token !== motionPreloadToken || !result) return;
      seedResolvedMotionCache(source, variant, nextTrack, result);
    })
    .catch(() => {});
};

/** 安装预载上下文监听 */
export const installNextTrackPreloadWatchers = (): void => {
  if (stopContextWatch) return;
  const settings = useSettingsStore();
  if (
    settings.player.transitionMode === "automix" ||
    settings.player.transitionMode === "automix-pro"
  )
    stopAutoMixComponents = connectAutoMixComponents();
  const status = useStatusStore();
  const streaming = useStreamingStore();
  const plugins = usePluginsStore();
  stopContextWatch = watch(
    () => [
      settings.player.preloadNextTrack,
      settings.player.motionCoverSource,
      settings.player.portraitImmersiveCover,
      settings.player.transitionMode,
      settings.player.automixProPreset,
      settings.player.automixProUseModels,
      settings.player.transitionPreference,
      ...(settings.player.transitionMode === "automix"
        ? [isAutoMixReady(), status.speed, status.pitch]
        : settings.player.transitionMode === "automix-pro"
          ? [status.speed, status.pitch]
          : []),
      settings.system.cache.songCache.enabled,
      settings.system.cache.songCache.cacheStreaming,
      settings.player.songLevel,
      settings.player.allowTrialPlay,
      status.playIndex,
      status.state,
      status.trackLoading,
      status.fmMode,
      status.shuffleMode,
      settings.preset.skipKeywordsSongs,
      settings.preset.skipTrackKeywords.join(","),
      queue.queue.value,
      streaming.activeServerId,
      settings.lyric.lyricSourcePreference,
      settings.lyric.lyricSourceOrder.join(","),
      settings.lyric.lyricFormatOrder.join(","),
      settings.lyric.smartPreferOnline,
      settings.lyric.preferPluginLyric,
      settings.system.lyric.enableOnlineTTMLLyric,
      settings.system.localLyric.enableLocalLyricOverride,
      settings.system.localLyric.repoDirs.join(","),
      plugins.list
        .map((plugin) =>
          JSON.stringify([
            plugin.manifest.id,
            plugin.enabled,
            plugin.status.state,
            plugin.status.state === "ready" ? plugin.status.sources : null,
          ]),
        )
        .join(";"),
    ],
    () => {
      if (
        settings.player.transitionMode === "automix" ||
        settings.player.transitionMode === "automix-pro"
      ) {
        stopAutoMixComponents ??= connectAutoMixComponents();
      } else {
        stopAutoMixComponents?.();
        stopAutoMixComponents = null;
      }
      scheduleNextTrackPreload();
      scheduleNextTrackMotionCoverPreload();
    },
    { flush: "post" },
  );
};

/** 清理预载上下文监听 */
export const disposeNextTrackPreload = (): void => {
  stopContextWatch?.();
  stopContextWatch = null;
  stopAutoMixComponents?.();
  stopAutoMixComponents = null;
  invalidateNextTrackPreload();
};
