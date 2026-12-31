import amTranslateSvg from "@/assets/icons/am-translate.svg?raw";
import amKaraokeSvg from "@/assets/icons/am-karaoke.svg?raw";
import amPronunciationSvg from "@/assets/icons/am-lyric-pronunciation.svg?raw";
import amLyricTranslateSvg from "@/assets/icons/am-lyric-translate.svg?raw";
import amLyricRubySvg from "@/assets/icons/am-lyric-ruby.svg?raw";
import { LiquidGlassUI, type MenuItem } from "@/vendor/liquid-glass-ui";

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
  /** Glasmio 玻璃表面材质：clear 为通透晶莹材质，regular 为双射线内凹+外缘折射材质 */
  surf?: "regular" | "clear" | "lip" | "convex_squircle";
  /** 是否开启边缘色散 */
  chromatic?: boolean;
  blur?: number;
  sat?: number;
  specOp?: number;
  refr?: number;
  rimBoost?: number;
  rimMode?: "adaptive" | "fixed";
  rimAngle?: number;
  rimBrightness?: number;
  /** vertical：仅保留上下两缘白边高光 + 边缘内侧 20% 法线透镜折射 + 高模糊度 */
  rimStyle?: "default" | "vertical";
  tier?: "regular" | "dock" | "fixed";
  fixed?: boolean;
}

const MAX_EXACT_FILTERS = 32;
const registeredFilterKeys = new Set<string>();
const VERTICAL_DEFS_ID = "lgCustomVerticalGlassDefs";

/** 获取或创建垂直双缘高光滤镜共用的 SVG defs 容器 */
const ensureVerticalDefs = (): SVGDefsElement => {
  const ns = "http://www.w3.org/2000/svg";
  let svg = document.getElementById(VERTICAL_DEFS_ID) as SVGSVGElement | null;
  if (!svg) {
    svg = document.createElementNS(ns, "svg");
    svg.id = VERTICAL_DEFS_ID;
    svg.setAttribute("aria-hidden", "true");
    svg.style.cssText =
      "position:fixed;width:0;height:0;pointer-events:none;opacity:0;overflow:hidden;";
    const defs = document.createElementNS(ns, "defs");
    svg.appendChild(defs);
    document.body.appendChild(svg);
  }
  return svg.querySelector("defs")!;
};

/** 生成仅强化上下两缘白边高光、边缘内侧 20% 过渡带法线拉伸折射与高模糊的精确滤镜 */
const registerVerticalRimFilter = (
  filterId: string,
  w: number,
  h: number,
  r: number,
  blurVal: number,
  refr: number,
  specOp: number,
): void => {
  const ns = "http://www.w3.org/2000/svg";
  const defs = ensureVerticalDefs();
  document.getElementById(filterId)?.remove();

  const scale = w > 120 || h > 120 ? 0.5 : 1;
  const mw = Math.max(24, Math.round(w * scale));
  const mh = Math.max(24, Math.round(h * scale));
  const mr = Math.max(2, r * scale);
  // 边缘内侧 20% 过渡带沿法线向中心轻微拉伸折射
  const bezelPx = Math.max(3, Math.min(mw, mh) * 0.2);
  const specT = 1.35 * scale;
  const wMid = Math.max(0, mw - mr * 2);
  const hMid = Math.max(0, mh - mr * 2);

  const dispCv = document.createElement("canvas");
  dispCv.width = mw;
  dispCv.height = mh;
  const dCtx = dispCv.getContext("2d");
  const specCv = document.createElement("canvas");
  specCv.width = mw;
  specCv.height = mh;
  const sCtx = specCv.getContext("2d");

  let dispUrl = "";
  let specUrl = "";
  if (dCtx && sCtx) {
    const dImg = dCtx.createImageData(mw, mh);
    const d = dImg.data;
    const sImg = sCtx.createImageData(mw, mh);
    const s = sImg.data;
    const rp12 = (mr + 1) * (mr + 1);
    const r2 = mr * mr;

    for (let y1 = 0; y1 < mh; y1++) {
      const y = y1 < mr ? y1 - mr : y1 >= mh - mr ? y1 - mr - hMid : 0;
      for (let x1 = 0; x1 < mw; x1++) {
        const idx = (y1 * mw + x1) * 4;
        d[idx] = 128;
        d[idx + 1] = 128;
        d[idx + 2] = 0;
        d[idx + 3] = 255;

        const x = x1 < mr ? x1 - mr : x1 >= mw - mr ? x1 - mr - wMid : 0;
        const dist2 = x * x + y * y;
        if (dist2 > rp12) continue;

        const dist = Math.sqrt(dist2);
        const op = dist2 < r2 ? 1 : Math.max(0, 1 - (dist - mr));
        const dSide = Math.max(0, mr - dist);
        const cos = dist > 0 ? x / dist : 0;
        const sin = dist > 0 ? y / dist : 0;

        if (dSide <= bezelPx) {
          const t = 1 - dSide / bezelPx;
          const mag = t * t * (3 - 2 * t);
          d[idx] = Math.max(0, Math.min(255, Math.round(128 - cos * mag * 127 * op)));
          d[idx + 1] = Math.max(0, Math.min(255, Math.round(128 - sin * mag * 127 * op)));
        }

        // 左右两侧边缘高光严格归零，仅保留上下两缘收敛的锐利白边与轻柔垂直漫射
        if (dSide <= bezelPx * 0.4 && Math.abs(sin) > 0.35) {
          const vert = Math.pow((Math.abs(sin) - 0.35) / 0.65, 1.8);
          const rimAlpha =
            dSide <= specT
              ? Math.pow(Math.max(0, 1 - (dSide / Math.max(0.5, specT)) * 0.52), 1.15)
              : 0;
          const sheenAlpha = 0.2 * Math.pow(Math.max(0, 1 - dSide / (bezelPx * 0.4)), 1.7);
          const alpha = Math.min(
            255,
            Math.round(
              255 * Math.min(1, (rimAlpha + sheenAlpha) * Math.min(1.35, specOp)) * vert * op,
            ),
          );
          s[idx] = 255;
          s[idx + 1] = 255;
          s[idx + 2] = 255;
          s[idx + 3] = alpha;
        }
      }
    }
    dCtx.putImageData(dImg, 0, 0);
    sCtx.putImageData(sImg, 0, 0);
    dispUrl = dispCv.toDataURL();
    specUrl = specCv.toDataURL();
  }

  const f = document.createElementNS(ns, "filter");
  f.setAttribute("id", filterId);
  f.setAttribute("x", "0%");
  f.setAttribute("y", "0%");
  f.setAttribute("width", "100%");
  f.setAttribute("height", "100%");
  f.setAttribute("color-interpolation-filters", "sRGB");
  const dispScale = Math.max(8, Math.round(Math.min(w, h) * 0.28 * refr));
  f.innerHTML =
    `<feGaussianBlur in="SourceGraphic" stdDeviation="${blurVal.toFixed(1)}" edgeMode="duplicate" result="b"/>` +
    (dispUrl
      ? `<feImage href="${dispUrl}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="dm"/>` +
        `<feDisplacementMap in="b" in2="dm" scale="${dispScale}" xChannelSelector="R" yChannelSelector="G" result="disp"/>`
      : `<feOffset in="b" dx="0" dy="0" result="disp"/>`) +
    (specUrl
      ? `<feImage href="${specUrl}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="sp"/>` +
        `<feBlend in="sp" in2="disp" mode="screen"/>`
      : "");
  defs.appendChild(f);
};

/**
 * 为目标 DOM 元素注册按 4px 对齐分桶的 SVG 光学折射滤镜并启用玻璃态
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
  const rimStyle = opts.rimStyle ?? "default";
  const blurVal = opts.blur ?? 0;

  if (rimStyle === "vertical") {
    const refr = opts.refr ?? 1.9;
    const specOp = opts.specOp ?? 0.96;
    const filterId = `lgVert_${prefix}_${w}x${h}_r${r}_b${blurVal}_s${Math.round(specOp * 100)}`;
    if (!registeredFilterKeys.has(filterId)) {
      if (registeredFilterKeys.size >= MAX_EXACT_FILTERS) {
        const oldest = registeredFilterKeys.values().next().value;
        if (oldest) {
          registeredFilterKeys.delete(oldest);
          document.getElementById(oldest)?.remove();
        }
      }
      registerVerticalRimFilter(filterId, w, h, r, Math.max(6, blurVal), refr, specOp);
      registeredFilterKeys.add(filterId);
    }
    if (el.dataset.lgExactFilter === filterId) return;
    el.dataset.lgExactFilter = filterId;
    el.style.backdropFilter = `url(#${filterId})`;
    el.style.setProperty("-webkit-backdrop-filter", `url(#${filterId})`);
    return;
  }

  const tier = opts.tier ?? (blurVal > 0 ? "fixed" : "regular");
  const surf = opts.surf ?? "convex_squircle";
  const chromatic = Boolean(opts.chromatic);
  const rimMode = opts.rimMode ?? "adaptive";
  const rimAngle = opts.rimAngle ?? 60;
  const rimBrightness = opts.rimBrightness ?? 1.0;
  const rimSuffix =
    blurVal > 0 ||
    tier !== "regular" ||
    surf !== "convex_squircle" ||
    chromatic ||
    rimMode !== "adaptive" ||
    rimAngle !== 60 ||
    rimBrightness !== 1.0
      ? `_b${blurVal}_t${tier}_sf${surf}_ch${chromatic ? 1 : 0}_rm${rimMode}_ra${rimAngle}_rb${Math.round(rimBrightness * 100)}`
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
      surf,
      chromatic,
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
  if (el.dataset.lgExactFilter === filterId) return;
  el.dataset.lgExactFilter = filterId;
  LiquidGlassUI.applyGlass(el, filterId, { fixed: opts.fixed ?? false });
  LiquidGlassUI.setGlassActive(el, true);
};

/**
 * 清除元素上的 Liquid Glass SVG 折射滤镜并解除观测跟踪
 * @param el - 目标 HTML 元素
 */
export const clearExactGlass = (el: HTMLElement | null): void => {
  if (!el) return;
  delete el.dataset.lgExactFilter;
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

/**
 * 将自定义 Vue 触发按钮的当前图标或文本快照同步到 Liquid Glass 变形幽灵层，避免开合动画期间出现空圆
 * @param sourceEl - 托管在触发器内的 Vue 按钮容器
 * @param ghostEl - GlassMenu Portal 内的 .lg-bulb-ghost 节点
 */
export const syncGlassTriggerGhost = (sourceEl: HTMLElement, ghostEl: HTMLElement | null): void => {
  if (!ghostEl) return;
  ghostEl.style.display = "inline-flex";
  ghostEl.style.alignItems = "center";
  ghostEl.style.justifyContent = "center";
  ghostEl.style.gap = "6px";

  const text = sourceEl.textContent?.trim() ?? "";
  const svg = sourceEl.querySelector<SVGSVGElement>("svg");
  const buttonEl = sourceEl.querySelector<HTMLElement>("button, [role='button']") ?? sourceEl;
  const computed = window.getComputedStyle(buttonEl);

  if (svg && !text) {
    const svgRect = svg.getBoundingClientRect();
    const svgStyle = window.getComputedStyle(svg);
    const cloned = svg.cloneNode(true) as SVGSVGElement;
    const width = svgRect.width > 1 ? svgRect.width : parseFloat(svgStyle.width) || 16;
    const height = svgRect.height > 1 ? svgRect.height : parseFloat(svgStyle.height) || 16;
    cloned.style.width = `${width}px`;
    cloned.style.height = `${height}px`;
    cloned.style.display = "block";
    cloned.style.flexShrink = "0";
    const color = svgStyle.color || computed.color;
    cloned.style.color = color;
    ghostEl.style.color = color;
    ghostEl.replaceChildren(cloned);
    return;
  }

  if (text) {
    const span = document.createElement("span");
    span.textContent = text;
    span.style.fontSize = computed.fontSize || "13px";
    span.style.fontWeight = computed.fontWeight || "500";
    span.style.lineHeight = "1";
    span.style.whiteSpace = "nowrap";
    ghostEl.style.color = computed.color;
    if (svg) {
      const svgRect = svg.getBoundingClientRect();
      const cloned = svg.cloneNode(true) as SVGSVGElement;
      const width = svgRect.width > 1 ? svgRect.width : 14;
      const height = svgRect.height > 1 ? svgRect.height : 14;
      cloned.style.width = `${width}px`;
      cloned.style.height = `${height}px`;
      cloned.style.flexShrink = "0";
      ghostEl.replaceChildren(cloned, span);
    } else {
      ghostEl.replaceChildren(span);
    }
    return;
  }

  ghostEl.replaceChildren();
};

export interface GlassContextMenuAtOptions {
  items: MenuItem[];
  headerHtml?: string;
  width?: number;
  preferUp?: boolean;
  align?: "left" | "center" | "right";
  onSelect: (item: MenuItem) => void;
}

const MAX_CTX_MENU_WIDTH = 268;
let activeTransientClose: (() => void) | null = null;

/**
 * 为上下文菜单中超出最大宽度的文本启用平滑横向跑马灯滚动，避免长标题撑宽菜单
 * @param platterEl - GlassMenu Portal 容器节点
 */
const applyContextMenuMarquee = (platterEl: HTMLElement | null): void => {
  if (!platterEl) return;
  const targets = platterEl.querySelectorAll<HTMLElement>(
    ".lg-ctx-menu-header .truncate, .lg-menu-item > span:last-of-type",
  );
  targets.forEach((el) => {
    if (el.dataset.lgMarqueeApplied === "1") return;
    if (el.querySelector("svg, img, .lg-ctx-marquee-track")) return;
    const overflow = Math.ceil(el.scrollWidth - el.clientWidth);
    if (overflow <= 2) return;
    const rawText = el.textContent ?? "";
    if (!rawText.trim()) return;
    el.dataset.lgMarqueeApplied = "1";
    el.classList.remove("truncate");
    el.classList.add("lg-ctx-marquee-host");
    const track = document.createElement("span");
    track.className = "lg-ctx-marquee-track";
    track.textContent = rawText;
    const travel = overflow + 14;
    const durationSec = Math.max(4, Number((travel / 24).toFixed(2)));
    el.style.setProperty("--lg-marquee-dx", `-${travel}px`);
    el.style.setProperty("--lg-marquee-dur", `${durationSec}s`);
    el.replaceChildren(track);
  });
};

/**
 * 在指定屏幕坐标弹出原生质感 Liquid Glass GlassMenu，带弹性展开/收起动画与自动销毁回收
 * @param x - 指针视口横坐标（px）
 * @param y - 指针视口纵坐标（px）
 * @param opts - 菜单条目、头部信息、定位方向与选中回调
 * @returns 手动关闭清理句柄
 */
export const openGlassContextMenuAt = (
  x: number,
  y: number,
  opts: GlassContextMenuAtOptions,
): (() => void) => {
  activeTransientClose?.();
  activeTransientClose = null;

  const anchorHost = document.createElement("div");
  anchorHost.className = "lg-ctx-anchor-host";
  anchorHost.style.cssText = `position:fixed;left:${Math.round(x)}px;top:${Math.round(y)}px;width:2px;height:2px;z-index:10050;pointer-events:none;`;
  document.body.appendChild(anchorHost);

  const menuWidth = Math.min(MAX_CTX_MENU_WIDTH, opts.width ?? 224);
  // 右键菜单优先向右上弹出：水平优先向右延伸（空间不足时改左），垂直优先向上展开（空间不足时向下）
  const defaultAlign = x + menuWidth + 12 <= window.innerWidth ? "left" : "right";
  const maxEstH = Math.max(120, Math.min(640, window.innerHeight - 36));
  const estHeight = Math.min(maxEstH, opts.items.length * 46 + (opts.headerHtml ? 64 : 16));
  const defaultPreferUp = y >= estHeight + 16;

  const flatItems = opts.items.flatMap((it) => [it, ...(it.children ?? [])]);
  const mounted = mountGlassPortalWidget(anchorHost, () =>
    LiquidGlassUI.GlassMenu({
      label: " ",
      align: opts.align ?? defaultAlign,
      preferUp: opts.preferUp ?? defaultPreferUp,
      width: menuWidth,
      items: opts.items,
      immediateSelect: true,
      onSelect: (_idx, item) => {
        const target = flatItems.find((it) => it.value === item.value);
        if (target && !target.disabled) opts.onSelect(target);
      },
      onSubSelect: (_idx, item) => {
        const subChildren = opts.items.flatMap((it) => it.children ?? []);
        const target = subChildren.find((it) => it.value === item.value);
        if (target && !target.disabled) opts.onSelect(target);
      },
    }),
  );

  // 彻底隐藏瞬态触发器与幽灵占位符，防止关闭收尾阶段闪现默认 "+" 号
  const triggerEl = mounted.view.el.querySelector<HTMLElement>(".lg-yzrt-mini");
  if (triggerEl) {
    LiquidGlassUI.unapplyGlass?.(triggerEl);
    triggerEl.replaceChildren();
    triggerEl.style.cssText =
      "width:2px;height:2px;padding:0;opacity:0;visibility:hidden;pointer-events:none;border:0;background:transparent;box-shadow:none;";
  }
  if (mounted.platterEl) {
    mounted.platterEl.classList.add("lg-ctx-portal");
    mounted.platterEl.style.setProperty("--lg-ctx-max-w", `${MAX_CTX_MENU_WIDTH}px`);
    const ghostEl = mounted.platterEl.querySelector<HTMLElement>(".lg-bulb-ghost");
    if (ghostEl) {
      ghostEl.replaceChildren();
      ghostEl.style.display = "none";
    }
    const innerEl = mounted.platterEl.querySelector<HTMLElement>(".lg-menu-inner");
    if (innerEl && opts.headerHtml?.trim()) {
      const headerWrap = document.createElement("div");
      headerWrap.className = "lg-ctx-menu-header";
      headerWrap.innerHTML = opts.headerHtml;
      innerEl.prepend(headerWrap);
    }
  }

  let cleaned = false;
  let disposeTimer: number | undefined;
  let observer: MutationObserver | null = null;
  let rafOpen = 0;

  const cleanupNow = (): void => {
    if (cleaned) return;
    cleaned = true;
    if (rafOpen) cancelAnimationFrame(rafOpen);
    clearTimeout(disposeTimer);
    observer?.disconnect();
    observer = null;
    window.removeEventListener("keydown", onKeyDown, true);
    mounted.destroy();
    anchorHost.remove();
    if (activeTransientClose === close) activeTransientClose = null;
  };

  const scheduleDispose = (delayMs = 1200): void => {
    clearTimeout(disposeTimer);
    disposeTimer = window.setTimeout(cleanupNow, delayMs);
  };

  const close = (): void => {
    if (cleaned) return;
    try {
      mounted.view.setOpen(false);
    } catch {
      cleanupNow();
      return;
    }
    scheduleDispose();
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape") close();
  };

  window.addEventListener("keydown", onKeyDown, true);
  activeTransientClose = close;

  if (mounted.platterEl) {
    let sawOpen = false;
    observer = new MutationObserver(() => {
      const platter = mounted.platterEl;
      const open = platter?.classList.contains("open") ?? false;
      if (open) {
        sawOpen = true;
        clearTimeout(disposeTimer);
      } else if (sawOpen) {
        // 收起动画完成后 platter 会置为 hidden，此时立即可安全回收；否则等待兜底超时
        if (platter?.style.visibility === "hidden") {
          scheduleDispose(0);
        } else {
          scheduleDispose();
        }
      }
    });
    observer.observe(mounted.platterEl, { attributes: true, attributeFilter: ["class", "style"] });
  }

  mounted.view.setOpen(true);
  applyContextMenuMarquee(mounted.platterEl);
  rafOpen = requestAnimationFrame(() => {
    rafOpen = 0;
    if (!cleaned) applyContextMenuMarquee(mounted.platterEl);
  });

  return cleanupNow;
};
