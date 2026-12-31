<script setup lang="ts">
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { usePlaybackTime } from "@/composables/usePlaybackTime";
import { getCurrentTime } from "@/services/playback";
import Lyrics from "@/components/player/Lyrics/index.vue";
import * as player from "@/core/player";
import { useFullPlayer } from "../context";

const props = withDefaults(
  defineProps<{
    /** 当前布局下歌词区域是否可见 */
    visible: boolean;
    /** 覆盖逐行模糊开关 */
    enableBlur?: boolean;
    /** 竖屏紧凑排版，按视口宽度自适应歌词字号 */
    portrait?: boolean;
    /** 布局限定的激活行对齐上限（如 Apple 布局对标正版顶部焦点位） */
    alignPositionCap?: number;
  }>(),
  {
    enableBlur: undefined,
    portrait: false,
    alignPositionCap: undefined,
  },
);

const status = useStatusStore();
const media = useMediaStore();
const settings = useSettingsStore();
const { lyricMounted, contentActive, onLyricReady } = useFullPlayer();

const lyricRef = shallowRef<InstanceType<typeof Lyrics>>();
const initialLyricTimeMs = ref(0);
const hasLyric = computed(() => media.parsedLyric.length > 0 || media.lyricLoading);

/** 检测当前歌词是否包含逐字时间轴；纯逐行 LRC 降低同步节流频率以减轻主线程压力，视觉零差异 */
const hasWordTiming = computed(() => {
  const lines = media.parsedLyric;
  const sampleCount = Math.min(lines.length, 24);
  for (let i = 0; i < sampleCount; i++) {
    const words = lines[i]?.words;
    if (words && words.length > 1) return true;
  }
  return false;
});

/**
 * 读取叠加单曲偏移后的歌词时间
 * @returns 歌词时间（毫秒）
 */
const lyricTimeMs = (): number => getCurrentTime() + status.lyricOffsetMs;

let lastSentLyricMs = -1;
const { start: startTick, stop: stopTick } = usePlaybackTime((currentMs) => {
  if (!status.trackLoading && !media.lyricLoading) {
    const seeking = player.isSeeking();
    const targetMs = currentMs + status.lyricOffsetMs;
    const minStepMs = hasWordTiming.value ? 8 : 48;
    if (!seeking && Math.abs(targetMs - lastSentLyricMs) < minStepMs) return;
    lastSentLyricMs = targetMs;
    lyricRef.value?.setCurrentTime(targetMs, seeking);
  }
});

/** 仅在歌词实际可见时推送时间并运行渲染器；暂停期间停掉高频 RAF，仅在手动拖动进度或偏移时同步 */
const syncActivity = (): void => {
  if (lyricMounted.value && contentActive.value && props.visible) {
    lastSentLyricMs = -1;
    lyricRef.value?.setCurrentTime(lyricTimeMs());
    lyricRef.value?.resume();
    if (status.isPlaying) startTick();
    else stopTick();
  } else {
    stopTick();
    lyricRef.value?.freeze();
  }
};

watch([lyricMounted, contentActive, () => props.visible, () => status.isPlaying], syncActivity, {
  flush: "post",
});

// 暂停状态下拖动进度条或调节歌词偏移时单次同步目标时间
watch([() => status.position, () => status.lyricOffsetMs], () => {
  if (status.isPlaying || !lyricMounted.value || !contentActive.value || !props.visible) return;
  const targetMs = lyricTimeMs();
  lastSentLyricMs = targetMs;
  lyricRef.value?.setCurrentTime(targetMs, true);
});

/** 引擎完成首次布局后同步运行状态并通知壳层 */
const onReady = (): void => {
  syncActivity();
  onLyricReady();
};

// 挂载前记录初始时间；布局切换重建时同样生效。无歌词时引擎不会挂载，直接按就绪处理
watch(
  lyricMounted,
  (mounted) => {
    if (!mounted) return;
    initialLyricTimeMs.value = lyricTimeMs();
    if (!hasLyric.value) onLyricReady();
  },
  { immediate: true },
);

watch(hasLyric, (value) => {
  if (!lyricMounted.value) return;
  if (value) {
    initialLyricTimeMs.value = lyricTimeMs();
    return;
  }
  onLyricReady();
});

// 歌词变化时先推送精确时间
watch(
  () => media.parsedLyric,
  () => lyricRef.value?.setCurrentTime(lyricTimeMs()),
);

// 切换歌词引擎时，重新计算初始并推送时间
watch(
  () => settings.lyric.engine,
  () => {
    initialLyricTimeMs.value = lyricTimeMs();
    nextTick(syncActivity);
  },
);

const handleLyricSeek = async (timeMs: number): Promise<void> => {
  await player.seek(timeMs);
  if (!status.isPlaying) await player.play();
};

const lyricFontSize = computed(() => {
  const mainSize =
    props.portrait && !settings.lyric.mergePortraitFontSize
      ? settings.lyric.portraitFontSize
      : settings.lyric.fontSize;
  if (props.portrait) {
    // 竖屏下对齐正版 iOS 27 iPhone Apple Music（min(8.2vw, 3.65vh)，430×932 约 34px，393×852 约 31.1px）
    return settings.lyric.adaptiveFontSize
      ? `clamp(22px, calc((${mainSize} / 48) * min(8.2vw, 3.65vh)), ${Math.round(mainSize * 1.15)}px)`
      : `${Math.round(mainSize * 0.78)}px`;
  }
  return settings.lyric.adaptiveFontSize
    ? `clamp(24px, calc(${mainSize} / 860 * 100vh), ${Math.round(mainSize * 1.15)}px)`
    : `${mainSize}px`;
});

const lyricSubFontSize = computed(() => {
  if (settings.lyric.translationFontSizeFollowMain) {
    return props.portrait ? "max(0.52em, 14px)" : "max(0.5em, 12px)";
  }
  const subSize =
    props.portrait && !settings.lyric.mergePortraitFontSize
      ? settings.lyric.portraitTranslationFontSize
      : settings.lyric.translationFontSize;
  if (props.portrait) {
    return settings.lyric.adaptiveFontSize
      ? `clamp(13px, calc((${subSize} / 24) * min(4.4vw, 2.08vh)), ${Math.round(subSize * 1.15)}px)`
      : `${Math.round(subSize * 0.78)}px`;
  }
  return settings.lyric.adaptiveFontSize
    ? `max(12px, calc(${subSize} / 860 * 100vh))`
    : `${subSize}px`;
});

const effectiveFontWeight = computed(() => settings.lyric.fontWeight);

/** 缓存歌词容器样式对象，避免无关状态更新时重复分配内联样式对象 */
const lyricAreaStyle = computed(() => {
  const isAppleBlend = settings.lyric.lyricBlendMode === "apple-music";
  return {
    "--lp-credit-opacity": "1",
    "--lp-sub-font-size": lyricSubFontSize.value,
    "--lp-color": isAppleBlend ? "#ffffff" : undefined,
    "--lp-sub-opacity": isAppleBlend ? "0.36" : undefined,
    "--amll-lp-color": isAppleBlend ? "#ffffff" : undefined,
    fontWeight: String(effectiveFontWeight.value),
    lineHeight: props.portrait ? "1.22" : undefined,
    fontFamily: settings.lyric.fontFamily || undefined,
    "--lyric-font-zh": settings.lyric.fontFamilyChinese || undefined,
    "--lyric-font-ja": settings.lyric.fontFamilyJapanese || undefined,
    "--lyric-font-ko": settings.lyric.fontFamilyKorean || undefined,
    "--lyric-font-latin": settings.lyric.fontFamilyLatin || undefined,
    mixBlendMode: (isAppleBlend ? "normal" : settings.lyric.lyricBlendMode) as
      "normal" | "screen" | "plus-lighter",
  };
});
</script>

<template>
  <!-- 字号设在外层，让布局插入的头部信息与歌词同比缩放 -->
  <div class="relative flex-1 min-h-0 flex flex-col" :style="{ fontSize: lyricFontSize }">
    <slot name="header" />
    <div
      data-player-layout="lyric"
      :data-lyric-blend="settings.lyric.lyricBlendMode"
      :data-portrait="props.portrait ? 'true' : undefined"
      class="lyric-area relative flex-1 min-h-0"
      :style="lyricAreaStyle"
    >
      <Lyrics
        v-if="lyricMounted && hasLyric"
        ref="lyricRef"
        :lyric-lines="media.parsedLyric"
        :initial-time="initialLyricTimeMs"
        :playing="status.isPlaying"
        :enable-blur="props.enableBlur"
        :portrait="props.portrait"
        :align-position-cap="props.alignPositionCap"
        @seek="handleLyricSeek"
        @ready="onReady"
      />
      <div
        v-else-if="lyricMounted"
        class="w-full h-full flex items-center justify-center text-cover/30"
      >
        暂无歌词
      </div>
    </div>
  </div>
</template>

<style scoped>
.lyric-area {
  contain: layout style;
  text-shadow: 0 2px 10px rgba(0, 0, 0, 0.22);
  -webkit-mask-image: linear-gradient(
    180deg,
    rgba(0, 0, 0, 0) 0%,
    rgba(0, 0, 0, 0.36) 2.5%,
    rgba(0, 0, 0, 0.86) 6.5%,
    #000 10.5%,
    #000 74%,
    rgba(0, 0, 0, 0.82) 82%,
    rgba(0, 0, 0, 0.44) 90%,
    rgba(0, 0, 0, 0.12) 96%,
    rgba(0, 0, 0, 0) 100%
  );
  mask-image: linear-gradient(
    180deg,
    rgba(0, 0, 0, 0) 0%,
    rgba(0, 0, 0, 0.36) 2.5%,
    rgba(0, 0, 0, 0.86) 6.5%,
    #000 10.5%,
    #000 74%,
    rgba(0, 0, 0, 0.82) 82%,
    rgba(0, 0, 0, 0.44) 90%,
    rgba(0, 0, 0, 0.12) 96%,
    rgba(0, 0, 0, 0) 100%
  );
}

/* 竖屏歌词页拉柔顶部渐隐并延展底部可视区间至进度条上方，消除中下段空白断层 */
.lyric-area[data-portrait="true"] {
  -webkit-mask-image: linear-gradient(
    180deg,
    rgba(0, 0, 0, 0) 0%,
    rgba(0, 0, 0, 0) 1.5%,
    rgba(0, 0, 0, 0.28) 6.5%,
    rgba(0, 0, 0, 0.72) 12%,
    #000 17%,
    #000 78%,
    rgba(0, 0, 0, 0.82) 85%,
    rgba(0, 0, 0, 0.46) 92%,
    rgba(0, 0, 0, 0.14) 97%,
    rgba(0, 0, 0, 0) 100%
  );
  mask-image: linear-gradient(
    180deg,
    rgba(0, 0, 0, 0) 0%,
    rgba(0, 0, 0, 0) 1.5%,
    rgba(0, 0, 0, 0.28) 6.5%,
    rgba(0, 0, 0, 0.72) 12%,
    #000 17%,
    #000 78%,
    rgba(0, 0, 0, 0.82) 85%,
    rgba(0, 0, 0, 0.46) 92%,
    rgba(0, 0, 0, 0.14) 97%,
    rgba(0, 0, 0, 0) 100%
  );
}

/* 竖屏歌词内置 16px 水平防裁缓冲（与外层 calc(8.5vw - 16px) 抵消，保持严格 8.5vw 对齐且间奏三点 1.25× 呼吸缩放不被截断） */
.lyric-area[data-portrait="true"] :deep(.amll-lyric-player) {
  --lyric-line-padding-x: 16px !important;
}

.lyric-area[data-portrait="true"] :deep(.lp-root) {
  --lp-line-padding: 0.56em 16px !important;
}

.lyric-area[data-lyric-blend="apple-music"] {
  text-shadow: none !important;
  isolation: auto;
}

.lyric-area[data-lyric-blend="apple-music"] :deep(.lp-line) {
  mix-blend-mode: normal;
}

.lyric-area[data-lyric-blend="apple-music"] :deep(.lp-line.active) {
  mix-blend-mode: normal;
  opacity: 1 !important;
  color: #ffffff !important;
  --ba: 1 !important;
}

.lyric-area[data-lyric-blend="apple-music"] :deep(.lp-line.active .lp-sub) {
  color: rgba(255, 255, 255, 0.55) !important;
  opacity: 1 !important;
}
</style>
