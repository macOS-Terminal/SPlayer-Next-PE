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
  <!-- 竖屏（iPhone Apple Music）：w-[87.6vw] 居中三列使中心精确落在 20.8% / 50.0% / 79.2%，各图标按 SVG 墨迹比例校准 -->
  <div
    v-if="props.mode === 'portrait'"
    data-player-layout="bottom-bar"
    class="app-no-drag grid grid-cols-3 items-center justify-items-center w-[87.6vw] max-w-[520px] mx-auto"
    @mouseenter="onBarEnter"
    @mouseleave="onBarLeave"
  >
    <SButton
      type="cover"
      variant="text"
      size="auto"
      class="apple-bar-vibrant size-[clamp(40px,min(11.2vw,5.2vh),58px)] p-0 inline-flex items-center !justify-center transition-[opacity,transform,color] duration-200 active:scale-90"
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
      <IconSpAmLyricsActive v-if="lyricVisible" class="size-[clamp(38px,min(10.8vw,5.1vh),56px)]" />
      <IconSpAmLyrics v-else class="size-[clamp(30px,min(8.6vw,4.0vh),46px)]" />
    </SButton>

    <SButton
      type="cover"
      variant="text"
      size="auto"
      class="apple-bar-vibrant size-[clamp(40px,min(11.2vw,5.2vh),58px)] p-0 inline-flex items-center !justify-center text-white/[0.48] pointer-events-none"
      :aria-label="t('player.airdrop')"
      :title="t('player.airdrop')"
      tabindex="-1"
      aria-disabled="true"
    >
      <IconSpAmAirdrop class="size-[clamp(31px,min(9.2vw,4.2vh),48px)]" />
    </SButton>

    <SButton
      v-if="!status.fmMode"
      type="cover"
      variant="text"
      size="auto"
      class="apple-bar-vibrant size-[clamp(40px,min(11.2vw,5.2vh),58px)] p-0 inline-flex items-center !justify-center transition-[opacity,transform,color] duration-200 active:scale-90"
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
        class="size-[clamp(38px,min(10.8vw,5.1vh),56px)]"
      />
      <IconSpAmPlaylist v-else class="size-[clamp(31px,min(9.0vw,4.3vh),48px)]" />
    </SButton>
    <span v-else aria-hidden="true" />
  </div>

  <!-- 横屏（iPadOS 26 / 桌面）：精确按正版 iPadOS 实测比例缩小 AirPlay / 歌词 / 队列图标并收紧右两键间距，待播队列宽 40px 与右上 K 歌/翻译严格右缘对齐 -->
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
      class="apple-bar-vibrant size-[clamp(30px,4.4vh,42px)] p-0 inline-flex items-center !justify-center text-white/[0.46] pointer-events-none"
      :aria-label="t('player.airdrop')"
      :title="t('player.airdrop')"
      tabindex="-1"
      aria-disabled="true"
    >
      <IconSpAmAirdrop class="size-[clamp(22px,3.5vh,35px)]" />
    </SButton>

    <div class="flex items-center gap-[clamp(10px,1.35vw,18px)]">
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="apple-bar-vibrant size-[clamp(32px,4.6vh,42px)] p-0 inline-flex items-center !justify-center transition-[opacity,transform,color] duration-200 active:scale-90"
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
        <IconSpAmLyricsActive v-if="lyricVisible" class="size-[clamp(28px,4.5vh,42px)]" />
        <IconSpAmLyrics v-else class="size-[clamp(24px,3.7vh,36px)]" />
      </SButton>

      <SButton
        v-if="!status.fmMode"
        type="cover"
        variant="text"
        size="auto"
        class="apple-bar-vibrant size-[40px] p-0 inline-flex items-center !justify-center transition-[opacity,transform,color] duration-200 active:scale-90"
        :class="
          status.fullQueueOpen
            ? 'text-white/[0.58] hover:text-white/[0.74]'
            : 'text-white/[0.46] hover:text-white/[0.72]'
        "
        :aria-label="t('playlist.title')"
        :aria-pressed="status.fullQueueOpen"
        @click="status.fullQueueOpen = !status.fullQueueOpen"
      >
        <IconSpAmPlaylistActive v-if="status.fullQueueOpen" class="size-[clamp(28px,4.5vh,40px)]" />
        <IconSpAmPlaylist v-else class="size-[clamp(24px,3.8vh,36px)]" />
      </SButton>
    </div>
  </div>
</template>

<style scoped>
/* 与进度条/音量条共用 plus-lighter 混合，在任意动态背景上呈现原生通透层次 */
.apple-bar-vibrant {
  mix-blend-mode: plus-lighter;
}
</style>
