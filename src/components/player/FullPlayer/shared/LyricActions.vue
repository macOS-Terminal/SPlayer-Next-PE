<script setup lang="ts">
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import { useSettingsDialog } from "@/settings/useSettingsDialog";
import { formatSignedSec } from "@/utils/time";
import { useFullPlayer } from "../context";

const props = withDefaults(
  defineProps<{
    /** 轨道定位模式：center 居中；below-tools 避开右上 K 歌/翻译工具栏；portrait 避开竖屏底部工具栏 */
    placement?: "center" | "below-tools" | "portrait";
  }>(),
  { placement: "center" },
);

const { t } = useI18n();
const media = useMediaStore();
const status = useStatusStore();
const settingsDialog = useSettingsDialog();
const { immersive } = useFullPlayer();

/** 歌词偏移步长（ms） */
const LYRIC_OFFSET_STEP = 500;

/** 偏移弹层是否打开；打开期间按钮组保持可见 */
const offsetPopoverOpen = ref(false);

const hasTrack = computed(() => !!media.track);

/** 当前是否有可复制的歌词 */
const hasLyric = computed(() => media.parsedLyric.length > 0);

/** 复制歌词弹窗是否打开 */
const copyDialogOpen = ref(false);

/** 歌词匹配弹窗是否打开 */
const matchDialogOpen = ref(false);

/** 当前曲目偏移（ms） */
const songOffset = computed(() => status.lyricOffsetMs);

/** 写入偏移 */
const writeOffset = (offsetMs: number): void => {
  const id = media.track?.id;
  if (!id) return;
  window.api.nowPlaying.setLyricOffset(id, offsetMs);
};

/** 弹层里直接编辑（ms） */
const offsetInputMs = computed<number | null>({
  get: () => songOffset.value,
  set: (val) => writeOffset(val ?? 0),
});

const advanceLyric = (): void => writeOffset(songOffset.value + LYRIC_OFFSET_STEP);
const delayLyric = (): void => writeOffset(songOffset.value - LYRIC_OFFSET_STEP);
const resetLyricOffset = (): void => writeOffset(0);
</script>

<template>
  <div
    class="lyric-actions-rail absolute flex flex-col items-center justify-center transition-opacity duration-300"
    :class="[
      props.placement === 'below-tools'
        ? 'right-3 top-[clamp(150px,24vh,172px)] bottom-2'
        : props.placement === 'portrait'
          ? 'right-2 top-1 bottom-[98px]'
          : 'right-3 top-1/2 -translate-y-1/2',
      immersive
        ? 'opacity-0 pointer-events-none'
        : offsetPopoverOpen
          ? 'opacity-100 pointer-events-auto'
          : 'opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto',
    ]"
  >
    <div
      class="flex flex-col items-center"
      :class="
        props.placement === 'portrait'
          ? 'gap-[clamp(2px,0.45vh,6px)]'
          : 'gap-[clamp(2px,0.75vh,8px)]'
      "
    >
      <SButton
        type="cover"
        variant="ghost"
        circle
        size="auto"
        class="lyric-action-btn"
        :disabled="!hasLyric"
        @click="copyDialogOpen = true"
      >
        <template #icon><IconLucideCopy /></template>
      </SButton>
      <SButton
        type="cover"
        variant="ghost"
        circle
        size="auto"
        class="lyric-action-btn"
        :disabled="!hasTrack"
        :title="t('player.lyricMatch.title')"
        @click="matchDialogOpen = true"
      >
        <template #icon><IconLucideTextSearch /></template>
      </SButton>
      <div class="h-px w-6 bg-cover/25 my-0.5" />
      <SButton
        type="cover"
        variant="ghost"
        circle
        size="auto"
        class="lyric-action-btn"
        :disabled="!hasTrack"
        @click="advanceLyric"
      >
        <template #icon><IconLucidePlus /></template>
      </SButton>
      <SPopover v-model:open="offsetPopoverOpen" trigger="click" side="left" :side-offset="8" cover>
        <template #trigger>
          <div
            class="inline-flex items-center justify-center gap-0.5 h-6 w-10 rounded-md cursor-pointer border border-solid border-cover/30 bg-cover/8 hover:bg-cover/15 transition-colors tabular-nums"
            :class="!hasTrack ? 'opacity-40 cursor-not-allowed pointer-events-none' : ''"
          >
            <span class="text-xs font-medium text-cover">
              {{ formatSignedSec(songOffset) }}
            </span>
            <span class="text-[10px] text-cover/60">s</span>
          </div>
        </template>
        <div class="flex flex-col gap-2 w-44">
          <h4 class="m-0 text-sm font-medium leading-tight text-cover">
            {{ t("player.lyricOffset.title") }}
          </h4>
          <p class="m-0 text-xs text-cover/60">{{ t("player.lyricOffset.hint") }}</p>
          <SNumberInput
            v-model="offsetInputMs"
            :step="100"
            size="small"
            unit="ms"
            placeholder="0"
            cover
          />
          <SButton
            type="cover"
            variant="secondary"
            size="tiny"
            :disabled="songOffset === 0"
            @click="resetLyricOffset"
          >
            {{ t("common.reset") }}
          </SButton>
        </div>
      </SPopover>
      <SButton
        type="cover"
        variant="ghost"
        circle
        size="auto"
        class="lyric-action-btn"
        :disabled="!hasTrack"
        @click="delayLyric"
      >
        <template #icon><IconLucideMinus /></template>
      </SButton>
      <div class="h-px w-6 bg-cover/25 my-0.5" />
      <SButton
        type="cover"
        variant="ghost"
        circle
        size="auto"
        class="lyric-action-btn"
        @click="settingsDialog.show('lyric')"
      >
        <template #icon><IconLucideSettings2 /></template>
      </SButton>
    </div>
    <CopyLyricsDialog v-model:open="copyDialogOpen" />
    <LyricMatchDialog v-model:open="matchDialogOpen" />
  </div>
</template>

<style scoped>
/* 高 DPI 短屏下自动缩放歌词右侧悬浮操作按钮，防止与 K 歌/翻译工具或底栏发生重叠 */
.lyric-action-btn {
  width: clamp(28px, 4.4vh, 40px);
  height: clamp(28px, 4.4vh, 40px);
  padding: 0;
}

.lyric-action-btn :deep(> span) {
  width: clamp(14px, 2.2vh, 20px);
  height: clamp(14px, 2.2vh, 20px);
}
</style>
