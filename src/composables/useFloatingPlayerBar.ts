import { usePortraitMode } from "@/composables/usePortraitMode";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";

/** 悬浮播放栏底部留白 */
const PLAYER_BAR_GAP = 112;

/**
 * 悬浮播放栏状态与底部安全留白
 * @returns 是否需要悬浮留白及对应底部像素高度
 */
export const useFloatingPlayerBar = () => {
  const settings = useSettingsStore();
  const media = useMediaStore();
  const { isPortrait } = usePortraitMode();

  /** 竖屏 Liquid Glass 悬浮底栏激活态（页内内容滚动到底栏下方，需要底部安全留白） */
  const isPortraitDock = computed(
    () => isPortrait.value && settings.appearance.uiStyle === "liquidGlass",
  );

  /** 是否处于悬浮播放栏 */
  const isFloatingBar = computed(
    () => (settings.appearance.layoutMode === "floating" && !!media.track) || isPortraitDock.value,
  );

  /** 动态底部安全间距（px），确保列表末项可滚出悬浮底栏/迷你播放条之上 */
  const floatingGap = computed(() => {
    if (isPortraitDock.value) return media.track ? 156 : 104;
    return PLAYER_BAR_GAP;
  });

  return { isFloatingBar, floatingGap, PLAYER_BAR_GAP };
};
