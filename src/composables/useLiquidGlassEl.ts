import type { MaybeRefOrGetter, Ref } from "vue";
import { useSettingsStore } from "@/stores/settings";
import { LiquidGlassUI } from "@/vendor/liquid-glass-ui";

export interface LiquidGlassElOptions {
  /** 指定内置光学滤镜 ID（如 lgRow / lgIos27Circle / lgMiniPill） */
  filterId?: string;
  /** 是否忽略全局开关强制挂载 */
  force?: MaybeRefOrGetter<boolean>;
  /** 是否在固定位置上禁用视口相交休眠 */
  fixed?: boolean;
}

/**
 * 为指定 DOM 元素按需绑定 liquid-glass-ui 光学折射滤镜并在卸载或关闭时清理
 * @param targetRef - 目标元素引用
 * @param options - 滤镜配置与启用条件
 */
export const useLiquidGlassEl = (
  targetRef: Ref<HTMLElement | null | undefined>,
  options: LiquidGlassElOptions = {},
): void => {
  const settings = useSettingsStore();

  /** 清除元素上的 SVG backdrop-filter */
  const clearFilter = (el: HTMLElement | null | undefined): void => {
    if (!el) return;
    LiquidGlassUI.setGlassActive(el, false);
    el.style.backdropFilter = "";
    el.style.setProperty("-webkit-backdrop-filter", "");
  };

  /** 同步元素当前玻璃激活态 */
  const sync = (): void => {
    const el = targetRef.value;
    if (!el) return;
    const enabled = toValue(options.force) || settings.appearance.uiStyle === "liquidGlass";
    if (!enabled) {
      clearFilter(el);
      return;
    }
    LiquidGlassUI.applyGlass(el, options.filterId ?? "lgRow", {
      fixed: options.fixed ?? true,
    });
    LiquidGlassUI.setGlassActive(el, true);
  };

  watch(
    [targetRef, () => settings.appearance.uiStyle, () => toValue(options.force)],
    ([_nextEl, _style, _forced], [prevEl]) => {
      if (prevEl && prevEl !== targetRef.value) {
        clearFilter(prevEl);
      }
      sync();
    },
    { immediate: true, flush: "post" },
  );

  onBeforeUnmount(() => {
    clearFilter(targetRef.value);
  });
};
