import amTranslateSvg from "@/assets/icons/am-translate.svg?raw";
import amKaraokeSvg from "@/assets/icons/am-karaoke.svg?raw";
import amPronunciationSvg from "@/assets/icons/am-lyric-pronunciation.svg?raw";
import amLyricTranslateSvg from "@/assets/icons/am-lyric-translate.svg?raw";
import amLyricRubySvg from "@/assets/icons/am-lyric-ruby.svg?raw";
import { LiquidGlassUI } from "@/vendor/liquid-glass-ui";

export const RAW_AM_ICONS = {
  translate: amTranslateSvg,
  karaoke: amKaraokeSvg,
  pronunciation: amPronunciationSvg,
  lyricTranslate: amLyricTranslateSvg,
  ruby: amLyricRubySvg,
} as const;

export interface ExactGlassOptions {
  /** 最大圆角半径，默认按短边一半 */
  maxRadius?: number;
  bezel?: number;
  thick?: number;
  ior?: number;
  blur?: number;
  sat?: number;
  specOp?: number;
  refr?: number;
  rimBoost?: number;
  rimMode?: "adaptive" | "fixed";
  rimAngle?: number;
  rimBrightness?: number;
  tier?: "regular" | "dock" | "fixed";
  fixed?: boolean;
}

const MAX_EXACT_FILTERS = 32;
const registeredFilterKeys = new Set<string>();

/**
 * 为目标 DOM 元素注册按 4px 对齐分桶的零模糊 SVG 光学折射滤镜并启用玻璃态
 * @param el - 目标 HTML 元素
 * @param prefix - 滤镜 ID 前缀
 * @param opts - 可选光学参数
 */
export const applyExactGlass = (
  el: HTMLElement | null,
  prefix: string,
  opts: ExactGlassOptions = {},
): void => {
  if (!el) return;
  const rect = el.getBoundingClientRect();
  const rawW = el.offsetWidth || rect.width;
  const rawH = el.offsetHeight || rect.height;
  if (rawW < 8 || rawH < 8) return;

  // 按 4px 步进对齐分桶并限制总滤镜数量，避免动态尺寸容器产生无界 SVG 滤镜节点
  const w = Math.max(8, Math.round(rawW / 4) * 4);
  const h = Math.max(8, Math.round(rawH / 4) * 4);
  const r = Math.min(
    Math.round(Math.min(w, h) * 0.5),
    opts.maxRadius ?? Math.round(Math.min(w, h) * 0.5),
  );
  const blurVal = opts.blur ?? 0;
  const tier = opts.tier ?? (blurVal > 0 ? "fixed" : "regular");
  const rimMode = opts.rimMode ?? "adaptive";
  const rimAngle = opts.rimAngle ?? 60;
  const rimBrightness = opts.rimBrightness ?? 1.0;
  const rimSuffix =
    blurVal > 0 ||
    tier !== "regular" ||
    rimMode !== "adaptive" ||
    rimAngle !== 60 ||
    rimBrightness !== 1.0
      ? `_b${blurVal}_t${tier}_rm${rimMode}_ra${rimAngle}_rb${Math.round(rimBrightness * 100)}`
      : "";
  const filterId = `lgExact_${prefix}_${w}x${h}_r${r}${rimSuffix}`;
  if (!registeredFilterKeys.has(filterId)) {
    if (registeredFilterKeys.size >= MAX_EXACT_FILTERS) {
      const oldest = registeredFilterKeys.values().next().value;
      if (oldest) {
        registeredFilterKeys.delete(oldest);
        document.getElementById(oldest)?.remove();
      }
    }
    LiquidGlassUI.registerFilter(filterId, {
      w,
      h,
      r,
      bezel: opts.bezel ?? Math.min(18, Math.max(8, Math.round(Math.min(w, h) * 0.3))),
      thick: opts.thick ?? 84,
      ior: opts.ior ?? 1.52,
      blur: blurVal,
      tier,
      sat: opts.sat ?? 3.4,
      specOp: opts.specOp ?? 0.36,
      refr: opts.refr ?? 1.15,
      rimBoost: opts.rimBoost ?? 1.12,
      rimMode,
      rimAngle,
      rimBrightness,
    });
    registeredFilterKeys.add(filterId);
  }
  LiquidGlassUI.applyGlass(el, filterId, { fixed: opts.fixed ?? false });
  LiquidGlassUI.setGlassActive(el, true);
};

/**
 * 清除元素上的 Liquid Glass SVG 折射滤镜并解除观测跟踪
 * @param el - 目标 HTML 元素
 */
export const clearExactGlass = (el: HTMLElement | null): void => {
  if (!el) return;
  LiquidGlassUI.unapplyGlass?.(el);
  LiquidGlassUI.setGlassActive(el, false);
  el.style.backdropFilter = "";
  el.style.setProperty("-webkit-backdrop-filter", "");
};

export interface MountedGlassMenu {
  view: ReturnType<typeof LiquidGlassUI.GlassMenu> | ReturnType<typeof LiquidGlassUI.GlassPicker>;
  platterEl: HTMLElement | null;
  destroy: () => void;
}

/**
 * 挂载 LiquidGlassUI.GlassMenu 或 GlassPicker，并接管随组件卸载同步回收监听器、弹簧与 Portal 节点
 * @param hostEl - 容器元素
 * @param factory - 返回 GlassMenu 或 GlassPicker 实例的工厂函数
 * @returns 带安全销毁句柄的挂载结果
 */
export const mountGlassPortalWidget = (
  hostEl: HTMLElement,
  factory: () =>
    ReturnType<typeof LiquidGlassUI.GlassMenu> | ReturnType<typeof LiquidGlassUI.GlassPicker>,
): MountedGlassMenu => {
  const before = new Set(
    Array.from(document.body.querySelectorAll<HTMLElement>(".lg-menu-portal")),
  );
  const view = factory();
  LiquidGlassUI.mount(hostEl, view);
  const after = Array.from(document.body.querySelectorAll<HTMLElement>(".lg-menu-portal"));
  const platterEl = after.find((el) => !before.has(el)) ?? after[after.length - 1] ?? null;

  return {
    view,
    platterEl,
    destroy: () => {
      try {
        view.setOpen(false);
      } catch {
        // 忽略关闭竞争异常
      }
      view.destroy?.();
      view.el.remove();
      platterEl?.remove();
    },
  };
};
