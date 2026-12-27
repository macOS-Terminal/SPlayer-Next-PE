<script setup lang="ts">
defineOptions({ name: "MvPlayer" });

import type {
  MvCommentItem,
  MvDetail,
  MvDownloadProgress,
  MvPlatform,
  MvRelatedItem,
  MvSourceUrl,
} from "@shared/types/mv";
import { PLATFORM_SHORT_NAME } from "@shared/types/platform";
import type { DropdownMenuItem } from "@/components/ui/SDropdownMenu.vue";
import {
  cancelMvDownload,
  fetchMvComments,
  fetchMvDetail,
  fetchMvUrl,
  isMvSupportedSource,
  startMvDownload,
} from "@/apis/mv";
import { useStatusStore } from "@/stores/status";
import { useFloatingPlayerBar } from "@/composables/useFloatingPlayerBar";
import { usePortraitMode } from "@/composables/usePortraitMode";
import { useCopyText } from "@/composables/useCopyText";
import { toast } from "@/composables/useToast";
import { navigateToArtist, navigateToMv } from "@/utils/navigate";
import * as player from "@/core/player";
import IconCheck from "~icons/lucide/check";
import IconDownload from "~icons/lucide/download";

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const status = useStatusStore();
const { isFloatingBar } = useFloatingPlayerBar();
const { isPortrait } = usePortraitMode();
const { copy } = useCopyText();

const mvSource = computed<MvPlatform>(() => {
  const raw = String(route.params.source ?? "");
  return isMvSupportedSource(raw) ? raw : "netease";
});
const mvId = computed(() => decodeURIComponent(String(route.params.id ?? "")));
const fallbackTitle = computed(() => String(route.query.title ?? ""));
const fallbackArtist = computed(() => String(route.query.artist ?? ""));
const fallbackCover = computed(() => String(route.query.cover ?? ""));

const detail = shallowRef<MvDetail | null>(null);
const loading = ref(true);
const loadError = ref("");
const activeQualityKey = ref("");
const activeStreamUrl = ref("");
const descExpanded = ref(false);

const comments = shallowRef<MvCommentItem[]>([]);
const commentsTotal = ref(0);
const commentsPage = ref(1);
const commentsHasMore = ref(false);
const commentsLoading = ref(false);

const stageRef = ref<HTMLElement | null>(null);
const videoRef = ref<HTMLVideoElement | null>(null);

const isPlaying = ref(false);
const isBuffering = ref(false);
const videoError = ref("");
const currentTimeMs = ref(0);
const durationMs = ref(0);
const bufferedRatio = ref(0);
const volume = ref(0.85);
const muted = ref(false);
const playbackRate = ref(1);
const loopEnabled = ref(false);
const isFullscreen = ref(false);
const isPip = ref(false);
const controlsVisible = ref(true);
const isDraggingSeek = ref(false);
const hoverRatio = ref<number | null>(null);

const activeDownloadTaskId = ref<string | null>(null);
const downloadProgress = ref<MvDownloadProgress | null>(null);
const lastDownloadedPath = ref<string | null>(null);

let loadToken = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let unsubscribeDownload: (() => void) | null = null;
let pendingSeekSec: number | null = null;
let resumeAfterSwitch = false;

const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

const displayTitle = computed(() => detail.value?.title || fallbackTitle.value || t("mv.title"));
const displayCover = computed(() => detail.value?.cover || fallbackCover.value || undefined);
const platformLabel = computed(() => PLATFORM_SHORT_NAME[mvSource.value] ?? mvSource.value);

const currentSource = computed<MvSourceUrl | undefined>(() => {
  const list = detail.value?.sources ?? [];
  return list.find((item) => item.qualityKey === activeQualityKey.value) ?? list[0];
});

const artistText = computed(() => {
  const names = detail.value?.artists.map((a) => a.name).filter(Boolean) ?? [];
  return names.length > 0 ? names.join(" / ") : fallbackArtist.value;
});

/**
 * 格式化毫秒时长为 mm:ss 或 hh:mm:ss
 * @param ms - 毫秒时长
 * @returns 时长文本
 */
const formatDuration = (ms: number): string => {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number): string => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
};

/**
 * 格式化播放量或点赞数
 * @param count - 数值
 * @returns 简短展示文本
 */
const formatCount = (count: number | undefined): string => {
  if (!count || count <= 0) return "0";
  if (count >= 100_000_000) return `${(count / 100_000_000).toFixed(1)}亿`;
  if (count >= 10_000) return `${(count / 10_000).toFixed(1)}万`;
  return String(count);
};

/**
 * 格式化视频文件大小（MB）
 * @param bytes - 字节数
 * @returns 大小文本
 */
const formatFileSize = (bytes: number | undefined): string => {
  if (!bytes || bytes <= 0) return "";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

/** 清晰度切换菜单项（Liquid Glass 模式下自动呈现液态玻璃菜单） */
const qualityMenuItems = computed<DropdownMenuItem[]>(() =>
  (detail.value?.sources ?? []).map((src) => ({
    key: `quality:${src.qualityKey}`,
    label: src.size ? `${src.label} · ${formatFileSize(src.size)}` : src.label,
    icon: src.qualityKey === currentSource.value?.qualityKey ? markRaw(IconCheck) : undefined,
  })),
);

/** 倍速切换菜单项 */
const speedMenuItems = computed<DropdownMenuItem[]>(() =>
  PLAYBACK_RATES.map((rate) => ({
    key: `speed:${rate}`,
    label: `${rate}x`,
    icon: Math.abs(playbackRate.value - rate) < 0.01 ? markRaw(IconCheck) : undefined,
  })),
);

/** MV 下载清晰度菜单项 */
const downloadMenuItems = computed<DropdownMenuItem[]>(() =>
  (detail.value?.sources ?? []).map((src) => ({
    key: `download:${src.qualityKey}`,
    label: src.size ? `${src.label} · ${formatFileSize(src.size)}` : src.label,
    icon: markRaw(IconDownload),
  })),
);

/** 重置控制栏自动隐藏计时器 */
const resetControlsTimer = (): void => {
  controlsVisible.value = true;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (!isPlaying.value) return;
  idleTimer = setTimeout(() => {
    if (isPlaying.value && !isDraggingSeek.value) {
      controlsVisible.value = false;
    }
  }, 3000);
};

/** 切换播放/暂停 */
const togglePlay = (): void => {
  const video = videoRef.value;
  if (!video || !activeStreamUrl.value) return;
  resetControlsTimer();
  if (video.paused) {
    if (status.isPlaying) void player.pause();
    void video.play().catch(() => {});
  } else {
    video.pause();
  }
};

/**
 * 拖动或点击进度条跳转播放位置
 * @param ms - 目标毫秒位置
 */
const seekToMs = (ms: number): void => {
  const video = videoRef.value;
  if (!video || !Number.isFinite(durationMs.value) || durationMs.value <= 0) return;
  const clampedMs = Math.max(0, Math.min(durationMs.value, ms));
  currentTimeMs.value = clampedMs;
  video.currentTime = clampedMs / 1000;
  resetControlsTimer();
};

/**
 * 调整音量（0~1）
 * @param nextVol - 目标音量
 */
const setVideoVolume = (nextVol: number): void => {
  const clamped = Math.max(0, Math.min(1, nextVol));
  volume.value = clamped;
  muted.value = clamped === 0;
  const video = videoRef.value;
  if (video) {
    video.volume = clamped;
    video.muted = muted.value;
  }
};

/** 切换静音状态 */
const toggleMute = (): void => {
  muted.value = !muted.value;
  const video = videoRef.value;
  if (video) {
    video.muted = muted.value;
    if (!muted.value && volume.value === 0) {
      volume.value = 0.6;
      video.volume = 0.6;
    }
  }
};

/** 切换全屏（作用于视频舞台容器，确保自定义播控与菜单在全屏态可用） */
const toggleFullscreen = async (): Promise<void> => {
  const stage = stageRef.value;
  if (!stage) return;
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await stage.requestFullscreen();
    }
  } catch {
    // 忽略浏览器拒绝全屏的异常
  }
};

/** 切换画中画模式 */
const togglePip = async (): Promise<void> => {
  const video = videoRef.value;
  if (!video || !document.pictureInPictureEnabled) return;
  try {
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
    } else {
      await video.requestPictureInPicture();
    }
  } catch {
    // 忽略画中画不可用异常
  }
};

/**
 * 切换 MV 清晰度并保持当前播放进度与状态
 * @param qualityKey - 目标清晰度键
 */
const switchQuality = async (qualityKey: string): Promise<void> => {
  const target = detail.value?.sources.find((s) => s.qualityKey === qualityKey);
  if (!target || qualityKey === activeQualityKey.value) return;
  const video = videoRef.value;
  pendingSeekSec = video ? video.currentTime : currentTimeMs.value / 1000;
  resumeAfterSwitch = video ? !video.paused : isPlaying.value;
  isBuffering.value = true;
  videoError.value = "";

  let nextUrl = target.url;
  if (!nextUrl) {
    try {
      const fresh = await fetchMvUrl(mvSource.value, mvId.value, qualityKey);
      nextUrl = fresh.url;
    } catch {
      isBuffering.value = false;
      toast.error(t("mv.noPlayableSource"));
      return;
    }
  }
  activeQualityKey.value = target.qualityKey;
  activeStreamUrl.value = nextUrl;
  toast.success(t("mv.qualitySwitched", { label: target.label }));
};

/**
 * 响应播放清晰度菜单选择
 * @param key - 菜单键
 */
const onQualityMenuSelect = (key: string): void => {
  if (!key.startsWith("quality:")) return;
  void switchQuality(key.slice("quality:".length));
};

/**
 * 响应倍速菜单选择
 * @param key - 菜单键
 */
const onSpeedMenuSelect = (key: string): void => {
  if (!key.startsWith("speed:")) return;
  const rate = Number(key.slice("speed:".length));
  if (!Number.isFinite(rate) || rate <= 0) return;
  playbackRate.value = rate;
  if (videoRef.value) videoRef.value.playbackRate = rate;
};

/**
 * 发起指定清晰度的 MV 下载
 * @param qualityKey - 清晰度键
 */
const triggerDownload = async (qualityKey: string): Promise<void> => {
  const src = detail.value?.sources.find((s) => s.qualityKey === qualityKey) ?? currentSource.value;
  if (!src) {
    toast.error(t("mv.noPlayableSource"));
    return;
  }
  if (activeDownloadTaskId.value) {
    toast.info(
      t("mv.downloading", { percent: Math.round((downloadProgress.value?.progress ?? 0) * 100) }),
    );
    return;
  }
  const res = await startMvDownload({
    source: mvSource.value,
    mvId: mvId.value,
    title: displayTitle.value,
    artist: artistText.value,
    qualityKey: src.qualityKey,
    qualityLabel: src.label,
    url: src.url,
  });
  if (!res.ok || !res.taskId) {
    toast.error(res.error || t("mv.downloadFailed"));
    return;
  }
  activeDownloadTaskId.value = res.taskId;
  lastDownloadedPath.value = null;
  downloadProgress.value = {
    taskId: res.taskId,
    mvId: mvId.value,
    source: mvSource.value,
    qualityLabel: src.label,
    status: "downloading",
    receivedBytes: 0,
    totalBytes: src.size ?? 0,
    progress: 0,
  };
};

/**
 * 响应下载清晰度菜单选择
 * @param key - 菜单键
 */
const onDownloadMenuSelect = (key: string): void => {
  if (!key.startsWith("download:")) return;
  void triggerDownload(key.slice("download:".length));
};

/** 取消进行中的 MV 下载 */
const onCancelDownload = async (): Promise<void> => {
  if (!activeDownloadTaskId.value) return;
  await cancelMvDownload(activeDownloadTaskId.value);
};

/** 在系统文件管理器中显示已下载的 MV */
const openDownloadedFile = (): void => {
  if (lastDownloadedPath.value) {
    void window.api.system.showInExplorer(lastDownloadedPath.value);
  }
};

/** 复制当前平台 MV 网页链接 */
const copyMvLink = async (): Promise<void> => {
  const id = mvId.value;
  const url =
    mvSource.value === "netease"
      ? `https://music.163.com/#/mv?id=${id}`
      : mvSource.value === "qqmusic"
        ? `https://y.qq.com/n/ryqq/mv/${id}`
        : `https://www.kugou.com/mvweb/html/mv_${id}.html`;
  await copy(url);
};

/**
 * 跳转到歌手详情页
 * @param artist - 歌手信息
 */
const openArtistPage = (artist: { id?: string; name: string }): void => {
  if (!artist.id) return;
  navigateToArtist(artist.name, { source: mvSource.value, artistId: artist.id });
};

/**
 * 切换播放相关 MV
 * @param item - 相关 MV 条目
 */
const openRelatedMv = (item: MvRelatedItem): void => {
  navigateToMv(item.id, {
    source: item.source,
    title: item.title,
    artist: item.artist,
    cover: item.cover,
  });
};

/** 加载 MV 评论 */
const loadComments = async (page = 1): Promise<void> => {
  if (mvSource.value === "kugou") {
    comments.value = [];
    commentsTotal.value = 0;
    commentsHasMore.value = false;
    return;
  }
  commentsLoading.value = true;
  try {
    const res = await fetchMvComments(mvSource.value, mvId.value, page, 20);
    commentsPage.value = page;
    commentsTotal.value = res.total;
    commentsHasMore.value = res.hasMore;
    comments.value = page === 1 ? res.comments : [...comments.value, ...res.comments];
  } finally {
    commentsLoading.value = false;
  }
};

/** 加载当前路由对应的 MV 详情、视频流与评论 */
const loadMv = async (): Promise<void> => {
  const token = ++loadToken;
  loading.value = true;
  loadError.value = "";
  videoError.value = "";
  descExpanded.value = false;
  currentTimeMs.value = 0;
  bufferedRatio.value = 0;
  isPlaying.value = false;
  activeStreamUrl.value = "";
  activeQualityKey.value = "";
  lastDownloadedPath.value = null;

  try {
    const data = await fetchMvDetail(mvSource.value, mvId.value);
    if (token !== loadToken) return;
    detail.value = data;
    durationMs.value = data.duration || 0;

    const best = data.sources[0];
    if (best) {
      activeQualityKey.value = best.qualityKey;
      activeStreamUrl.value = best.url;
    } else {
      videoError.value = t("mv.noPlayableSource");
    }
    loading.value = false;
    void loadComments(1);
  } catch (error) {
    if (token !== loadToken) return;
    loading.value = false;
    loadError.value = error instanceof Error ? error.message : t("mv.loadFailed");
  }
};

const onVideoLoadedMetadata = (): void => {
  const video = videoRef.value;
  if (!video) return;
  if (Number.isFinite(video.duration) && video.duration > 0) {
    durationMs.value = Math.round(video.duration * 1000);
  }
  video.volume = volume.value;
  video.muted = muted.value;
  video.playbackRate = playbackRate.value;
  if (pendingSeekSec !== null) {
    video.currentTime = Math.min(pendingSeekSec, video.duration || pendingSeekSec);
    pendingSeekSec = null;
    if (resumeAfterSwitch) {
      resumeAfterSwitch = false;
      void video.play().catch(() => {});
    }
  } else {
    // 进入 MV 播放页时自动暂停音乐播放并起播 MV
    if (status.isPlaying) void player.pause();
    void video.play().catch(() => {});
  }
};

const onVideoTimeUpdate = (): void => {
  const video = videoRef.value;
  if (!video || isDraggingSeek.value) return;
  currentTimeMs.value = Math.round(video.currentTime * 1000);
  if (video.buffered.length > 0 && video.duration > 0) {
    const end = video.buffered.end(video.buffered.length - 1);
    bufferedRatio.value = Math.max(0, Math.min(1, end / video.duration));
  }
};

const onVideoPlay = (): void => {
  isPlaying.value = true;
  isBuffering.value = false;
  videoError.value = "";
  if (status.isPlaying) void player.pause();
  resetControlsTimer();
};

const onVideoPause = (): void => {
  isPlaying.value = false;
  controlsVisible.value = true;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
};

const onVideoError = (): void => {
  isBuffering.value = false;
  isPlaying.value = false;
  if (activeStreamUrl.value) {
    videoError.value = t("mv.loadFailed");
  }
};

const onSeekPointerMove = (event: MouseEvent): void => {
  const el = event.currentTarget as HTMLElement | null;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0) return;
  hoverRatio.value = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
};

const onFullscreenChange = (): void => {
  isFullscreen.value = Boolean(document.fullscreenElement);
};

useEventListener(document, "fullscreenchange", onFullscreenChange);

useEventListener(window, "keydown", (event: KeyboardEvent) => {
  if (route.name !== "mv" || status.isPlayerExpanded || event.defaultPrevented) return;
  const el = document.activeElement as HTMLElement | null;
  if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;

  switch (event.code) {
    case "Space":
      event.preventDefault();
      togglePlay();
      break;
    case "ArrowLeft":
      event.preventDefault();
      seekToMs(currentTimeMs.value - 5000);
      break;
    case "ArrowRight":
      event.preventDefault();
      seekToMs(currentTimeMs.value + 5000);
      break;
    case "ArrowUp":
      event.preventDefault();
      setVideoVolume(volume.value + 0.1);
      break;
    case "ArrowDown":
      event.preventDefault();
      setVideoVolume(volume.value - 0.1);
      break;
    case "KeyM":
      event.preventDefault();
      toggleMute();
      break;
    case "KeyF":
      event.preventDefault();
      void toggleFullscreen();
      break;
  }
});

watch([mvSource, mvId], () => void loadMv(), { immediate: true });

onMounted(() => {
  unsubscribeDownload = window.api.mv.onDownloadProgress((progress) => {
    if (progress.taskId !== activeDownloadTaskId.value) return;
    downloadProgress.value = progress;
    if (progress.status === "done") {
      activeDownloadTaskId.value = null;
      lastDownloadedPath.value = progress.filePath ?? null;
      toast.success(t("mv.downloadSuccess"));
    } else if (progress.status === "error") {
      activeDownloadTaskId.value = null;
      toast.error(progress.error || t("mv.downloadFailed"));
    } else if (progress.status === "canceled") {
      activeDownloadTaskId.value = null;
      downloadProgress.value = null;
      toast.info(t("mv.downloadCanceled"));
    }
  });
});

onBeforeUnmount(() => {
  loadToken++;
  if (idleTimer) clearTimeout(idleTimer);
  unsubscribeDownload?.();
  unsubscribeDownload = null;
  if (document.pictureInPictureElement === videoRef.value) {
    void document.exitPictureInPicture().catch(() => {});
  }
  const video = videoRef.value;
  if (video) {
    video.pause();
    video.removeAttribute("src");
    video.load();
  }
});
</script>

<template>
  <div class="min-h-full">
    <div
      class="mx-auto max-w-[1440px] px-4 sm:px-6 pt-4"
      :class="isFloatingBar ? 'pb-30' : 'pb-12'"
    >
      <!-- 顶栏导航 -->
      <header class="mb-4 flex items-center gap-3">
        <SButton variant="secondary" round size="small" class="shrink-0" @click="router.back()">
          <template #icon><IconLucideArrowLeft /></template>
          {{ t("mv.back") }}
        </SButton>
        <div class="min-w-0 flex-1 flex items-center gap-2">
          <STag type="primary" variant="soft" size="tiny" round class="shrink-0 font-semibold">
            {{ platformLabel }}
          </STag>
          <h1 class="m-0 truncate text-base sm:text-lg font-semibold text-on-surface">
            {{ displayTitle }}
          </h1>
        </div>
      </header>

      <!-- 主内容两栏布局（横屏：左视频+详情评论 / 右相关 MV；竖屏：上下堆叠） -->
      <div class="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_340px] gap-6 items-start">
        <!-- 左侧主区 -->
        <div class="min-w-0 flex flex-col gap-5">
          <!-- 16:9 视频播放舞台 -->
          <div
            ref="stageRef"
            class="mv-stage group relative w-full aspect-video overflow-hidden rounded-2xl bg-black shadow-lg select-none"
            @mousemove="resetControlsTimer"
            @mouseleave="isPlaying && (controlsVisible = false)"
          >
            <video
              ref="videoRef"
              :src="activeStreamUrl || undefined"
              :poster="displayCover"
              :loop="loopEnabled"
              playsinline
              preload="auto"
              class="size-full object-contain cursor-pointer"
              @click="togglePlay"
              @dblclick="toggleFullscreen"
              @loadedmetadata="onVideoLoadedMetadata"
              @timeupdate="onVideoTimeUpdate"
              @play="onVideoPlay"
              @pause="onVideoPause"
              @waiting="isBuffering = true"
              @canplay="isBuffering = false"
              @enterpictureinpicture="isPip = true"
              @leavepictureinpicture="isPip = false"
              @error="onVideoError"
            />

            <!-- 加载 / 缓冲遮罩 -->
            <div
              v-if="loading || isBuffering"
              class="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/35"
            >
              <SLoading class="size-10 text-white" />
            </div>

            <!-- 加载失败态 -->
            <div
              v-else-if="loadError || videoError"
              class="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/70 px-6 text-center text-white"
            >
              <IconLucideAlertCircle class="size-9 text-white/75" />
              <p class="m-0 text-sm text-white/85">{{ loadError || videoError }}</p>
              <SButton type="primary" round size="small" @click="loadMv">
                <template #icon><IconLucideRotateCw /></template>
                {{ t("mv.retry") }}
              </SButton>
            </div>

            <!-- 居中暂停大播放按钮 -->
            <button
              v-else-if="!isPlaying && activeStreamUrl"
              type="button"
              class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 size-16 rounded-full flex items-center justify-center bg-black/50 text-white border border-solid border-white/25 backdrop-blur-md cursor-pointer transition-transform duration-150 hover:scale-105 active:scale-95"
              :aria-label="t('mv.play')"
              @click="togglePlay"
            >
              <IconLucidePlay class="size-7 fill-current translate-x-0.5" />
            </button>

            <!-- 底部渐隐播控条 -->
            <div
              v-if="activeStreamUrl"
              class="mv-hud absolute inset-x-0 bottom-0 z-20 px-4 pt-10 pb-3 transition-opacity duration-250"
              :class="controlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'"
              @click.stop
            >
              <!-- 进度条（含缓冲条与悬浮时间预览） -->
              <div
                class="relative mb-2 flex items-center"
                @mousemove="onSeekPointerMove"
                @mouseleave="hoverRatio = null"
              >
                <div
                  class="pointer-events-none absolute left-0 right-0 h-1 rounded-full bg-white/22 overflow-hidden"
                >
                  <div
                    class="h-full bg-white/35 transition-[width] duration-150"
                    :style="{ width: `${Math.round(bufferedRatio * 100)}%` }"
                  />
                </div>
                <SSlider
                  :model-value="currentTimeMs"
                  :min="0"
                  :max="Math.max(1000, durationMs)"
                  :step="200"
                  :track-height="4"
                  :hover-track-height="7"
                  :thumb-size="12"
                  :always-show-thumb="false"
                  cover
                  plain
                  class="w-full"
                  @drag-start="isDraggingSeek = true"
                  @change="currentTimeMs = $event"
                  @drag-end="
                    isDraggingSeek = false;
                    seekToMs($event);
                  "
                >
                  <template #popover="{ value }">
                    {{ formatDuration(value) }}
                  </template>
                </SSlider>
              </div>

              <!-- 底部按钮行 -->
              <div class="flex items-center justify-between gap-2 text-white">
                <div class="flex items-center gap-2 min-w-0">
                  <button
                    type="button"
                    class="mv-ctrl-btn"
                    :title="isPlaying ? t('mv.pause') : t('mv.play')"
                    @click="togglePlay"
                  >
                    <IconLucidePause v-if="isPlaying" class="size-4.5" />
                    <IconLucidePlay v-else class="size-4.5 fill-current" />
                  </button>

                  <span class="text-xs font-medium tabular-nums text-white/85 whitespace-nowrap">
                    {{ formatDuration(currentTimeMs) }} / {{ formatDuration(durationMs) }}
                  </span>

                  <!-- 音量控制 -->
                  <div v-if="!isPortrait" class="ml-2 flex items-center gap-1.5">
                    <button
                      type="button"
                      class="mv-ctrl-btn"
                      :title="muted ? t('mv.unmute') : t('mv.mute')"
                      @click="toggleMute"
                    >
                      <IconLucideVolumeX v-if="muted || volume === 0" class="size-4" />
                      <IconLucideVolume1 v-else-if="volume < 0.5" class="size-4" />
                      <IconLucideVolume2 v-else class="size-4" />
                    </button>
                    <SSlider
                      :model-value="muted ? 0 : volume"
                      :min="0"
                      :max="1"
                      :step="0.02"
                      :track-height="4"
                      :thumb-size="10"
                      :show-popover="false"
                      cover
                      plain
                      class="w-20"
                      @change="setVideoVolume($event)"
                    />
                  </div>
                </div>

                <div class="flex items-center gap-1.5 shrink-0">
                  <!-- 倍速菜单（Liquid Glass 模式自动为液态玻璃菜单） -->
                  <SDropdownMenu
                    :items="speedMenuItems"
                    side="top"
                    align="end"
                    cover
                    @select="onSpeedMenuSelect"
                  >
                    <template #trigger>
                      <button type="button" class="mv-pill-btn" :title="t('mv.speed')">
                        {{ playbackRate === 1 ? t("mv.speed") : `${playbackRate}x` }}
                      </button>
                    </template>
                  </SDropdownMenu>

                  <!-- 清晰度菜单（Liquid Glass 模式自动为液态玻璃菜单） -->
                  <SDropdownMenu
                    v-if="qualityMenuItems.length > 0"
                    :items="qualityMenuItems"
                    side="top"
                    align="end"
                    cover
                    @select="onQualityMenuSelect"
                  >
                    <template #trigger>
                      <button type="button" class="mv-pill-btn" :title="t('mv.quality')">
                        {{ currentSource?.label ?? t("mv.quality") }}
                      </button>
                    </template>
                  </SDropdownMenu>

                  <!-- 单曲循环 -->
                  <button
                    type="button"
                    class="mv-ctrl-btn"
                    :class="loopEnabled ? 'text-primary' : ''"
                    :title="t('mv.loop')"
                    @click="loopEnabled = !loopEnabled"
                  >
                    <IconLucideRepeat1 class="size-4" />
                  </button>

                  <!-- 画中画 -->
                  <button
                    type="button"
                    class="mv-ctrl-btn"
                    :class="isPip ? 'text-primary' : ''"
                    :title="t('mv.pip')"
                    @click="togglePip"
                  >
                    <IconLucidePictureInPicture2 class="size-4" />
                  </button>

                  <!-- 全屏 -->
                  <button
                    type="button"
                    class="mv-ctrl-btn"
                    :title="isFullscreen ? t('mv.exitFullscreen') : t('mv.fullscreen')"
                    @click="toggleFullscreen"
                  >
                    <IconLucideMinimize v-if="isFullscreen" class="size-4" />
                    <IconLucideMaximize v-else class="size-4" />
                  </button>
                </div>
              </div>
            </div>
          </div>

          <!-- MV 信息与下载操作卡片 -->
          <SCard radius="xl" class="flex flex-col gap-3">
            <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
              <div class="min-w-0 flex-1">
                <h2 class="m-0 text-lg sm:text-xl font-bold text-on-surface leading-snug">
                  {{ displayTitle }}
                </h2>
                <div
                  class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-on-surface-variant/75"
                >
                  <!-- 参演歌手 -->
                  <div v-if="detail?.artists.length" class="flex flex-wrap items-center gap-1.5">
                    <button
                      v-for="(artist, idx) in detail.artists"
                      :key="`${artist.id ?? artist.name}-${idx}`"
                      type="button"
                      class="inline-flex items-center gap-1.5 rounded-full bg-on-surface/6 px-2.5 py-1 text-xs font-medium text-on-surface border-0 transition-colors"
                      :class="
                        artist.id
                          ? 'cursor-pointer hover:bg-primary/14 hover:text-primary'
                          : 'cursor-default'
                      "
                      @click="openArtistPage(artist)"
                    >
                      <SImg
                        v-if="artist.avatar"
                        :src="artist.avatar"
                        :alt="artist.name"
                        class="size-4 rounded-full object-cover"
                      />
                      <span>{{ artist.name }}</span>
                    </button>
                  </div>
                  <span v-else-if="fallbackArtist">{{ fallbackArtist }}</span>

                  <span v-if="detail?.playCount" class="tabular-nums">
                    {{ t("mv.playCount", { count: formatCount(detail.playCount) }) }}
                  </span>
                  <span v-if="detail?.publishTime" class="tabular-nums">
                    {{ t("mv.publishedAt", { date: detail.publishTime }) }}
                  </span>
                </div>
              </div>

              <!-- 操作栏：下载 MV（带清晰度菜单与进度）+ 复制链接 -->
              <div class="flex flex-wrap items-center gap-2 shrink-0">
                <!-- 下载进行中 -->
                <template v-if="activeDownloadTaskId && downloadProgress">
                  <div
                    class="flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-medium bg-primary/12 text-primary"
                  >
                    <SLoading class="size-3.5" />
                    <span class="tabular-nums">
                      {{
                        t("mv.downloading", {
                          percent: Math.round(downloadProgress.progress * 100),
                        })
                      }}
                    </span>
                    <button
                      type="button"
                      class="ml-1 appearance-none border-0 bg-transparent p-0 text-xs text-on-surface-variant hover:text-error cursor-pointer"
                      @click="onCancelDownload"
                    >
                      {{ t("mv.cancelDownload") }}
                    </button>
                  </div>
                </template>
                <!-- 下载清晰度选择菜单（Liquid Glass 模式自动呈现液态玻璃菜单） -->
                <SDropdownMenu
                  v-else-if="downloadMenuItems.length > 0"
                  :items="downloadMenuItems"
                  side="bottom"
                  align="end"
                  @select="onDownloadMenuSelect"
                >
                  <template #trigger>
                    <SButton type="primary" round size="small">
                      <template #icon><IconLucideDownload /></template>
                      {{ t("mv.download") }}
                    </SButton>
                  </template>
                </SDropdownMenu>

                <SButton
                  v-if="lastDownloadedPath"
                  variant="secondary"
                  round
                  size="small"
                  @click="openDownloadedFile"
                >
                  <template #icon><IconLucideFolderOpen /></template>
                  {{ t("mv.openFolder") }}
                </SButton>

                <SButton variant="secondary" round size="small" @click="copyMvLink">
                  <template #icon><IconLucideLink /></template>
                  {{ t("mv.copyLink") }}
                </SButton>
              </div>
            </div>

            <!-- MV 简介 -->
            <div v-if="detail?.desc" class="border-t border-on-surface/8 pt-3">
              <p
                class="m-0 text-xs leading-relaxed text-on-surface-variant/80 whitespace-pre-line"
                :class="descExpanded ? '' : 'line-clamp-3'"
              >
                {{ detail.desc }}
              </p>
              <button
                v-if="detail.desc.length > 120"
                type="button"
                class="mt-1 appearance-none border-0 bg-transparent p-0 text-xs font-medium text-primary cursor-pointer"
                @click="descExpanded = !descExpanded"
              >
                {{ descExpanded ? t("mv.collapseDesc") : t("mv.expandDesc") }}
              </button>
            </div>
          </SCard>

          <!-- MV 评论区（NCM / QM 支持） -->
          <SCard v-if="mvSource !== 'kugou'" radius="xl" class="flex flex-col gap-3">
            <div class="flex items-center justify-between">
              <h3 class="m-0 text-base font-semibold text-on-surface">
                {{ t("mv.comments") }}
                <span
                  v-if="commentsTotal > 0"
                  class="ml-1.5 text-xs font-normal text-on-surface-variant/60 tabular-nums"
                >
                  ({{ formatCount(commentsTotal) }})
                </span>
              </h3>
            </div>

            <div v-if="commentsLoading && comments.length === 0" class="flex justify-center py-6">
              <SLoading class="size-6 text-primary" />
            </div>
            <div v-else-if="comments.length > 0" class="flex flex-col divide-y divide-on-surface/6">
              <div
                v-for="item in comments"
                :key="item.id"
                class="flex gap-3 py-3 first:pt-0 last:pb-0"
              >
                <SImg
                  :src="item.avatar"
                  :alt="item.userName"
                  class="size-9 shrink-0 rounded-full object-cover"
                />
                <div class="min-w-0 flex-1">
                  <div class="flex items-center justify-between gap-2">
                    <span class="truncate text-xs font-semibold text-on-surface">
                      {{ item.userName }}
                    </span>
                    <span
                      v-if="item.timeStr"
                      class="shrink-0 text-[11px] text-on-surface-variant/50"
                    >
                      {{ item.timeStr }}
                    </span>
                  </div>
                  <p class="mt-1 mb-0 text-sm text-on-surface/90 leading-relaxed break-words">
                    {{ item.content }}
                  </p>
                  <div
                    v-if="item.likedCount"
                    class="mt-1 inline-flex items-center gap-1 text-[11px] text-on-surface-variant/55 tabular-nums"
                  >
                    <IconLucideThumbsUp class="size-3" />
                    <span>{{ formatCount(item.likedCount) }}</span>
                  </div>
                </div>
              </div>
            </div>
            <div v-else class="py-6 text-center text-xs text-on-surface-variant/50">
              {{ t("mv.noComments") }}
            </div>

            <div v-if="commentsHasMore" class="flex justify-center pt-1">
              <SButton
                variant="secondary"
                round
                size="small"
                :loading="commentsLoading"
                @click="loadComments(commentsPage + 1)"
              >
                {{ t("mv.loadMoreComments") }}
              </SButton>
            </div>
          </SCard>
        </div>

        <!-- 右侧相关 MV 推荐列表 -->
        <aside class="flex flex-col gap-3">
          <h3 class="m-0 text-base font-semibold text-on-surface">{{ t("mv.related") }}</h3>
          <div v-if="detail?.related.length" class="flex flex-col gap-2.5">
            <SCard
              v-for="item in detail.related"
              :key="`${item.source}:${item.id}`"
              radius="lg"
              size="small"
              hoverable
              class="group flex items-center gap-3 cursor-pointer"
              @click="openRelatedMv(item)"
            >
              <div
                class="relative w-32 aspect-video shrink-0 overflow-hidden rounded-lg bg-on-surface/8"
              >
                <SImg :src="item.cover" :alt="item.title" class="size-full object-cover" />
                <span
                  v-if="item.duration > 0"
                  class="absolute right-1 bottom-1 rounded px-1 py-0.5 text-[10px] font-medium tabular-nums text-white bg-black/65"
                >
                  {{ formatDuration(item.duration) }}
                </span>
              </div>
              <div class="min-w-0 flex-1">
                <div
                  class="text-sm font-medium text-on-surface line-clamp-2 leading-snug group-hover:text-primary transition-colors"
                >
                  {{ item.title }}
                </div>
                <div class="mt-1 truncate text-xs text-on-surface-variant/65">
                  {{ item.artist }}
                </div>
                <div
                  v-if="item.playCount"
                  class="mt-0.5 text-[11px] text-on-surface-variant/45 tabular-nums"
                >
                  {{ t("mv.playCount", { count: formatCount(item.playCount) }) }}
                </div>
              </div>
            </SCard>
          </div>
          <SCard
            v-else-if="!loading"
            radius="lg"
            class="py-8 text-center text-xs text-on-surface-variant/50"
          >
            {{ t("mv.noRelated") }}
          </SCard>
        </aside>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mv-hud {
  background: linear-gradient(
    to top,
    rgba(0, 0, 0, 0.82) 0%,
    rgba(0, 0, 0, 0.44) 58%,
    transparent 100%
  );
}

.mv-ctrl-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 9999px;
  background: transparent;
  color: rgba(255, 255, 255, 0.9);
  cursor: pointer;
  transition:
    background-color 150ms ease,
    transform 120ms ease;
}

.mv-ctrl-btn:hover {
  background: rgba(255, 255, 255, 0.16);
}

.mv-ctrl-btn:active {
  transform: scale(0.92);
}

.mv-pill-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 26px;
  padding: 0 10px;
  border: 1px solid rgba(255, 255, 255, 0.22);
  border-radius: 9999px;
  background: rgba(255, 255, 255, 0.12);
  color: rgba(255, 255, 255, 0.92);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition:
    background-color 150ms ease,
    border-color 150ms ease;
}

.mv-pill-btn:hover {
  background: rgba(255, 255, 255, 0.22);
  border-color: rgba(255, 255, 255, 0.36);
}
</style>
