import type { Ref } from "vue";
import { useSettingsStore } from "@/stores/settings";

/** 沉浸模式闲置时间（ms） */
const IMMERSIVE_IDLE_MS = 3000;

const POPUP_PORTAL_SELECTOR =
  '.lg-menu-portal, [role="menu"], [role="dialog"], [data-reka-popper-content-wrapper]';

const hasOpenPopupOverlay = (related?: EventTarget | null): boolean => {
  if (related instanceof Element && related.closest(POPUP_PORTAL_SELECTOR)) return true;
  return Boolean(document.querySelector(".lg-menu-portal.open"));
};

/**
 * 全屏播放器沉浸模式
 * 闲置指定时间后自动隐藏顶栏/底栏，鼠标移动时恢复
 * @param isPlayerExpanded - 播放器是否展开
 */
export const useImmersiveMode = (isPlayerExpanded: Ref<boolean>) => {
  const settings = useSettingsStore();

  const immersive = ref(false);
  const barHovered = ref(false);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let lastMoveArmAt = 0;

  const enabled = computed(() => settings.player.autoImmersive && isPlayerExpanded.value);

  const armIdle = (): void => {
    clearTimeout(idleTimer);
    immersive.value = false;
    lastMoveArmAt = performance.now();
    if (!enabled.value) return;
    idleTimer = setTimeout(() => {
      if (!barHovered.value && !document.querySelector(".lg-menu-portal.open")) {
        immersive.value = true;
      }
    }, IMMERSIVE_IDLE_MS);
  };

  const onPlayerMouseEnter = (): void => armIdle();

  const onPlayerMouseLeave = (event?: MouseEvent): void => {
    clearTimeout(idleTimer);
    if (!enabled.value) return;
    if (barHovered.value || hasOpenPopupOverlay(event?.relatedTarget)) {
      immersive.value = false;
      return;
    }
    immersive.value = true;
  };

  /** 节流鼠标移动重置，避免每次像素移动反复重建定时器 */
  const onMainMove = (): void => {
    if (barHovered.value) return;
    if (!immersive.value && performance.now() - lastMoveArmAt < 120) return;
    armIdle();
  };

  const onBarEnter = (): void => {
    barHovered.value = true;
    clearTimeout(idleTimer);
    immersive.value = false;
  };

  const onBarLeave = (): void => {
    barHovered.value = false;
    armIdle();
  };

  watch(enabled, (on) => {
    if (!on) {
      clearTimeout(idleTimer);
      immersive.value = false;
      barHovered.value = false;
    }
  });

  onBeforeUnmount(() => clearTimeout(idleTimer));

  return {
    immersive,
    onPlayerMouseEnter,
    onPlayerMouseLeave,
    onMainMove,
    onBarEnter,
    onBarLeave,
  };
};
