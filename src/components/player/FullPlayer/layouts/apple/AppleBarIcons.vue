<script setup lang="ts">
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useFullPlayer } from "../../context";

/**
 * Apple Music 风格底栏按钮条
 * 横屏：左下隔空投送，右下歌词 + 播放列表
 * 竖屏：歌词左、隔空投送中、播放列表右，三图标居中均分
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
  <!-- 竖屏（iPhone Apple Music）：左歌词、中隔空投送、右播放列表，与上方三键 26% / 50% / 74% 垂直居中对齐 -->
  <div
    v-if="props.mode === 'portrait'"
    data-player-layout="bottom-bar"
    class="app-no-drag grid grid-cols-3 items-center justify-items-center w-[72vw] max-w-[340px] mx-auto"
    @mouseenter="onBarEnter"
    @mouseleave="onBarLeave"
  >
    <SButton
      type="cover"
      variant="text"
      size="auto"
      class="p-1.5 transition-[opacity,transform] duration-200 active:scale-90 text-white"
      :class="
        !hasLyric
          ? 'opacity-35'
          : lyricVisible
            ? 'opacity-100'
            : 'opacity-[0.72] hover:opacity-95'
      "
      :disabled="!hasLyric"
      :aria-label="t('player.lyric')"
      :aria-pressed="lyricVisible"
      @click="toggleLyric"
    >
      <IconSpAmLyricsActive v-if="lyricVisible" class="size-[30px]" />
      <IconSpAmLyrics v-else class="size-[30px]" />
    </SButton>

    <SButton
      type="cover"
      variant="text"
      size="auto"
      class="p-1.5 text-white opacity-[0.72] pointer-events-none"
      :aria-label="t('player.airdrop')"
      :title="t('player.airdrop')"
      tabindex="-1"
      aria-disabled="true"
    >
      <IconSpAmAirdrop class="size-[29px]" />
    </SButton>

    <SButton
      v-if="!status.fmMode"
      type="cover"
      variant="text"
      size="auto"
      class="p-1.5 transition-[opacity,transform] duration-200 active:scale-90 text-white"
      :class="status.fullQueueOpen ? 'opacity-100' : 'opacity-[0.72] hover:opacity-95'"
      :aria-label="t('playlist.title')"
      :aria-pressed="status.fullQueueOpen"
      @click="status.fullQueueOpen = !status.fullQueueOpen"
    >
      <IconSpAmPlaylistActive v-if="status.fullQueueOpen" class="size-[29px]" />
      <IconSpAmPlaylist v-else class="size-[29px]" />
    </SButton>
    <span v-else aria-hidden="true" />
  </div>

  <!-- 横屏（iPadOS / 桌面）：左下隔空投送，右下歌词 + 播放列表 -->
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
      class="opacity-55 pointer-events-none"
      :aria-label="t('player.airdrop')"
      :title="t('player.airdrop')"
      tabindex="-1"
      aria-disabled="true"
    >
      <IconSpAmAirdrop class="size-9.5" />
    </SButton>

    <div class="flex items-center gap-4">
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="transition-[opacity,transform] duration-200 active:scale-90"
        :class="
          !hasLyric
            ? 'opacity-30'
            : lyricVisible
              ? 'opacity-85 hover:opacity-95'
              : 'opacity-55 hover:opacity-85'
        "
        :disabled="!hasLyric"
        :aria-label="t('player.lyric')"
        :aria-pressed="lyricVisible"
        @click="toggleLyric"
      >
        <IconSpAmLyricsActive v-if="lyricVisible" class="size-10" />
        <IconSpAmLyrics v-else class="size-10" />
      </SButton>

      <SButton
        v-if="!status.fmMode"
        type="cover"
        variant="text"
        size="auto"
        class="transition-[opacity,transform] duration-200 active:scale-90"
        :class="
          status.fullQueueOpen ? 'opacity-85 hover:opacity-95' : 'opacity-55 hover:opacity-85'
        "
        :aria-label="t('playlist.title')"
        :aria-pressed="status.fullQueueOpen"
        @click="status.fullQueueOpen = !status.fullQueueOpen"
      >
        <IconSpAmPlaylistActive v-if="status.fullQueueOpen" class="size-9.5" />
        <IconSpAmPlaylist v-else class="size-9.5" />
      </SButton>
    </div>
  </div>
</template>
