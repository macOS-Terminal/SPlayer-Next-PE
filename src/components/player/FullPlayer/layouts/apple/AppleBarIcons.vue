<script setup lang="ts">
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useFullPlayer } from "../../context";

/**
 * Apple Music 风格底栏按钮条
 * 横屏：左下隔空投送，右下歌词 + 播放列表（激活态统一沿用竖屏圆形浅白底托）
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
  <!-- 竖屏（iPhone Apple Music）：左歌词、中隔空投送、右播放列表，与上方三键 25% / 50% / 75% 垂直居中对齐 -->
  <div
    v-if="props.mode === 'portrait'"
    data-player-layout="bottom-bar"
    class="app-no-drag grid grid-cols-3 items-center justify-items-center w-[75vw] max-w-[460px] mx-auto"
    @mouseenter="onBarEnter"
    @mouseleave="onBarLeave"
  >
    <SButton
      type="cover"
      variant="text"
      size="auto"
      class="size-[38px] p-0 inline-flex items-center !justify-center transition-[opacity,transform,background-color] duration-200 active:scale-90"
      :class="
        !hasLyric
          ? 'text-white opacity-35'
          : lyricVisible
            ? 'apple-portrait-bar-active'
            : 'text-white opacity-[0.68] hover:opacity-90'
      "
      :disabled="!hasLyric"
      :aria-label="t('player.lyric')"
      :aria-pressed="lyricVisible"
      @click="toggleLyric"
    >
      <svg
        v-if="lyricVisible"
        viewBox="0 0 64 64"
        class="size-[37px]"
        fill="rgba(20, 20, 24, 0.84)"
        aria-hidden="true"
      >
        <path
          fill-rule="evenodd"
          clip-rule="evenodd"
          d="M24.1391 50.8428C23.4 50.8428 22.8177 50.602 22.3922 50.1205C21.9779 49.6389 21.7707 48.9951 21.7707 48.1888V44.208H20.7965C19.2064 44.208 17.8234 43.8888 16.6476 43.2505C15.4718 42.6122 14.5593 41.694 13.9097 40.4959C13.2715 39.2977 12.9523 37.8588 12.9523 36.1791V23.0271C12.9523 21.3474 13.2658 19.9085 13.893 18.7103C14.5313 17.5121 15.4495 16.5939 16.6476 15.9557C17.8459 15.3061 19.2904 14.9814 20.9812 14.9814H43.002C44.704 14.9814 46.1485 15.3061 47.3355 15.9557C48.5338 16.5939 49.4464 17.5121 50.0734 18.7103C50.7117 19.9085 51.0309 21.3474 51.0309 23.0271V36.1791C51.0309 37.8588 50.7117 39.2977 50.0734 40.4959C49.4464 41.694 48.5338 42.6122 47.3355 43.2505C46.1485 43.8888 44.704 44.208 43.002 44.208H32.9238L27.2129 49.247C26.5858 49.7957 26.0427 50.1989 25.5836 50.4564C25.1357 50.7139 24.6541 50.8428 24.1391 50.8428ZM23.7863 27.8646C23.7863 26.8344 24.1335 25.9889 24.8278 25.3283C25.522 24.6676 26.3843 24.3372 27.4145 24.3372C28.579 24.3372 29.5085 24.7516 30.2028 25.5803C30.9082 26.3977 31.2609 27.4055 31.2609 28.6037C31.2609 29.6003 31.0818 30.4849 30.7234 31.2576C30.3763 32.019 29.9283 32.6629 29.3797 33.1892C28.8422 33.7155 28.2823 34.113 27.7 34.3818C27.1177 34.6505 26.597 34.7849 26.1379 34.7849C25.8803 34.7849 25.6676 34.7121 25.4996 34.5666C25.3316 34.421 25.2476 34.2307 25.2476 33.9955C25.2476 33.7939 25.3036 33.6259 25.4157 33.4916C25.5388 33.346 25.7404 33.2396 26.0203 33.1724C26.4682 33.0605 26.8938 32.8868 27.2968 32.6517C27.7112 32.4054 28.0751 32.1142 28.3887 31.7783C28.7022 31.4311 28.943 31.0392 29.1109 30.6025H28.8926C28.6686 30.8824 28.3831 31.0784 28.0359 31.1904C27.6888 31.2912 27.3193 31.3416 26.9274 31.3416C25.9867 31.3416 25.2253 31.0113 24.643 30.3505C24.0718 29.6787 23.7863 28.85 23.7863 27.8646ZM32.9238 27.8646C32.9238 26.8344 33.2654 25.9889 33.9484 25.3283C34.6427 24.6676 35.5105 24.3372 36.552 24.3372C37.7165 24.3372 38.646 24.7516 39.3403 25.5803C40.0457 26.3977 40.3984 27.4055 40.3984 28.6037C40.3984 29.6003 40.2193 30.4849 39.8609 31.2576C39.5138 32.019 39.0658 32.6629 38.5172 33.1892C37.9797 33.7155 37.4142 34.113 36.8207 34.3818C36.2384 34.6505 35.7233 34.7849 35.2754 34.7849C35.0178 34.7849 34.8051 34.7121 34.6371 34.5666C34.4691 34.421 34.3851 34.2307 34.3851 33.9955C34.3851 33.7939 34.4411 33.6259 34.5532 33.4916C34.6763 33.346 34.8835 33.2396 35.1746 33.1724C35.6113 33.0605 36.0313 32.8868 36.4343 32.6517C36.8487 32.4054 37.2126 32.1142 37.5262 31.7783C37.8397 31.4311 38.0805 31.0392 38.2484 30.6025H38.0301C37.8061 30.8824 37.5206 31.0784 37.1734 31.1904C36.8263 31.2912 36.4568 31.3416 36.0649 31.3416C35.1242 31.3416 34.3628 31.0113 33.7805 30.3505C33.2093 29.6787 32.9238 28.85 32.9238 27.8646Z"
        />
      </svg>
      <IconSpAmLyrics v-else class="size-[30px]" />
    </SButton>

    <SButton
      type="cover"
      variant="text"
      size="auto"
      class="size-[38px] p-0 inline-flex items-center !justify-center text-white opacity-[0.68] pointer-events-none"
      :aria-label="t('player.airdrop')"
      :title="t('player.airdrop')"
      tabindex="-1"
      aria-disabled="true"
    >
      <IconSpAmAirdrop class="size-[32.5px]" />
    </SButton>

    <SButton
      v-if="!status.fmMode"
      type="cover"
      variant="text"
      size="auto"
      class="size-[38px] p-0 inline-flex items-center !justify-center transition-[opacity,transform,background-color] duration-200 active:scale-90"
      :class="
        status.fullQueueOpen
          ? 'apple-portrait-bar-active'
          : 'text-white opacity-[0.68] hover:opacity-90'
      "
      :aria-label="t('playlist.title')"
      :aria-pressed="status.fullQueueOpen"
      @click="status.fullQueueOpen = !status.fullQueueOpen"
    >
      <IconSpAmPlaylist v-if="status.fullQueueOpen" class="size-[33px] text-[#141418]/85" />
      <IconSpAmPlaylist v-else class="size-[32px]" />
    </SButton>
    <span v-else aria-hidden="true" />
  </div>

  <!-- 横屏（iPadOS 26 / 桌面）：左下隔空投送，右下歌词 + 播放列表（隐藏右下人声分离按钮，保留右上 Liquid Glass K 歌按钮） -->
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
      class="size-[clamp(30px,4.2vh,38px)] p-0 inline-flex items-center !justify-center text-white opacity-60 pointer-events-none"
      :aria-label="t('player.airdrop')"
      :title="t('player.airdrop')"
      tabindex="-1"
      aria-disabled="true"
    >
      <IconSpAmAirdrop class="size-[clamp(26px,3.6vh,34px)]" />
    </SButton>

    <div class="flex items-center gap-[clamp(12px,1.5vw,22px)]">
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="size-[clamp(32px,4.4vh,40px)] p-0 inline-flex items-center !justify-center transition-[opacity,transform,background-color] duration-200 active:scale-90"
        :class="
          !hasLyric
            ? 'text-white opacity-30'
            : lyricVisible
              ? 'apple-portrait-bar-active'
              : 'text-white opacity-[0.62] hover:opacity-90'
        "
        :disabled="!hasLyric"
        :aria-label="t('player.lyric')"
        :aria-pressed="lyricVisible"
        @click="toggleLyric"
      >
        <svg
          v-if="lyricVisible"
          viewBox="0 0 64 64"
          class="size-[clamp(30px,4.1vh,38px)]"
          fill="rgba(20, 20, 24, 0.84)"
          aria-hidden="true"
        >
          <path
            fill-rule="evenodd"
            clip-rule="evenodd"
            d="M24.1391 50.8428C23.4 50.8428 22.8177 50.602 22.3922 50.1205C21.9779 49.6389 21.7707 48.9951 21.7707 48.1888V44.208H20.7965C19.2064 44.208 17.8234 43.8888 16.6476 43.2505C15.4718 42.6122 14.5593 41.694 13.9097 40.4959C13.2715 39.2977 12.9523 37.8588 12.9523 36.1791V23.0271C12.9523 21.3474 13.2658 19.9085 13.893 18.7103C14.5313 17.5121 15.4495 16.5939 16.6476 15.9557C17.8459 15.3061 19.2904 14.9814 20.9812 14.9814H43.002C44.704 14.9814 46.1485 15.3061 47.3355 15.9557C48.5338 16.5939 49.4464 17.5121 50.0734 18.7103C50.7117 19.9085 51.0309 21.3474 51.0309 23.0271V36.1791C51.0309 37.8588 50.7117 39.2977 50.0734 40.4959C49.4464 41.694 48.5338 42.6122 47.3355 43.2505C46.1485 43.8888 44.704 44.208 43.002 44.208H32.9238L27.2129 49.247C26.5858 49.7957 26.0427 50.1989 25.5836 50.4564C25.1357 50.7139 24.6541 50.8428 24.1391 50.8428ZM23.7863 27.8646C23.7863 26.8344 24.1335 25.9889 24.8278 25.3283C25.522 24.6676 26.3843 24.3372 27.4145 24.3372C28.579 24.3372 29.5085 24.7516 30.2028 25.5803C30.9082 26.3977 31.2609 27.4055 31.2609 28.6037C31.2609 29.6003 31.0818 30.4849 30.7234 31.2576C30.3763 32.019 29.9283 32.6629 29.3797 33.1892C28.8422 33.7155 28.2823 34.113 27.7 34.3818C27.1177 34.6505 26.597 34.7849 26.1379 34.7849C25.8803 34.7849 25.6676 34.7121 25.4996 34.5666C25.3316 34.421 25.2476 34.2307 25.2476 33.9955C25.2476 33.7939 25.3036 33.6259 25.4157 33.4916C25.5388 33.346 25.7404 33.2396 26.0203 33.1724C26.4682 33.0605 26.8938 32.8868 27.2968 32.6517C27.7112 32.4054 28.0751 32.1142 28.3887 31.7783C28.7022 31.4311 28.943 31.0392 29.1109 30.6025H28.8926C28.6686 30.8824 28.3831 31.0784 28.0359 31.1904C27.6888 31.2912 27.3193 31.3416 26.9274 31.3416C25.9867 31.3416 25.2253 31.0113 24.643 30.3505C24.0718 29.6787 23.7863 28.85 23.7863 27.8646ZM32.9238 27.8646C32.9238 26.8344 33.2654 25.9889 33.9484 25.3283C34.6427 24.6676 35.5105 24.3372 36.552 24.3372C37.7165 24.3372 38.646 24.7516 39.3403 25.5803C40.0457 26.3977 40.3984 27.4055 40.3984 28.6037C40.3984 29.6003 40.2193 30.4849 39.8609 31.2576C39.5138 32.019 39.0658 32.6629 38.5172 33.1892C37.9797 33.7155 37.4142 34.113 36.8207 34.3818C36.2384 34.6505 35.7233 34.7849 35.2754 34.7849C35.0178 34.7849 34.8051 34.7121 34.6371 34.5666C34.4691 34.421 34.3851 34.2307 34.3851 33.9955C34.3851 33.7939 34.4411 33.6259 34.5532 33.4916C34.6763 33.346 34.8835 33.2396 35.1746 33.1724C35.6113 33.0605 36.0313 32.8868 36.4343 32.6517C36.8487 32.4054 37.2126 32.1142 37.5262 31.7783C37.8397 31.4311 38.0805 31.0392 38.2484 30.6025H38.0301C37.8061 30.8824 37.5206 31.0784 37.1734 31.1904C36.8263 31.2912 36.4568 31.3416 36.0649 31.3416C35.1242 31.3416 34.3628 31.0113 33.7805 30.3505C33.2093 29.6787 32.9238 28.85 32.9238 27.8646Z"
          />
        </svg>
        <IconSpAmLyrics v-else class="size-[clamp(26px,3.6vh,34px)]" />
      </SButton>

      <SButton
        v-if="!status.fmMode"
        type="cover"
        variant="text"
        size="auto"
        class="size-[clamp(32px,4.4vh,40px)] p-0 inline-flex items-center !justify-center transition-[opacity,transform,background-color] duration-200 active:scale-90"
        :class="
          status.fullQueueOpen
            ? 'apple-portrait-bar-active'
            : 'text-white opacity-[0.62] hover:opacity-90'
        "
        :aria-label="t('playlist.title')"
        :aria-pressed="status.fullQueueOpen"
        @click="status.fullQueueOpen = !status.fullQueueOpen"
      >
        <IconSpAmPlaylist
          v-if="status.fullQueueOpen"
          class="size-[clamp(27px,3.7vh,34px)] text-[#141418]/85"
        />
        <IconSpAmPlaylist v-else class="size-[clamp(26px,3.6vh,34px)]" />
      </SButton>
    </div>
  </div>
</template>

<style scoped>
/* 横/竖屏底栏激活态统一采用柔和半透明浅灰白圆形底托配合深色反色图标，避免死白刺眼 */
.apple-portrait-bar-active {
  justify-content: center !important;
  border-radius: 9999px !important;
  background: rgba(255, 255, 255, 0.72) !important;
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
  box-shadow: none !important;
  opacity: 1 !important;
}

.apple-portrait-bar-active:hover {
  background: rgba(255, 255, 255, 0.8) !important;
}
</style>
