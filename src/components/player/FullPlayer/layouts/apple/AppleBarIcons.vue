<script setup lang="ts">
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useFullPlayer } from "../../context";

/**
 * Apple Music 风格底栏按钮条
 * 横屏：左下隔空投送，右下歌词 + 播放列表（激活态统一使用透明镂空圆形 SVG，透出动态背景）
 * 竖屏：歌词左、隔空投送中、播放列表右，三图标按视口比例缩放并居中均分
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
  <!-- 竖屏（iPhone Apple Music）：左歌词、中隔空投送、右播放列表，与上方三键 22.7% / 50% / 77.3% 垂直居中对齐 -->
  <div
    v-if="props.mode === 'portrait'"
    data-player-layout="bottom-bar"
    class="app-no-drag grid grid-cols-3 items-center justify-items-center w-[82vw] max-w-[480px] mx-auto"
    @mouseenter="onBarEnter"
    @mouseleave="onBarLeave"
  >
    <SButton
      type="cover"
      variant="text"
      size="auto"
      class="size-[clamp(36px,min(9.8vw,4.6vh),52px)] p-0 inline-flex items-center !justify-center transition-[opacity,transform,color] duration-200 active:scale-90"
      :class="
        !hasLyric
          ? 'text-white opacity-35'
          : lyricVisible
            ? 'text-white/[0.74] hover:text-white/[0.86]'
            : 'text-white opacity-[0.68] hover:opacity-90'
      "
      :disabled="!hasLyric"
      :aria-label="t('player.lyric')"
      :aria-pressed="lyricVisible"
      @click="toggleLyric"
    >
      <IconSpAmLyricsActive
        v-if="lyricVisible"
        class="size-[clamp(34px,min(9.5vw,4.4vh),50px)]"
      />
      <IconSpAmLyrics v-else class="size-[clamp(27px,min(8.0vw,3.85vh),42px)]" />
    </SButton>

    <SButton
      type="cover"
      variant="text"
      size="auto"
      class="size-[clamp(36px,min(9.8vw,4.6vh),52px)] p-0 inline-flex items-center !justify-center text-white opacity-[0.68] pointer-events-none"
      :aria-label="t('player.airdrop')"
      :title="t('player.airdrop')"
      tabindex="-1"
      aria-disabled="true"
    >
      <IconSpAmAirdrop class="size-[clamp(28px,min(8.4vw,3.85vh),44px)]" />
    </SButton>

    <SButton
      v-if="!status.fmMode"
      type="cover"
      variant="text"
      size="auto"
      class="size-[clamp(36px,min(9.8vw,4.6vh),52px)] p-0 inline-flex items-center !justify-center transition-[opacity,transform,color] duration-200 active:scale-90"
      :class="
        status.fullQueueOpen
          ? 'text-white/[0.74] hover:text-white/[0.86]'
          : 'text-white opacity-[0.68] hover:opacity-90'
      "
      :aria-label="t('playlist.title')"
      :aria-pressed="status.fullQueueOpen"
      @click="status.fullQueueOpen = !status.fullQueueOpen"
    >
      <IconSpAmPlaylistActive
        v-if="status.fullQueueOpen"
        class="size-[clamp(34px,min(9.5vw,4.4vh),50px)]"
      />
      <IconSpAmPlaylist v-else class="size-[clamp(29px,min(8.6vw,4.1vh),44px)]" />
    </SButton>
    <span v-else aria-hidden="true" />
  </div>

  <!-- 横屏（iPadOS 26 / 桌面）：左下隔空投送，右下歌词 + 播放列表（激活态透明镂空圆形，隐藏右下人声分离按钮） -->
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
      class="size-[clamp(32px,4.6vh,46px)] p-0 inline-flex items-center !justify-center text-white opacity-60 pointer-events-none"
      :aria-label="t('player.airdrop')"
      :title="t('player.airdrop')"
      tabindex="-1"
      aria-disabled="true"
    >
      <IconSpAmAirdrop class="size-[clamp(28px,4.15vh,42px)]" />
    </SButton>

    <div class="flex items-center gap-[clamp(14px,2.0vw,26px)]">
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="size-[clamp(34px,4.8vh,48px)] p-0 inline-flex items-center !justify-center transition-[opacity,transform,color] duration-200 active:scale-90"
        :class="
          !hasLyric
            ? 'text-white opacity-30'
            : lyricVisible
              ? 'text-white/[0.74] hover:text-white/[0.86]'
              : 'text-white opacity-[0.62] hover:opacity-90'
        "
        :disabled="!hasLyric"
        :aria-label="t('player.lyric')"
        :aria-pressed="lyricVisible"
        @click="toggleLyric"
      >
        <IconSpAmLyricsActive v-if="lyricVisible" class="size-[clamp(32px,4.65vh,46px)]" />
        <IconSpAmLyrics v-else class="size-[clamp(28px,4.0vh,40px)]" />
      </SButton>

      <SButton
        v-if="!status.fmMode"
        type="cover"
        variant="text"
        size="auto"
        class="size-[clamp(34px,4.8vh,48px)] p-0 inline-flex items-center !justify-center transition-[opacity,transform,color] duration-200 active:scale-90"
        :class="
          status.fullQueueOpen
            ? 'text-white/[0.74] hover:text-white/[0.86]'
            : 'text-white opacity-[0.62] hover:opacity-90'
        "
        :aria-label="t('playlist.title')"
        :aria-pressed="status.fullQueueOpen"
        @click="status.fullQueueOpen = !status.fullQueueOpen"
      >
        <IconSpAmPlaylistActive v-if="status.fullQueueOpen" class="size-[clamp(32px,4.65vh,46px)]" />
        <IconSpAmPlaylist v-else class="size-[clamp(28px,4.1vh,42px)]" />
      </SButton>
    </div>
  </div>
</template>
