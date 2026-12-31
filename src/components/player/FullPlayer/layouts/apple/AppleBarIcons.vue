<script setup lang="ts">
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useFullPlayer } from "../../context";

/**
 * Apple Music 风格底栏按钮条
 * 横屏：左下隔空投送，右下歌词 + 播放列表（按 SVG 实际墨迹占比精确校准尺寸，采用 plus-lighter 透色混合）
 * 竖屏：歌词左、隔空投送中、播放列表右，三图标精确对齐正版 iPhone 20.8% / 50% / 79.2% 水平锚点
 * 沉浸模式下保持可见
 */

const props = withDefaults(
  defineProps<{
    /** 横屏分居左右底角；竖屏三图标等距居中 */
    mode?: "landscape" | "portrait";
  }>(),
  { mode: "landscape" },
);

const { t } = useI18n();
const status = useStatusStore();
const media = useMediaStore();
const { showLyric } = storeToRefs(status);
const { onBarEnter, onBarLeave } = useFullPlayer();

const hasLyric = computed(() => media.parsedLyric.length > 0 || media.lyricLoading);
const lyricVisible = computed(() => showLyric.value && hasLyric.value && !status.fullQueueOpen);

/** 开关歌词：队列打开时先收起队列 */
const toggleLyric = (): void => {
  if (status.fullQueueOpen) {
    status.fullQueueOpen = false;
    showLyric.value = true;
    return;
  }
  showLyric.value = !showLyric.value;
};
</script>

<template>
  <!-- 竖屏（iPhone iOS 27 Apple Music）：w-[82.5vw] 居中三列使中心精确落在 22.5% / 50.0% / 77.5%，尺寸匹配正版 iOS 27 -->
  <div
    v-if="props.mode === 'portrait'"
    data-player-layout="bottom-bar"
    class="app-no-drag grid grid-cols-3 items-center justify-items-center w-[82.5vw] max-w-[490px] mx-auto"
    @mouseenter="onBarEnter"
    @mouseleave="onBarLeave"
  >
    <SButton
      type="cover"
      variant="text"
      size="auto"
      class="apple-bar-vibrant size-[clamp(36px,min(9.4vw,4.2vh),48px)] p-0 inline-flex items-center !justify-center transition-[opacity,transform,color] duration-200 active:scale-90"
      :class="
        !hasLyric
          ? 'text-white/[0.24]'
          : lyricVisible
            ? 'text-white/[0.58] hover:text-white/[0.74]'
            : 'text-white/[0.48] hover:text-white/[0.72]'
      "
      :disabled="!hasLyric"
      :aria-label="t('player.lyric')"
      :aria-pressed="lyricVisible"
      @click="toggleLyric"
    >
      <IconSpAmLyricsActive v-if="lyricVisible" class="size-[clamp(34px,min(8.8vw,3.95vh),46px)]" />
      <IconSpAmLyrics v-else class="size-[clamp(26px,min(7.0vw,3.25vh),38px)]" />
    </SButton>

    <SButton
      type="cover"
      variant="text"
      size="auto"
      class="apple-bar-vibrant size-[clamp(36px,min(9.4vw,4.2vh),48px)] p-0 inline-flex items-center !justify-center text-white/[0.48] pointer-events-none"
      :aria-label="t('player.airdrop')"
      :title="t('player.airdrop')"
      tabindex="-1"
      aria-disabled="true"
    >
      <IconSpAmAirdrop class="size-[clamp(27px,min(7.4vw,3.35vh),40px)]" />
    </SButton>

    <SButton
      v-if="!status.fmMode"
      type="cover"
      variant="text"
      size="auto"
      class="apple-bar-vibrant size-[clamp(36px,min(9.4vw,4.2vh),48px)] p-0 inline-flex items-center !justify-center transition-[opacity,transform,color] duration-200 active:scale-90"
      :class="
        status.fullQueueOpen
          ? 'text-white/[0.58] hover:text-white/[0.74]'
          : 'text-white/[0.48] hover:text-white/[0.72]'
      "
      :aria-label="t('playlist.title')"
      :aria-pressed="status.fullQueueOpen"
      @click="status.fullQueueOpen = !status.fullQueueOpen"
    >
      <IconSpAmPlaylistActive
        v-if="status.fullQueueOpen"
        class="size-[clamp(34px,min(8.8vw,3.95vh),46px)]"
      />
      <IconSpAmPlaylist v-else class="size-[clamp(27px,min(7.2vw,3.35vh),40px)]" />
    </SButton>
    <span v-else aria-hidden="true" />
  </div>

  <!-- 横屏（iPadOS 26/27 / 桌面）：隔空投送外弧左缘光学齐平左喇叭与进度条左缘，右侧歌词/队列等比适配高 DPI 并与右上工具栏右缘对齐 -->
  <div
    v-else
    data-player-layout="bottom-bar"
    class="app-no-drag flex w-full items-center justify-between"
    @mouseenter="onBarEnter"
    @mouseleave="onBarLeave"
  >
    <SButton
      type="cover"
      variant="text"
      size="auto"
      class="apple-bar-vibrant apple-airplay-landscape h-[clamp(24px,4.2vh,42px)] p-0 inline-flex items-center !justify-start text-white/[0.46] pointer-events-none"
      :aria-label="t('player.airdrop')"
      :title="t('player.airdrop')"
      tabindex="-1"
      aria-disabled="true"
    >
      <IconSpAmAirdrop class="apple-airplay-svg shrink-0" />
    </SButton>

    <div class="flex items-center gap-[clamp(8px,1.35vw,18px)]">
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="apple-bar-vibrant size-[clamp(24px,4.4vh,42px)] p-0 inline-flex items-center !justify-center transition-[opacity,transform,color] duration-200 active:scale-90"
        :class="
          !hasLyric
            ? 'text-white/[0.24]'
            : lyricVisible
              ? 'text-white/[0.58] hover:text-white/[0.74]'
              : 'text-white/[0.46] hover:text-white/[0.72]'
        "
        :disabled="!hasLyric"
        :aria-label="t('player.lyric')"
        :aria-pressed="lyricVisible"
        @click="toggleLyric"
      >
        <IconSpAmLyricsActive v-if="lyricVisible" class="size-[clamp(22px,4.3vh,42px)]" />
        <IconSpAmLyrics v-else class="size-[clamp(19px,3.6vh,36px)]" />
      </SButton>

      <SButton
        v-if="!status.fmMode"
        type="cover"
        variant="text"
        size="auto"
        class="apple-bar-vibrant size-[clamp(26px,4.2vh,40px)] p-0 inline-flex items-center !justify-center transition-[opacity,transform,color] duration-200 active:scale-90"
        :class="
          status.fullQueueOpen
            ? 'text-white/[0.58] hover:text-white/[0.74]'
            : 'text-white/[0.46] hover:text-white/[0.72]'
        "
        :aria-label="t('playlist.title')"
        :aria-pressed="status.fullQueueOpen"
        @click="status.fullQueueOpen = !status.fullQueueOpen"
      >
        <IconSpAmPlaylistActive v-if="status.fullQueueOpen" class="size-[clamp(22px,4.2vh,40px)]" />
        <IconSpAmPlaylist v-else class="size-[clamp(19px,3.6vh,36px)]" />
      </SButton>
    </div>
  </div>
</template>

<style scoped>
/* 与进度条/音量条共用 plus-lighter 混合，在任意动态背景上呈现原生通透层次 */
.apple-bar-vibrant {
  mix-blend-mode: plus-lighter;
}

/* 补偿 am-airdrop.svg 左侧 11.86/64 (18.5%) 内边距，让隔空投送最外弧左缘严格齐平上方进度条与小喇叭 */
.apple-airplay-svg {
  --airplay-size: clamp(20px, 3.55vh, 35px);
  width: var(--airplay-size);
  height: var(--airplay-size);
  margin-left: calc(var(--airplay-size) * -0.185);
}
</style>
