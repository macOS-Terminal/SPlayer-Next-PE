import { computed, ref } from "vue";
import { useSettingsStore } from "@/stores/settings";
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { usePortraitMode } from "@/composables/usePortraitMode";

/** 竖屏动态封面视频就绪状态（供 AppleLayout 与 PlayerBackground 共享） */
export const portraitMotionReady = ref(false);
/** 横屏动态封面视频就绪状态（供 AppleLayout 与 PlayerBackground 共享） */
export const landscapeMotionReady = ref(false);

/**
 * Apple 布局与 Apple Music Next 背景共享的沉浸封面状态（单一真值来源）
 * 保证横屏沉浸封面在 always 与 dynamic 两种模式下都能与背景暗化完全同步，
 * 同时确保竖屏歌词页与队列页退出沉浸封面场景，切回 portraitLyrics 高通透动态背景
 * @returns 竖屏/横屏沉浸状态及背景统一沉浸判定
 */
export const useAppleImmersiveState = () => {
  const settings = useSettingsStore();
  const status = useStatusStore();
  const media = useMediaStore();
  const { isPortrait } = usePortraitMode();

  const lyricVisible = computed(
    () =>
      status.showLyric &&
      (media.parsedLyric.length > 0 || media.lyricLoading) &&
      !status.fullQueueOpen,
  );
  const soloInfo = computed(() => !status.fullQueueOpen && !lyricVisible.value);

  /** 竖屏沉浸封面：顶部铺满、底部柔化融入背景 */
  const portraitCover = computed(() => {
    if (!isPortrait.value) return false;
    const mode = settings.player.portraitImmersiveCover;
    if (mode === "always") return true;
    if (mode === "dynamic") return portraitMotionReady.value;
    return false;
  });

  /** 横屏沉浸封面：歌词或队列分栏时左上方铺满并向右与向下羽化融入背景 */
  const landscapeImmersive = computed(() => {
    if (isPortrait.value || soloInfo.value) return false;
    const mode = settings.player.landscapeImmersiveCover;
    if (mode === "always") return true;
    if (mode === "dynamic") return landscapeMotionReady.value;
    return false;
  });

  /** Apple Music Next 背景的统一沉浸判定（竖屏仅封面页启用沉浸，歌词/队列页切回歌词态动态背景） */
  const isNextImmersive = computed(() => {
    if (settings.player.layout === "fullCover") return true;
    if (settings.player.layout !== "apple") return false;
    if (isPortrait.value) {
      if (lyricVisible.value || status.fullQueueOpen) return false;
      return portraitCover.value;
    }
    return landscapeImmersive.value;
  });

  return {
    portraitMotionReady,
    landscapeMotionReady,
    portraitCover,
    landscapeImmersive,
    isNextImmersive,
  };
};
