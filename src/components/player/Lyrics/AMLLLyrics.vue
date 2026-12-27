<script setup lang="ts">
import type { LyricLine } from "lyric-kit";

import {
  LyricPlayer as CoreLyricPlayer,
  type LyricLineMouseEvent,
} from "@applemusic-like-lyrics/core";
import { useSettingsStore } from "@/stores/settings";
import { useStatusStore } from "@/stores/status";
import { getCurrentTime } from "@/services/playback";
import { isWordPinyinRuby } from "@/utils/lyric/chineseRuby";
import "@applemusic-like-lyrics/core/style.css";

const props = withDefaults(
  defineProps<{
    /** 歌词行数据数组 */
    lyricLines: LyricLine[];
    /** 是否正在播放（默认 true） */
    playing?: boolean;
    /** 激活行在容器中的对齐位置 [0 ~ 1] */
    alignPosition?: number;
    /** 逐字掩码渐变宽度比例 */
    wordFadeWidth?: number;
    /** 是否隐藏已播放行 */
    hidePassedLines?: boolean;
    /** 是否启用逐行模糊效果 */
    enableBlur?: boolean;
    /** 是否显示翻译歌词 */
    showTranslation?: boolean;
    /** 是否显示词内注音 */
    showRuby?: boolean;
    /** 是否显示中文拼音 */
    showPinyin?: boolean;
    /** 是否显示逐行音译 */
    showRomanization?: boolean;
    /** 是否显示逐词音译 */
    showWordRomanization?: boolean;
    /** 是否始终将背景行置于主行下方 */
    bgAlwaysBelow?: boolean;
    /** 挂载时的初始播放时间（毫秒） */
    initialTime?: number;
    /** 竖屏布局模式（压低非当前行亮度以突出焦点句） */
    portrait?: boolean;
  }>(),
  {
    playing: false,
    alignPosition: 0.35,
    wordFadeWidth: 0.5,
    hidePassedLines: false,
    enableBlur: false,
    showTranslation: true,
    showRuby: true,
    showPinyin: false,
    showRomanization: true,
    showWordRomanization: true,
    bgAlwaysBelow: false,
    initialTime: 0,
    portrait: false,
  },
);

interface Emits {
  /** 点击歌词行进行播放进度跳转 */
  (e: "seek", timeMs: number): void;
  /** 首次布局完成 */
  (e: "ready"): void;
}

const emit = defineEmits<Emits>();

const settings = useSettingsStore();
const status = useStatusStore();
const appleMusicBlend = computed(() => settings.lyric.lyricBlendMode === "apple-music");

const wrapperRef = ref<HTMLDivElement | null>(null);
/** 使用 shallowRef 持有 AMLL 核心实例与底行 DOM，避免每帧 update 触发 Vue 深层 Proxy 拦截 */
const playerRef = shallowRef<CoreLyricPlayer>();
const bottomLineEl = shallowRef<HTMLElement>();

// 播放器是否已初始化完成
const initialized = ref(false);
const contentVisible = ref(false);
// 父组件的冻结标志
const isFrozen = ref(false);
// 冻结期间缓存的待应用歌词
let pendingLyrics: LyricLine[] | null = null;
// 页面隐藏状态的响应式跟踪
const isPageHidden = ref(false);
// 之前隐藏的标记，用于检测从隐藏恢复的时刻
const isPreviousHidden = ref(false);

const nextFrame = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => resolve()));

// 处理多语言显隐及音译偏好的本地高效清洗（无需裁剪时零拷贝直接返回原数组引用，减少 GC）
const processedLyrics = computed(() => {
  const lines = props.lyricLines;
  if (!lines || lines.length === 0) return [];
  if (
    props.showTranslation &&
    props.showRomanization &&
    props.showWordRomanization &&
    props.showRuby &&
    props.showPinyin
  ) {
    let dirty = false;
    const out = new Array<(typeof lines)[number]>(lines.length);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.romanLyric && line.words.some((w) => Boolean(w.romanWord?.trim()))) {
        out[i] = { ...line, romanLyric: "" };
        dirty = true;
      } else {
        out[i] = line;
      }
    }
    return dirty ? out : lines;
  }
  let dirty = false;
  const out = new Array<(typeof lines)[number]>(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const hasWordRoman = line.words.some((w) => Boolean(w.romanWord?.trim()));
    const showWordRomanForLine = props.showWordRomanization && hasWordRoman;
    const showLineRomanForLine = props.showRomanization && !showWordRomanForLine;
    const needModifyWords =
      (!props.showWordRomanization && line.words.some((w) => w.romanWord !== undefined)) ||
      line.words.some(
        (w) => w.ruby !== undefined && !(isWordPinyinRuby(w) ? props.showPinyin : props.showRuby),
      );
    const needModifyLine =
      (!props.showTranslation && Boolean(line.translatedLyric)) ||
      (!showLineRomanForLine && Boolean(line.romanLyric));

    if (!needModifyWords && !needModifyLine) {
      out[i] = line;
      continue;
    }

    dirty = true;
    const newLine = {
      ...line,
      translatedLyric: props.showTranslation ? line.translatedLyric : "",
      romanLyric: showLineRomanForLine ? line.romanLyric : "",
    };
    if (needModifyWords) {
      newLine.words = line.words.map((word) => {
        const newWord = { ...word };
        if (!props.showWordRomanization) {
          delete newWord.romanWord;
        }
        if (
          word.ruby !== undefined &&
          !(isWordPinyinRuby(word) ? props.showPinyin : props.showRuby)
        ) {
          delete newWord.ruby;
        }
        return newWord;
      });
    }
    out[i] = newLine;
  }
  return dirty ? out : lines;
});

// 行点击事件回调
const handleLineClick = (event: Event) => {
  const amllEvent = event as LyricLineMouseEvent;
  const lineData = amllEvent.line?.getLine();
  if (lineData && typeof lineData.startTime === "number") {
    emit("seek", lineData.startTime);
    playerRef.value?.setCurrentTime(lineData.startTime, true);
  }
};

// 为所有主歌词行设置 html lang 属性（仅在实际变化时写入 DOM，避免无效样式失效）
const processLyricLanguage = (player = playerRef.value) => {
  const lyricGroups = player?.currentLyricGroups;
  if (!Array.isArray(lyricGroups) || lyricGroups.length === 0) return;

  for (const group of lyricGroups) {
    for (const line of [group.mainLine, group.bgLine]) {
      const lyricLine = line?.getLine();
      const lyricLineElement = line?.getElement();
      if (!lyricLine || !lyricLineElement) continue;

      const lyricMainLineElement = lyricLineElement.firstChild;
      if (lyricMainLineElement instanceof HTMLElement) {
        const language = (lyricLine as LyricLine).language ?? "";
        if (language) {
          if (lyricMainLineElement.lang !== language) lyricMainLineElement.lang = language;
        } else if (lyricMainLineElement.hasAttribute("lang")) {
          lyricMainLineElement.removeAttribute("lang");
        }
      }
    }
  }
};

/** 同步播放器配置 */
const syncPlayerOptions = (player = playerRef.value): void => {
  if (!player) return;
  player.setAlignPosition(props.alignPosition);
  player.setAlignAnchor(props.alignPosition > 0.4 ? "center" : "top");
  player.setWordFadeWidth(props.wordFadeWidth);
  player.setHidePassedLines(props.hidePassedLines);
  player.setEnableBlur(props.enableBlur);
  player.setEnableTextAutospace(settings.lyric.amllTextAutospace);

  const useSpring = settings.lyric.useAMSpring;
  player.setEnableSpring(useSpring);
  player.setEnableScale(useSpring);
  player.setAlwaysPostpositionBackground(props.bgAlwaysBelow ?? false);
  player.setLinePosYSpringParams({
    mass: settings.lyric.amllVerticalSpringMass,
    damping: settings.lyric.amllVerticalSpringDamping,
    stiffness: settings.lyric.amllVerticalSpringStiffness,
    soft: settings.lyric.amllVerticalSpringSoft,
  });
  player.setLineScaleSpringParams({
    mass: settings.lyric.amllScaleSpringMass,
    damping: settings.lyric.amllScaleSpringDamping,
    stiffness: settings.lyric.amllScaleSpringStiffness,
    soft: settings.lyric.amllScaleSpringSoft,
  });
};

const IDLE_PAUSE_DELAY_MS = 850;
const IDLE_SLEEP_FRAMES = 3;
let idlePauseTimer: ReturnType<typeof setTimeout> | null = null;
let consecutiveIdleFrames = 0;

const clearIdlePauseTimer = () => {
  if (idlePauseTimer !== null) {
    clearTimeout(idlePauseTimer);
    idlePauseTimer = null;
  }
};

const {
  resume: resumeRaf,
  pause: pauseRaf,
  isActive: isRafActive,
} = useRafFn(
  ({ delta }) => {
    const player = playerRef.value;
    if (!player) return;
    player.update(delta);
    if (player.isIdle()) {
      consecutiveIdleFrames += 1;
      if (consecutiveIdleFrames >= IDLE_SLEEP_FRAMES) {
        consecutiveIdleFrames = 0;
        clearIdlePauseTimer();
        pauseRaf();
      }
    } else {
      consecutiveIdleFrames = 0;
    }
  },
  { immediate: false },
);

/** 短暂唤醒渲染循环，待弹簧与滚动收敛后自动休眠 */
const wakeRaf = (durationMs = IDLE_PAUSE_DELAY_MS) => {
  if (isFrozen.value || isPageHidden.value || !initialized.value) return;
  consecutiveIdleFrames = 0;
  resumeRaf();
  clearIdlePauseTimer();
  if (!props.playing) {
    idlePauseTimer = setTimeout(() => {
      idlePauseTimer = null;
      if (!props.playing) pauseRaf();
    }, durationMs);
  }
};

/** 仅在启用逐行模糊时因鼠标移入/移出唤醒短时 RAF，减少空闲悬停无效重绘 */
const wakeOnHover = (): void => {
  if (props.enableBlur) wakeRaf(500);
};
// 页面隐藏时停止渲染循环，恢复时校准时间线
const handleVisibility = () => {
  const hidden = document.hidden;
  isPageHidden.value = hidden; // 更新响应式隐藏状态
  if (hidden) {
    clearIdlePauseTimer();
    pauseRaf();
    playerRef.value?.pause();
    isPreviousHidden.value = true;
  } else if (isPreviousHidden.value && !isFrozen.value && playerRef.value) {
    // 从隐藏恢复
    const currentTime = getCurrentTime() + status.lyricOffsetMs;
    playerRef.value.setCurrentTime(currentTime, true);
    isPreviousHidden.value = false;
    wakeRaf();
  }
};

let containerObserver: ResizeObserver | null = null;
let resizeLayoutTimer: ReturnType<typeof setTimeout> | null = null;
let lastObservedW = 0;
let lastObservedH = 0;

/** 清理容器尺寸变化引起的重排防抖定时器 */
const clearResizeLayoutTimer = (): void => {
  if (resizeLayoutTimer !== null) {
    clearTimeout(resizeLayoutTimer);
    resizeLayoutTimer = null;
  }
};

onMounted(async () => {
  if (!wrapperRef.value) return;
  const player = new CoreLyricPlayer();
  playerRef.value = player;

  const el = player.getElement();
  el.style.width = "100%";
  el.style.height = "100%";
  wrapperRef.value.appendChild(el);

  const bottomEl = player.getBottomLineElement();
  if (bottomEl) {
    bottomEl.classList.add("lp-line", "lp-credit");
    bottomLineEl.value = bottomEl;
  }

  player.addEventListener("line-click", handleLineClick);

  player.setOptimizeOptions({
    cleanUnintentionalOverlaps: settings.lyric.amllCleanUnintentionalOverlaps,
    tryAdvanceStartTime: settings.lyric.amllTryAdvanceStartTime,
    syncMainAndBackgroundLines: settings.lyric.amllSyncMainAndBackgroundLines,
    normalizeSpaces: settings.lyric.amllNormalizeSpaces,
    resetLineTimestamps: settings.lyric.amllResetLineTimestamps,
  });
  syncPlayerOptions(player);
  document.addEventListener("visibilitychange", handleVisibility);

  // 容器从 0 宽高进入可视区域或横竖屏切换时按 60ms 防抖触发 AMLL 重排，避免宽度动画期间逐帧全量重算
  if (typeof ResizeObserver !== "undefined") {
    containerObserver = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect || rect.width <= 0 || rect.height <= 0 || playerRef.value !== player) return;
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      if (Math.abs(w - lastObservedW) < 1 && Math.abs(h - lastObservedH) < 1) return;
      lastObservedW = w;
      lastObservedH = h;
      if (!initialized.value) return;
      clearResizeLayoutTimer();
      resizeLayoutTimer = setTimeout(() => {
        resizeLayoutTimer = null;
        if (playerRef.value !== player || !initialized.value) return;
        const currentTime = getCurrentTime() + status.lyricOffsetMs;
        player.setCurrentTime(currentTime, true);
        player.calcLayout("resize");
        player.update(0);
        contentVisible.value = true;
        wakeRaf();
      }, 60);
    });
    containerObserver.observe(wrapperRef.value);
  }

  await nextTick();
  await nextFrame();
  // RAF 回调先于 ResizeObserver，再等一帧让 Core 获得容器尺寸
  await nextFrame();
  if (playerRef.value !== player) return;

  const currentTime = Math.round(props.initialTime);
  if (props.playing) player.resume();
  else player.pause();
  // 等待期间可能更新歌词，使用此时的最新数据避免再次重建视图
  pendingLyrics = null;
  player.setLyricLines(processedLyrics.value, currentTime);
  player.setCurrentTime(currentTime, true);
  player.update(0);
  processLyricLanguage(player);
  initialized.value = true;
  contentVisible.value = true;
  wakeRaf();
  emit("ready");
});

onUnmounted(() => {
  clearResizeLayoutTimer();
  containerObserver?.disconnect();
  containerObserver = null;
  document.removeEventListener("visibilitychange", handleVisibility);
  clearIdlePauseTimer();
  pauseRaf();
  initialized.value = false;
  contentVisible.value = false;
  if (playerRef.value) {
    playerRef.value.removeEventListener("line-click", handleLineClick);
    playerRef.value.dispose();
    playerRef.value = undefined;
    bottomLineEl.value = undefined;
  }
});

// 同步播放/冻结状态到 Core 及渲染循环：暂停期间收敛完毕后自动停止 RAF 节省 CPU/GPU
watchEffect(() => {
  const player = playerRef.value;
  if (!player || !initialized.value) return;

  const playing = props.playing;
  const frozen = isFrozen.value;
  const hidden = isPageHidden.value; // 使用响应式隐藏状态

  if (!frozen && !hidden) {
    if (playing) {
      clearIdlePauseTimer();
      resumeRaf();
      player.resume();
    } else {
      player.pause();
      wakeRaf();
    }
  } else {
    clearIdlePauseTimer();
    pauseRaf();
    player.pause();
  }
});

watch(
  () => [
    props.alignPosition,
    props.wordFadeWidth,
    props.hidePassedLines,
    props.enableBlur,
    props.bgAlwaysBelow,
    settings.lyric.useAMSpring,
    settings.lyric.amllTextAutospace,
    settings.lyric.amllVerticalSpringMass,
    settings.lyric.amllVerticalSpringDamping,
    settings.lyric.amllVerticalSpringStiffness,
    settings.lyric.amllVerticalSpringSoft,
    settings.lyric.amllScaleSpringMass,
    settings.lyric.amllScaleSpringDamping,
    settings.lyric.amllScaleSpringStiffness,
    settings.lyric.amllScaleSpringSoft,
  ],
  () => {
    syncPlayerOptions();
    wakeRaf();
  },
);

// 监听处理完的歌词数据变动
watch(processedLyrics, (newLyrics) => {
  if (!playerRef.value) return;
  if (!initialized.value || isFrozen.value) {
    pendingLyrics = newLyrics;
  } else {
    const currentTime = getCurrentTime() + status.lyricOffsetMs;
    playerRef.value.setLyricLines(newLyrics, currentTime);
    playerRef.value.update(0);
    processLyricLanguage();
    contentVisible.value = true;
    wakeRaf();
  }
});

// 监听歌词优化配置变动并更新 Core（监听原始布尔数组替代 deep 监听对象，消除无谓深遍历）
watch(
  [
    () => settings.lyric.amllCleanUnintentionalOverlaps,
    () => settings.lyric.amllTryAdvanceStartTime,
    () => settings.lyric.amllSyncMainAndBackgroundLines,
    () => settings.lyric.amllNormalizeSpaces,
    () => settings.lyric.amllResetLineTimestamps,
  ],
  ([
    cleanUnintentionalOverlaps,
    tryAdvanceStartTime,
    syncMainAndBackgroundLines,
    normalizeSpaces,
    resetLineTimestamps,
  ]) => {
    if (!playerRef.value) return;
    playerRef.value.setOptimizeOptions({
      cleanUnintentionalOverlaps,
      tryAdvanceStartTime,
      syncMainAndBackgroundLines,
      normalizeSpaces,
      resetLineTimestamps,
    });
    if (processedLyrics.value.length > 0 && !isFrozen.value) {
      processLyricLanguage();
    }
  },
);

// 主播放器事件驱动的时间同步接口
const setCurrentTime = (time: number, isSeek?: boolean) => {
  const player = playerRef.value;
  if (!player) return;
  const timelineChanged = player.setCurrentTime(time, isSeek);
  if (timelineChanged || isSeek || (!isRafActive.value && !player.isIdle())) {
    wakeRaf();
  }
};

// 隐藏界面或休眠时调用
const freeze = () => {
  clearIdlePauseTimer();
  isFrozen.value = true;
};

// 恢复播放和滚动测量
const resume = () => {
  if (!initialized.value) {
    isFrozen.value = false;
    return;
  }
  if (pendingLyrics) {
    const currentTime = getCurrentTime() + status.lyricOffsetMs;
    playerRef.value?.setLyricLines(pendingLyrics, currentTime);
    playerRef.value?.update(0);
    processLyricLanguage();
    pendingLyrics = null;
  }
  isFrozen.value = false;
  if (initialized.value) contentVisible.value = true;
  wakeRaf();
};

defineExpose({
  setCurrentTime,
  freeze,
  resume,
  lyricPlayer: playerRef,
});
</script>

<template>
  <div
    ref="wrapperRef"
    class="amll-lyrics-container"
    :class="[
      contentVisible ? 'is-visible' : '',
      appleMusicBlend ? 'is-apple-music-blend' : '',
      props.portrait ? 'is-portrait' : '',
    ]"
    @wheel.passive="wakeRaf(1000)"
    @pointerdown.passive="wakeRaf(1000)"
    @touchstart.passive="wakeRaf(1000)"
    @pointerenter.passive="wakeOnHover"
    @pointerleave.passive="wakeOnHover"
  />
  <Teleport v-if="bottomLineEl" :to="bottomLineEl">
    <slot name="bottom">
      <LyricCredit />
    </slot>
  </Teleport>
</template>

<style scoped>
.amll-lyrics-container {
  width: 100%;
  height: 100%;
  position: relative;
  overflow: hidden;
  contain: layout style;
  user-select: none;
  opacity: 0;
  transition: opacity 120ms cubic-bezier(0.2, 0, 0, 1);
}

.amll-lyrics-container.is-visible {
  opacity: 1;
}

:deep(.amll-lyric-player) {
  --amll-lp-font-size: 1em;
  --amll-lp-color: var(--lp-color, #fff);
  width: 100%;
  height: 100%;
}

/* Apple Music 混合模式：当前行已唱与正唱文字严格纯白 #ffffff，未唱与非当前行采用半透明白色与封面柔和融合，且禁用低层副本在激活行显示以避免重影 */
.amll-lyrics-container.is-apple-music-blend :deep(.amll-lyric-player) {
  mix-blend-mode: normal !important;
  --amll-lp-color: #ffffff;
}

.amll-lyrics-container.is-apple-music-blend :deep([class*="lyricLineWrapper"][data-amll-active]) {
  opacity: 1 !important;
}

.amll-lyrics-container.is-apple-music-blend :deep([class*="lyricLine"]) {
  --bright-mask-alpha: 0.34;
  --dark-mask-alpha: 0.34;
  color: #ffffff !important;
  mix-blend-mode: normal !important;
  text-shadow: none !important;
}

.amll-lyrics-container.is-apple-music-blend :deep([class*="lyricLine"][class*="gradientMask"]),
.amll-lyrics-container.is-apple-music-blend :deep([class*="lyricLine"][class*="active"]) {
  --bright-mask-alpha: 1 !important;
  --dark-mask-alpha: 0.42;
  opacity: 1 !important;
}

.amll-lyrics-container.is-apple-music-blend :deep([class*="lyricMainLineBright"]),
.amll-lyrics-container.is-apple-music-blend :deep([class*="lyricMainLineDim"]) {
  mix-blend-mode: normal !important;
  color: #ffffff !important;
  text-shadow: none !important;
  transition: opacity 0.28s ease-out;
}

.amll-lyrics-container.is-apple-music-blend :deep([class*="lyricMainLineBright"]) {
  position: relative !important;
  z-index: 2 !important;
  --bright-mask-alpha: 1;
  --dark-mask-alpha: 0.42;
  opacity: 0 !important;
}

.amll-lyrics-container.is-apple-music-blend :deep([class*="lyricMainLineDim"]) {
  z-index: 1 !important;
  opacity: 0.36 !important;
}

/* 竖屏歌词页压低非当前行不透明度（约 0.28），拉开与当前演唱句的视觉层次 */
.amll-lyrics-container.is-portrait.is-apple-music-blend
  :deep([class*="lyricLine"]:not([class*="gradientMask"]):not([class*="active"])) {
  --bright-mask-alpha: 0.28;
  --dark-mask-alpha: 0.28;
}

.amll-lyrics-container.is-portrait.is-apple-music-blend
  :deep([class*="lyricLine"]:not([class*="gradientMask"]) > [class*="lyricMainLineDim"]) {
  opacity: 0.28 !important;
}

.amll-lyrics-container.is-portrait:not(.is-apple-music-blend)
  :deep([class*="lyricLine"]:not([class*="gradientMask"]) > [class*="lyricMainLineDim"]) {
  opacity: 0.28;
}

.amll-lyrics-container.is-apple-music-blend
  :deep([class*="gradientMask"] > [class*="lyricMainLineBright"]) {
  opacity: 1 !important;
}

.amll-lyrics-container.is-apple-music-blend
  :deep([class*="gradientMask"] > [class*="lyricMainLineDim"]) {
  opacity: 0 !important;
}

.amll-lyrics-container.is-apple-music-blend :deep([class*="lyricSubLine"]) {
  opacity: 0.36 !important;
  color: #ffffff !important;
  mix-blend-mode: normal !important;
  text-shadow: none !important;
}

.amll-lyrics-container.is-apple-music-blend
  :deep([class*="gradientMask"] > [class*="lyricSubLine"]) {
  opacity: 0.55 !important;
  color: #ffffff !important;
  mix-blend-mode: normal !important;
}

.amll-lyrics-container.is-apple-music-blend :deep([class*="lyricBgLine"]) {
  font-weight: inherit;
}

.amll-lyrics-container.is-apple-music-blend :deep([class*="lyricBgLine"][class*="gradientMask"]),
.amll-lyrics-container.is-apple-music-blend :deep([class*="lyricBgLine"][class*="active"]) {
  --bright-mask-alpha: 1 !important;
  --dark-mask-alpha: 0.48 !important;
  opacity: 1 !important;
}

.amll-lyrics-container.is-apple-music-blend
  :deep([class*="lyricBgLine"][class*="gradientMask"] > [class*="lyricMainLineBright"]),
.amll-lyrics-container.is-apple-music-blend
  :deep([class*="lyricBgLine"][class*="active"]:not([class*="gradientMask"])) {
  opacity: 0.78 !important;
  color: #ffffff !important;
  --bright-mask-alpha: 1 !important;
  --dark-mask-alpha: 0.48 !important;
}

.amll-lyrics-container.is-apple-music-blend
  :deep([class*="lyricBgLine"]:not([class*="gradientMask"]) > [class*="lyricMainLineDim"]) {
  opacity: 0.38 !important;
}

.amll-lyrics-container.is-apple-music-blend
  :deep([class*="lyricBgLine"][class*="gradientMask"] > [class*="lyricMainLineDim"]) {
  opacity: 0 !important;
}

/* AMLL core 将副行字号硬编码为 max(.5em, 10px)，此处改用应用侧配置（背景人声翻译按 0.72em 缩放跟随） */
:deep([class*="lyricSubLine"]) {
  font-size: var(--lp-sub-font-size, max(0.5em, 10px));
}

:deep([class*="lyricBgLine"][class*="gradientMask"] > [class*="lyricMainLineBright"]) {
  opacity: 0.78;
  --dark-mask-alpha: 0.48;
}

:deep([class*="gradientMask"] > [class*="lyricSubLine"]) {
  opacity: 0.55;
}

:deep([class*="lyricBgLine"] [class*="lyricSubLine"]) {
  font-size: max(0.72em, 10px) !important;
  opacity: 0.34 !important;
}

:deep([class*="lyricBgLine"][class*="gradientMask"] > [class*="lyricSubLine"]),
.amll-lyrics-container.is-apple-music-blend
  :deep([class*="lyricBgLine"][class*="gradientMask"] > [class*="lyricSubLine"]) {
  opacity: 0.55 !important;
  color: #ffffff !important;
}

:deep(:lang(zh)) {
  font-family: var(--lyric-font-zh, inherit);
}

:deep(:lang(ja)) {
  font-family: var(--lyric-font-ja, inherit);
}

:deep(:lang(ko)) {
  font-family: var(--lyric-font-ko, inherit);
}

:deep(:lang(und-Latn)) {
  font-family: var(--lyric-font-latin, inherit);
}

:deep(.lp-line.lp-credit) {
  position: absolute !important;
  left: 0 !important;
  width: 100% !important;
  max-width: 100% !important;
  box-sizing: border-box !important;
  margin: 0 !important;
  padding-top: 0.5em !important;
  padding-left: var(--lyric-line-padding-x, 1em) !important;
  padding-right: var(--lyric-line-padding-x, 1em) !important;
  text-align: left !important;
  display: flex !important;
  align-items: center !important;
  justify-content: flex-start !important;
  font-size: inherit !important;
  line-height: 1.4 !important;
  pointer-events: auto !important;
  z-index: 10 !important;
  background: none !important;
  background-color: transparent !important;
  box-shadow: none !important;
  border: none !important;
  outline: none !important;
  contain: none !important;
  overflow: visible !important;
}

:deep(.lp-line.lp-credit:hover),
:deep(.lp-line.lp-credit:active),
:deep([class*="bottomLine"]),
:deep([class*="bottomLine"]:hover),
:deep([class*="bottomLine"]:active) {
  background: none !important;
  background-color: transparent !important;
  box-shadow: none !important;
  border: none !important;
  outline: none !important;
}

@media (max-width: 990px) {
  :deep(.lp-line.lp-credit) {
    padding-left: var(--lyric-line-padding-x, 1em) !important;
    padding-right: var(--lyric-line-padding-x, 1em) !important;
  }
}
</style>
