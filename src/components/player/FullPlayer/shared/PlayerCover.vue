<script lang="ts">
import type { MotionCoverResult, MotionCoverSource, Track } from "@shared/types/player";

const hdCache = shallowRef<{ id: string; data: string } | null>(null);
const MAX_RESOLVED_MOTION_CACHE = 48;
const resolvedMotionCache = new Map<string, MotionCoverResult>();

/** 写入有界动态封面解析结果缓存（仅缓存命中结果） */
const setResolvedMotionCache = (key: string, result: MotionCoverResult): void => {
  if (resolvedMotionCache.has(key)) resolvedMotionCache.delete(key);
  resolvedMotionCache.set(key, result);
  if (resolvedMotionCache.size > MAX_RESOLVED_MOTION_CACHE) {
    const oldest = resolvedMotionCache.keys().next().value;
    if (oldest) resolvedMotionCache.delete(oldest);
  }
};

/**
 * 供后台预载器注入下一首动态封面缓存结果，切歌瞬间实现零等待秒开
 * @param source - 动态封面源模式
 * @param variant - 画幅变体
 * @param track - 目标曲目
 * @param result - 已下载/解析的动态封面结果
 */
export const seedResolvedMotionCache = (
  source: MotionCoverSource,
  variant: "square" | "tall",
  track: Track,
  result: MotionCoverResult,
): void => {
  const key = `${source}:${variant}:${track.source}:${track.serverId ?? ""}:${track.id}`;
  setResolvedMotionCache(key, result);
};
</script>

<script setup lang="ts">
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { useAlbumCoversStore } from "@/stores/albumCovers";
import {
  buildMotionTrackKey,
  clearMotionCoverFirstFrame,
  syncMotionCoverFirstFrame,
} from "@/composables/useMotionCoverFirstFrame";
import type { MotionCoverVariant } from "@shared/types/player";
import MotionCoverAmbient from "./MotionCoverAmbient.vue";

const props = withDefaults(
  defineProps<{ motionVariant?: MotionCoverVariant; ambient?: boolean; active?: boolean }>(),
  { active: true },
);
const emit = defineEmits<{
  /** 当前动态封面视频是否已就绪并实际展示 */
  "motion-ready": [ready: boolean];
  /** 当前激活可采样的动态封面视频元素（供边缘渐进模糊层实时同步） */
  "motion-video": [video: HTMLVideoElement | undefined];
  /** 当前展示封面（静态图或激活动态视频）的实际宽高比（width / height） */
  "media-aspect": [aspect: number];
}>();
const media = useMediaStore();
const status = useStatusStore();
const settings = useSettingsStore();
const albumCovers = useAlbumCoversStore();

/** 加载中的歌曲使用队列当前项作为封面兜底 */
const displayTrack = computed(() => media.track ?? status.currentTrack);

const coverSrc = computed(() =>
  displayTrack.value?.source === "local" && hdCache.value?.id === displayTrack.value.id
    ? hdCache.value.data
    : displayTrack.value?.coverOriginal || displayTrack.value?.cover,
);

watchEffect(async () => {
  const id = displayTrack.value?.id;
  if (!status.isPlayerExpanded || status.trackLoading || !id) return;
  if (displayTrack.value?.source !== "local" || hdCache.value?.id === id) return;
  const r = await window.api.player.getCoverRaw();
  if (
    displayTrack.value?.source !== "local" ||
    displayTrack.value.id !== id ||
    !r.success ||
    !r.data
  )
    return;
  hdCache.value = { id, data: r.data };
});

let layerId = 0;

const createLayer = () => ({
  id: ++layerId,
  src: coverSrc.value,
  fallback: displayTrack.value?.cover,
});

const layers = shallowRef([createLayer()]);
/** 静态封面的实际宽高比（默认 1:1，解码完成后更新） */
const stillAspect = ref(1);
/** 动态封面视频的实际宽高比（0 表示尚未读取有效尺寸） */
const videoAspect = ref(0);

/**
 * 读取已解码静态封面的固有宽高比，供沉浸布局按真实比例构图
 * @param image - 已完成解码的封面图像元素
 */
const onStillReady = (image: HTMLImageElement): void => {
  if (image.naturalWidth > 0 && image.naturalHeight > 0) {
    stillAspect.value = image.naturalWidth / image.naturalHeight;
  }
};

/**
 * 同步动态封面视频固有宽高比（支持元数据就绪与尺寸变更事件）
 * @param video - 当前视频元素
 */
const syncVideoAspect = (video: HTMLVideoElement | undefined): void => {
  if (video && video.videoWidth > 0 && video.videoHeight > 0) {
    videoAspect.value = video.videoWidth / video.videoHeight;
  }
};

// 新图解码后才淡入，淡入结束前底层旧图保持不动，最多两层
watch([coverSrc, () => displayTrack.value?.cover], async () => {
  stillAspect.value = 1;
  const layer = createLayer();
  const decodes = [layer.src, layer.fallback].filter(Boolean).map((src) => {
    const image = new Image();
    image.src = src!;
    return image.decode();
  });
  await Promise.any(decodes).catch(() => {});
  if (layer.id === layerId) layers.value = [layers.value[0], layer];
});

const MOTION_CROSSFADE_MS = 620;
const PENDING_HOLD_MS = 1800;

interface MotionLayer {
  id: number;
  key: string;
  src: string;
  variant: MotionCoverVariant;
  replay: boolean;
  /** 首帧是否已加载完成（一旦就绪保持 true，避免 NCM 再放送暂停误触发沉浸退出） */
  ready: boolean;
  /** NCM 播放完毕后暂隐 2 秒再重播的临时标记 */
  hiddenForReplay: boolean;
}

let motionLayerId = 0;
let isUnmounting = false;
const motionLayers = shallowRef<MotionLayer[]>([]);
const coverRef = ref<HTMLDivElement>();
const videoElements = new Map<number, HTMLVideoElement>();
/** 记录视频元素映射表变更版本，确保 ambientVideo 始终响应式同步最新 DOM 实例 */
const videoElementsVersion = ref(0);
let holdTimer: ReturnType<typeof setTimeout> | null = null;
let pruneTimer: ReturnType<typeof setTimeout> | null = null;
let stallWatchTimer: ReturnType<typeof setInterval> | null = null;
let lastWatchedId = -1;
let lastWatchedTime = -1;
let stalledTicks = 0;

/** 停止动态封面卡顿看门狗 */
const stopStallWatchdog = (): void => {
  if (stallWatchTimer) {
    clearInterval(stallWatchTimer);
    stallWatchTimer = null;
  }
  lastWatchedId = -1;
  lastWatchedTime = -1;
  stalledTicks = 0;
};

/**
 * 尝试唤醒发生解码/缓冲停滞的动态封面视频（如 fMP4 分片交界处卡帧）
 * @param id - 视频层 ID
 */
const recoverStalledVideo = (id: number): void => {
  const layer = motionLayers.value.find((item) => item.id === id);
  const video = videoElements.get(id);
  if (!layer || !video || layer.hiddenForReplay) return;
  if (
    !props.active ||
    !status.isPlaying ||
    visibility.value !== "visible" ||
    !focused.value ||
    !status.isPlayerExpanded
  ) {
    return;
  }
  const dur = Number.isFinite(video.duration) ? video.duration : 0;
  if (dur > 0.4 && video.currentTime >= dur - 0.12 && !layer.replay) {
    video.currentTime = 0;
  } else if (dur > 0.6 && video.readyState >= 2) {
    video.currentTime = Math.min(dur - 0.08, video.currentTime + 0.05);
  }
  void video.play().catch(() => {});
};

/** 清理待机保持定时器 */
const clearHoldTimer = (): void => {
  if (holdTimer) {
    clearTimeout(holdTimer);
    holdTimer = null;
  }
};

/** 清理旧视频退场定时器 */
const clearPruneTimer = (): void => {
  if (pruneTimer) {
    clearTimeout(pruneTimer);
    pruneTimer = null;
  }
};

/**
 * 维护各视频层 DOM 引用，供播放同步与光晕采样使用
 * @param id - 视频层 ID
 * @param el - 已挂载的 video 元素或 null
 */
const setVideoRef = (id: number, el: HTMLVideoElement | null): void => {
  if (el) {
    if (videoElements.get(id) !== el) {
      videoElements.set(id, el);
      videoElementsVersion.value += 1;
    }
    if (el.videoWidth > 0 && el.videoHeight > 0) syncVideoAspect(el);
    if (el.readyState >= 2) onVideoLoadedData(id);
  } else if (videoElements.delete(id)) {
    videoElementsVersion.value += 1;
  }
};

/** 当前最上层可展示动态封面的视频元素 */
const ambientVideo = computed(() => {
  void videoElementsVersion.value;
  const active = [...motionLayers.value]
    .reverse()
    .find((layer) => layer.ready && !layer.hiddenForReplay);
  return active ? videoElements.get(active.id) : undefined;
});

/** 当前环境光采样是否处于激活状态 */
const ambientActive = computed(
  () =>
    props.active &&
    status.isPlaying &&
    visibility.value === "visible" &&
    focused.value &&
    motionLayers.value.some((layer) => layer.ready && !layer.hiddenForReplay),
);

const motionActive = computed(
  () => status.isPlayerExpanded && motionLayers.value.some((layer) => layer.ready),
);
watch(
  motionActive,
  (ready) => {
    emit("motion-ready", ready);
  },
  { immediate: true },
);
watch(
  ambientVideo,
  (video) => {
    emit("motion-video", video);
    if (video) {
      syncVideoAspect(video);
      const activeLayer = [...motionLayers.value]
        .reverse()
        .find((layer) => layer.ready && !layer.hiddenForReplay);
      if (activeLayer && videoElements.get(activeLayer.id) === video) {
        syncMotionCoverFirstFrame(displayTrack.value, activeLayer.src, video);
      }
    } else {
      videoAspect.value = 0;
    }
  },
  { immediate: true },
);

/** 当前生效封面媒体的真实宽高比（优先采用已就绪动态视频尺寸，否则回落静态图） */
const activeMediaAspect = computed(() =>
  motionActive.value && videoAspect.value > 0 ? videoAspect.value : stillAspect.value,
);

watch(
  activeMediaAspect,
  (aspect) => {
    emit("media-aspect", aspect);
  },
  { immediate: true },
);
const motionKey = computed(() => {
  const track = displayTrack.value;
  return `${settings.player.motionCoverSource}:${props.motionVariant ?? "square"}:${track?.source}:${track?.serverId ?? ""}:${track?.id}`;
});

/** 查找同曲目在另一画幅变体下已缓存的动态封面，确保横竖屏切换零空白无缝衔接 */
const findCachedMotion = (
  source: string,
  preferredVariant: MotionCoverVariant,
  track: NonNullable<typeof displayTrack.value>,
): { key: string; result: MotionCoverResult; isFallbackVariant: boolean } | null => {
  const trackSuffix = `${track.source}:${track.serverId ?? ""}:${track.id}`;
  const exactKey = `${source}:${preferredVariant}:${trackSuffix}`;
  const exact = resolvedMotionCache.get(exactKey);
  if (exact) {
    resolvedMotionCache.delete(exactKey);
    resolvedMotionCache.set(exactKey, exact);
    return { key: exactKey, result: exact, isFallbackVariant: false };
  }
  const altVariant: MotionCoverVariant = preferredVariant === "tall" ? "square" : "tall";
  const altKey = `${source}:${altVariant}:${trackSuffix}`;
  const alt = resolvedMotionCache.get(altKey);
  if (alt) {
    return { key: exactKey, result: alt, isFallbackVariant: true };
  }
  return null;
};

const visibility = useDocumentVisibility();
const focused = useWindowFocus();
const { start: startReplay, stop: stopReplay } = useTimeoutFn(
  () => {
    const active = motionLayers.value[motionLayers.value.length - 1];
    if (!active) return;
    const video = videoElements.get(active.id);
    if (!video) return;
    video.currentTime = 0;
    motionLayers.value = motionLayers.value.map((layer) =>
      layer.id === active.id ? { ...layer, hiddenForReplay: false } : layer,
    );
    if (
      status.isPlaying &&
      visibility.value === "visible" &&
      focused.value &&
      status.isPlayerExpanded
    ) {
      void video.play().catch(() => {});
    }
  },
  2000,
  { immediate: false },
);

watch(
  [
    motionKey,
    () => status.isPlayerExpanded,
    () => status.trackLoading,
    () => albumCovers.isStaticCoverSelected(displayTrack.value),
  ],
  async ([key, expanded, trackLoading, staticCoverSelected], _previous, onCleanup) => {
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
      clearHoldTimer();
    });
    clearHoldTimer();

    const track = displayTrack.value;
    const source = settings.player.motionCoverSource;
    const preferredVariant = props.motionVariant ?? "square";
    if (!expanded || source === "off" || !track?.id || staticCoverSelected) {
      clearPruneTimer();
      stopReplay();
      motionLayers.value = [];
      clearMotionCoverFirstFrame(buildMotionTrackKey(track));
      return;
    }

    const latest = motionLayers.value[motionLayers.value.length - 1];
    if (latest?.key === key) return;

    clearPruneTimer();
    stopReplay();

    // 命中前端已解析缓存（含同曲目跨横竖屏变体缓存）时直接秒加载
    const cachedMatch = findCachedMotion(source, preferredVariant, track);
    const prevReady = [...motionLayers.value].reverse().find((layer) => layer.ready);
    if (cachedMatch) {
      const { result: cachedResult, isFallbackVariant } = cachedMatch;
      albumCovers.setMotionAvailable(track, true);
      if (
        prevReady &&
        prevReady.src === cachedResult.url &&
        prevReady.variant === cachedResult.variant
      ) {
        motionLayers.value = [{ ...prevReady, key, hiddenForReplay: false }];
      } else {
        const cachedLayer: MotionLayer = {
          id: ++motionLayerId,
          key,
          src: cachedResult.url,
          variant: cachedResult.variant,
          replay:
            source === "ncm" || (source === "amFirst" && !cachedResult.url.startsWith("cache:")),
          ready: false,
          hiddenForReplay: false,
        };
        motionLayers.value = prevReady ? [prevReady, cachedLayer] : [cachedLayer];
      }
      if (!isFallbackVariant) return;
      // 命中跨方向兜底缓存时后台继续拉取当前方向首选视频，保持已有兜底层直至首选帧就绪
      if (trackLoading) return;
      const upgraded = await window.api.motionCover
        .resolve(toRaw(track), source, preferredVariant)
        .catch(() => null);
      if (cancelled || !upgraded) return;
      setResolvedMotionCache(key, upgraded);
      if (upgraded.url === cachedResult.url && upgraded.variant === cachedResult.variant) return;
      const currentReady = [...motionLayers.value].reverse().find((layer) => layer.ready);
      const keepLayer = currentReady ?? motionLayers.value[motionLayers.value.length - 1];
      const upgradedLayer: MotionLayer = {
        id: ++motionLayerId,
        key,
        src: upgraded.url,
        variant: upgraded.variant,
        replay: source === "ncm" || (source === "amFirst" && !upgraded.url.startsWith("cache:")),
        ready: false,
        hiddenForReplay: false,
      };
      motionLayers.value = keepLayer ? [keepLayer, upgradedLayer] : [upgradedLayer];
      return;
    }

    // 切歌过渡期间最多保留 1 个已就绪的旧视频层，保证沉浸->沉浸不断档、沉浸->非沉浸直接淡出
    motionLayers.value = prevReady ? [{ ...prevReady, hiddenForReplay: false }] : [];

    if (prevReady) {
      holdTimer = setTimeout(() => {
        if (!cancelled && motionLayers.value.every((layer) => layer.key !== key)) {
          motionLayers.value = [];
        }
      }, PENDING_HOLD_MS);
    }

    if (trackLoading) return;

    let result = await window.api.motionCover
      .resolve(toRaw(track), source, preferredVariant)
      .catch((error) => {
        console.warn("[PlayerCover] resolve motion cover failed:", error);
        return null;
      });
    if (cancelled) return;
    if (!result) {
      // 横/竖屏首选画幅无结果或暂未命中时，自动尝试另一画幅兜底，避免仅单向可播
      const fallbackVariant: MotionCoverVariant = preferredVariant === "tall" ? "square" : "tall";
      result = await window.api.motionCover
        .resolve(toRaw(track), source, fallbackVariant)
        .catch(() => null);
      if (cancelled) return;
    }
    clearHoldTimer();

    if (!result) {
      albumCovers.setMotionAvailable(track, false);
      motionLayers.value = [];
      clearMotionCoverFirstFrame(buildMotionTrackKey(track));
      return;
    }
    albumCovers.setMotionAvailable(track, true);

    setResolvedMotionCache(key, result);

    if (prevReady && prevReady.src === result.url && prevReady.variant === result.variant) {
      // 同专辑共用同一动态封面视频时原位继承，避免重加载闪烁
      motionLayers.value = [{ ...prevReady, key, hiddenForReplay: false }];
      return;
    }

    const nextLayer: MotionLayer = {
      id: ++motionLayerId,
      key,
      src: result.url,
      variant: result.variant,
      // AM / QM 缓存视频无缝循环；NCM 保留两秒静态封面后的再放送
      replay: source === "ncm" || (source === "amFirst" && !result.url.startsWith("cache:")),
      ready: false,
      hiddenForReplay: false,
    };
    motionLayers.value = prevReady ? [prevReady, nextLayer] : [nextLayer];
  },
  { immediate: true },
);

// 首帧就绪后激活新视频层，捕获首帧供流体背景采样，并在交叉淡入结束后清理旧层
const onVideoLoadedData = (id: number): void => {
  const video = videoElements.get(id);
  if (video && ambientVideo.value === video) {
    syncVideoAspect(video);
  }
  const target = motionLayers.value.find((layer) => layer.id === id);
  if (!target || target.ready) return;
  syncVideoAspect(video);
  syncMotionCoverFirstFrame(displayTrack.value, target.src, video);
  motionLayers.value = motionLayers.value.map((layer) =>
    layer.id === id ? { ...layer, ready: true } : layer,
  );
  if (
    video &&
    props.active &&
    status.isPlaying &&
    visibility.value === "visible" &&
    focused.value &&
    status.isPlayerExpanded
  ) {
    void video.play().catch(() => {});
  }
  if (motionLayers.value.length > 1) {
    clearPruneTimer();
    const delay = settings.reducedMotion ? 0 : MOTION_CROSSFADE_MS;
    pruneTimer = setTimeout(() => {
      motionLayers.value = motionLayers.value.filter((layer) => layer.id === id);
    }, delay);
  }
};

/** 视频解码失败时清理前端缓存条目并移出视频层（卸载清理触发的空源错误直接忽略） */
const onVideoError = (id: number, key: string): void => {
  if (isUnmounting) return;
  const video = videoElements.get(id);
  if (!video || !video.getAttribute("src")) return;
  resolvedMotionCache.delete(key);
  motionLayers.value = motionLayers.value.filter((layer) => layer.id !== id);
  if (!motionLayers.value.some((layer) => layer.ready)) {
    clearMotionCoverFirstFrame(buildMotionTrackKey(displayTrack.value));
  }
};

// 一处协调各视频层播放、失焦/隐藏暂停与再放送，收起/卸载时不会留第二套定时器
watch(
  [
    motionLayers,
    () => props.active,
    () => status.isPlaying,
    visibility,
    focused,
    () => status.isPlayerExpanded,
  ],
  ([layersSnapshot, active, playing, visible, isFocused, expanded]) => {
    stopReplay();
    const shouldPlay = active && playing && visible === "visible" && isFocused && expanded;
    for (const layer of layersSnapshot) {
      const video = videoElements.get(layer.id);
      if (!video) continue;
      if (!video.getAttribute("src") && layer.src) {
        video.src = layer.src;
      }
      if (video.readyState >= 2 && !layer.ready) onVideoLoadedData(layer.id);
      else if (shouldPlay && video.readyState === 0) video.load();
      if (!shouldPlay || layer.hiddenForReplay) video.pause();
      else void video.play().catch(() => {});
    }
    const latest = layersSnapshot[layersSnapshot.length - 1];
    if (shouldPlay && latest?.hiddenForReplay) startReplay();

    stopStallWatchdog();
    if (shouldPlay && latest && latest.ready && !latest.hiddenForReplay) {
      lastWatchedId = latest.id;
      lastWatchedTime = videoElements.get(latest.id)?.currentTime ?? -1;
      stalledTicks = 0;
      stallWatchTimer = setInterval(() => {
        const current = motionLayers.value[motionLayers.value.length - 1];
        if (!current || !current.ready || current.hiddenForReplay) return;
        const video = videoElements.get(current.id);
        if (!video) return;
        const nowTime = video.currentTime;
        if (current.id !== lastWatchedId || Math.abs(nowTime - lastWatchedTime) > 0.02) {
          lastWatchedId = current.id;
          lastWatchedTime = nowTime;
          stalledTicks = 0;
          return;
        }
        stalledTicks += 1;
        if (stalledTicks === 2) {
          recoverStalledVideo(current.id);
        } else if (stalledTicks >= 4) {
          // 连续停滞超过 ~4.8 秒时温和重载并从当前进度续播，避免永久定格
          stalledTicks = 0;
          const resumeAt =
            Number.isFinite(video.duration) && nowTime < video.duration - 0.25 ? nowTime : 0;
          video.load();
          if (resumeAt > 0.05) {
            try {
              video.currentTime = resumeAt;
            } catch {
              // 首帧未就绪时由 0 开始播放
            }
          }
          void video.play().catch(() => {});
        }
      }, 1200);
    }
  },
  { immediate: true, flush: "post" },
);

const onVideoEnded = (id: number): void => {
  const active = motionLayers.value[motionLayers.value.length - 1];
  if (!active || active.id !== id || !active.replay) return;
  motionLayers.value = motionLayers.value.map((layer) =>
    layer.id === id ? { ...layer, hiddenForReplay: true } : layer,
  );
};

/**
 * 移除后立即释放解码器与缓冲，不等 GC；清理前标记忽略错误事件防止误删有效缓存
 * @param el - 离场的视频元素
 */
const releaseVideo = (el: Element): void => {
  const video = el as HTMLVideoElement;
  video.pause();
  video.removeAttribute("src");
  video.load();
};

// 切换布局时组件直接卸载，不经过离场过渡
onBeforeUnmount(() => {
  isUnmounting = true;
  stopStallWatchdog();
  clearHoldTimer();
  clearPruneTimer();
  stopReplay();
  for (const video of videoElements.values()) {
    releaseVideo(video);
  }
  videoElements.clear();
});

defineExpose({
  /**
   * 获取当前已就绪并处于可见态的动态封面视频元素，供低开销边缘渐进模糊画布采样
   * @returns 当前激活的视频元素或 undefined
   */
  getActiveVideo: (): HTMLVideoElement | undefined => ambientVideo.value,
});
</script>

<template>
  <!-- 外观由布局决定，这里只负责高清封面加载与共享过渡标记 -->
  <div
    ref="coverRef"
    data-player-cover="full"
    :data-motion-ready="motionActive ? '' : undefined"
    class="relative overflow-hidden shrink-0"
  >
    <MotionCoverAmbient
      v-if="props.ambient && motionActive"
      :video="ambientVideo"
      :container="coverRef"
      :active="ambientActive"
      class="motion-cover-ambient"
    />
    <!-- 切歌交叉淡入 -->
    <TransitionGroup
      :css="!settings.reducedMotion"
      :enter-active-class="
        status.transitioning
          ? 'transition-[opacity,transform,filter] duration-750 ease-[cubic-bezier(0.22,1,0.36,1)]'
          : 'transition-opacity duration-500 ease-linear'
      "
      :enter-from-class="status.transitioning ? 'opacity-0 scale-105' : 'opacity-0'"
      :leave-active-class="
        status.transitioning
          ? 'transition-[opacity,transform,filter] duration-750 ease-[cubic-bezier(0.22,1,0.36,1)]'
          : ''
      "
      :leave-to-class="status.transitioning ? 'opacity-0 scale-95 blur-[6px]' : ''"
      @after-enter="layers = layers.slice(-1)"
    >
      <DetailCover
        v-for="layer in layers"
        :key="layer.id"
        :src="layer.src"
        :fallback="layer.fallback"
        class="player-cover-still absolute! inset-0 size-full"
        @ready="onStillReady"
      />
    </TransitionGroup>
    <!-- 动态封面（双层队列实现视频间无缝交叉淡入与向非动态封面同步淡出） -->
    <TransitionGroup
      :css="!settings.reducedMotion"
      leave-active-class="transition-opacity duration-600 ease-out"
      leave-to-class="opacity-0"
      @after-leave="releaseVideo"
    >
      <video
        v-for="(layer, index) in status.isPlayerExpanded ? motionLayers : []"
        :key="layer.id"
        :ref="(el) => setVideoRef(layer.id, el as HTMLVideoElement | null)"
        :src="layer.src"
        :crossorigin="layer.src.startsWith('cache:') ? 'anonymous' : undefined"
        :data-motion-variant="layer.variant"
        autoplay
        preload="auto"
        muted
        :loop="!layer.replay"
        playsinline
        class="player-cover-motion absolute inset-0 size-full transition-opacity duration-600 ease-out"
        :class="[
          index === motionLayers.length - 1 ? 'z-3' : 'z-2',
          'object-cover object-center',
          layer.ready && !layer.hiddenForReplay ? 'opacity-100' : 'opacity-0',
        ]"
        @loadedmetadata="syncVideoAspect(videoElements.get(layer.id))"
        @loadeddata="onVideoLoadedData(layer.id)"
        @canplay="onVideoLoadedData(layer.id)"
        @canplaythrough="onVideoLoadedData(layer.id)"
        @playing="onVideoLoadedData(layer.id)"
        @resize="syncVideoAspect(videoElements.get(layer.id))"
        @stalled="recoverStalledVideo(layer.id)"
        @error="onVideoError(layer.id, layer.key)"
        @ended="onVideoEnded(layer.id)"
      />
    </TransitionGroup>
  </div>
</template>
