<script setup lang="ts">
import previewBgUrl from "@/assets/liquid-glass/ios27-preview-bg.webp";
import eggBgUrl from "@/assets/liquid-glass/ios27-egg.webp";
import { useSettingsStore } from "@/stores/settings";
import { useThemeStore } from "@/stores/theme";
import type { ThemeMode } from "@/types/theme";
import { LiquidGlassUI } from "@/vendor/liquid-glass-ui";
import { clearExactGlass } from "@/composables/useLiquidGlassWidget";

const emit = defineEmits<{
  back: [];
}>();

const { t } = useI18n();
const settings = useSettingsStore();
const theme = useThemeStore();

const scrollBoxRef = ref<HTMLElement | null>(null);
const floatMenuRef = ref<HTMLElement | null>(null);
const searchPillRef = ref<HTMLElement | null>(null);
const freeColorWindowRef = ref<HTMLElement | null>(null);
const wheelBoxRef = ref<HTMLElement | null>(null);
const wheelCanvasRef = ref<HTMLCanvasElement | null>(null);

const eggActive = ref(false);
const searchText = ref("");
const searchTextMode = ref<"idle" | "solid" | "rainbow">("idle");

const freeColorOpen = ref(false);
const wheelHue = ref(208);
const wheelSat = ref(1);
const wheelVal = ref(1);
const customHexInput = ref("#0088FF");
const wheelDragging = ref(false);

const PRESET_HEX_MAP: Record<string, string> = {
  blue: "#007AFF",
  purple: "#AF52DE",
  pink: "#FF2D55",
  red: "#FF3B30",
  orange: "#FF9500",
  yellow: "#FFCC00",
  green: "#34C759",
  graphite: "#8E8E93",
};

const CRAYON_COLORS = [
  "#0088FF",
  "#34C759",
  "#FF3B30",
  "#FF9500",
  "#AF52DE",
  "#FF2D55",
  "#FFCC00",
  "#00C7BE",
  "#5856D6",
  "#30B0C7",
  "#A2845E",
  "#8E8E93",
] as const;

let overscrollAccum = 0;
let touchStartY = 0;
let eggTimers: Array<ReturnType<typeof setTimeout>> = [];
let peekDelayTimer: ReturnType<typeof setTimeout> | null = null;
let peekReturnTimer: ReturnType<typeof setTimeout> | null = null;
let peekRafId = 0;
let oneShotScrollCancelled = false;
let pointerDragActive = false;
let pointerDragStartY = 0;
let pointerDragStartTop = 0;

/** 清理初始预览滚动演示的定时器与 RAF */
const clearPeekScroll = (): void => {
  oneShotScrollCancelled = true;
  if (peekDelayTimer) {
    clearTimeout(peekDelayTimer);
    peekDelayTimer = null;
  }
  if (peekReturnTimer) {
    clearTimeout(peekReturnTimer);
    peekReturnTimer = null;
  }
  if (peekRafId) {
    cancelAnimationFrame(peekRafId);
    peekRafId = 0;
  }
  if (scrollBoxRef.value) {
    scrollBoxRef.value.style.scrollBehavior = "";
  }
};

/**
 * 求解 cubic-bezier(0.33, 0, 0.2, 1) 缓动值（与新版 Demo HTML 单次背景滑动演示 1:1 一致）
 * @param t - 归一化进度（0..1）
 * @returns 缓动后的进度值
 */
const cubicBezier033 = (t: number): number => {
  const u = Math.max(0, Math.min(1, t));
  let x = u;
  for (let i = 0; i < 5; i++) {
    const bx = 3 * (1 - x) * (1 - x) * x * 0.33 + 3 * (1 - x) * x * x * 0.2 + x * x * x - u;
    const dbx =
      3 * (1 - x) * (1 - x) * 0.33 + 6 * (1 - x) * x * (0.2 - 0.33) + 3 * x * x * (1 - 0.2);
    if (Math.abs(dbx) < 1e-6) break;
    x = Math.max(0, Math.min(1, x - bx / dbx));
  }
  return 3 * (1 - x) * x * x + x * x * x;
};

/**
 * 单次平滑滚动预览背景（不循环），用户一旦滚动/点击即立即让出控制权
 * @param from - 起始 scrollTop
 * @param to - 目标 scrollTop
 * @param durationMs - 动画时长（ms）
 * @param onDone - 结束回调
 */
const animatePreviewScrollOnce = (
  from: number,
  to: number,
  durationMs: number,
  onDone?: () => void,
): void => {
  const el = scrollBoxRef.value;
  if (!el || oneShotScrollCancelled || eggActive.value) return;
  el.style.scrollBehavior = "auto";
  const t0 = performance.now();
  const step = (now: number): void => {
    peekRafId = 0;
    const host = scrollBoxRef.value;
    if (!host || oneShotScrollCancelled || eggActive.value) {
      if (host) host.style.scrollBehavior = "";
      return;
    }
    const p = Math.min(1, (now - t0) / durationMs);
    host.scrollTop = from + (to - from) * cubicBezier033(p);
    if (p < 1) {
      peekRafId = requestAnimationFrame(step);
    } else {
      host.style.scrollBehavior = "";
      onDone?.();
    }
  };
  peekRafId = requestAnimationFrame(step);
};

/** 在进入设置页后执行一次 1:1 Glasmio 初始预览背景轻滑展示，直观呈现折射流动效果 */
const scheduleInitialScrollPeek = (): void => {
  if (settings.reducedMotion) return;
  oneShotScrollCancelled = false;
  peekDelayTimer = setTimeout(() => {
    peekDelayTimer = null;
    const el = scrollBoxRef.value;
    if (!el || oneShotScrollCancelled || eggActive.value) return;
    const peekDist = Math.min(112, Math.max(0, el.scrollHeight - el.clientHeight));
    if (peekDist <= 4) return;
    animatePreviewScrollOnce(0, peekDist, 720, () => {
      peekReturnTimer = setTimeout(() => {
        peekReturnTimer = null;
        const host = scrollBoxRef.value;
        if (!host || oneShotScrollCancelled || eggActive.value) return;
        animatePreviewScrollOnce(host.scrollTop, 0, 720);
      }, 850);
    });
  }, 1380);
};

const clearEggTimers = (): void => {
  for (const timer of eggTimers) clearTimeout(timer);
  eggTimers = [];
};

const opacityVal = computed<number>({
  get: () => settings.appearance.liquidGlassOpacity ?? 0.5,
  set: (v) => {
    settings.appearance.liquidGlassOpacity = Math.min(1, Math.max(0, Number(v.toFixed(2))));
  },
});

const presets = computed(() => [
  { value: 0, label: `0% ${t("settings.liquidGlassOpacity.clearLabel")}` },
  { value: 0.5, label: `50% ${t("settings.liquidGlassOpacity.defaultLabel")}` },
  { value: 1, label: `100% ${t("settings.liquidGlassOpacity.tintedLabel")}` },
]);

const followThemeColor = computed<boolean>({
  get: () => settings.appearance.liquidGlassFollowThemeColor !== false,
  set: (v) => {
    settings.appearance.liquidGlassFollowThemeColor = v;
  },
});

const appearanceLocked = computed(() => theme.appearanceStyle === "image");

const appearanceOptions = computed<Array<{ mode: ThemeMode; label: string; thumbClass: string }>>(
  () => [
    {
      mode: "system",
      label: t("settings.liquidGlassSubpage.appearanceAuto"),
      thumbClass: "mac-thumb-auto",
    },
    {
      mode: "light",
      label: t("settings.liquidGlassSubpage.appearanceLight"),
      thumbClass: "mac-thumb-light",
    },
    {
      mode: "dark",
      label: t("settings.liquidGlassSubpage.appearanceDark"),
      thumbClass: "mac-thumb-dark",
    },
  ],
);

const accentOptions = computed(() => [
  {
    key: "multicolor",
    label: t("settings.liquidGlassAccent.multicolor"),
    swatch:
      "conic-gradient(#007aff, #34c759, #ffcc00, #ff9500, #ff3b30, #ff2d55, #af52de, #007aff)",
  },
  { key: "blue", label: t("settings.liquidGlassAccent.blue"), swatch: "#007AFF" },
  { key: "purple", label: t("settings.liquidGlassAccent.purple"), swatch: "#AF52DE" },
  { key: "pink", label: t("settings.liquidGlassAccent.pink"), swatch: "#FF2D55" },
  { key: "red", label: t("settings.liquidGlassAccent.red"), swatch: "#FF3B30" },
  { key: "orange", label: t("settings.liquidGlassAccent.orange"), swatch: "#FF9500" },
  { key: "yellow", label: t("settings.liquidGlassAccent.yellow"), swatch: "#FFCC00" },
  { key: "green", label: t("settings.liquidGlassAccent.green"), swatch: "#34C759" },
  { key: "graphite", label: t("settings.liquidGlassAccent.graphite"), swatch: "#8E8E93" },
]);

/** 判断当前强调色是否为自由选色自定义十六进制值 */
const isCustomHexAccent = computed(() => {
  if (followThemeColor.value) return false;
  const val = (settings.appearance.liquidGlassAccentColor || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(val);
});

/** 当前自定义色块展示的 HEX 色值 */
const activeCustomHex = computed(() => {
  const raw = (settings.appearance.liquidGlassAccentColor || "").trim();
  if (/^#[0-9a-fA-F]{6}$/.test(raw)) return raw.toUpperCase();
  const mapped = PRESET_HEX_MAP[raw.toLowerCase()];
  return mapped ?? "#0088FF";
});

/**
 * 将 HSV 转换为 RGB 三元组
 * @param h - 色相 [0, 360)
 * @param s - 饱和度 [0, 1]
 * @param v - 明度 [0, 1]
 * @returns [R, G, B] 整数数组
 */
const hsvToRgb = (h: number, s: number, v: number): [number, number, number] => {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) {
    r = c;
    g = x;
  } else if (h < 120) {
    r = x;
    g = c;
  } else if (h < 180) {
    g = c;
    b = x;
  } else if (h < 240) {
    g = x;
    b = c;
  } else if (h < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
};

/**
 * 将 RGB 转换为大写十六进制颜色字符串
 * @param r - 红色通道
 * @param g - 绿色通道
 * @param b - 蓝色通道
 * @returns #RRGGBB
 */
const rgbToHex = (r: number, g: number, b: number): string =>
  `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`.toUpperCase();

/**
 * 将十六进制颜色解析为 HSV，用于初始化色轮游标位置与亮度滑块
 * @param hex - #RRGGBB 颜色值
 */
const syncWheelFromHex = (hex: string): void => {
  const clean = hex.trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(clean)) return;
  const r = parseInt(clean.slice(1, 3), 16) / 255;
  const g = parseInt(clean.slice(3, 5), 16) / 255;
  const b = parseInt(clean.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  if (h < 0) h += 360;
  wheelHue.value = h;
  wheelSat.value = max === 0 ? 0 : d / max;
  wheelVal.value = Math.max(0.2, max);
  customHexInput.value = clean.toUpperCase();
};

const pickedRgbLabel = computed(() => {
  const hex = activeCustomHex.value;
  const r = parseInt(hex.slice(1, 3), 16) || 0;
  const g = parseInt(hex.slice(3, 5), 16) || 136;
  const b = parseInt(hex.slice(5, 7), 16) || 255;
  return `RGB(${r}, ${g}, ${b})`;
});

const wheelCursorStyle = computed(() => {
  const rad = 88;
  const angle = (wheelHue.value * Math.PI) / 180;
  const dist = wheelSat.value * rad;
  const x = rad + Math.cos(angle) * dist;
  const y = rad + Math.sin(angle) * dist;
  return {
    left: `${x.toFixed(1)}px`,
    top: `${y.toFixed(1)}px`,
    background: activeCustomHex.value,
  };
});

/**
 * 切换系统外观模式（自动 / 浅色 / 深色）
 * @param mode - 目标主题模式
 */
const selectAppearanceMode = (mode: ThemeMode): void => {
  if (appearanceLocked.value) return;
  theme.mode = mode;
};

/**
 * 选择预置强调色并关闭“跟随全局取色”
 * @param key - 预设键名
 */
const selectAccentPreset = (key: string): void => {
  settings.appearance.liquidGlassFollowThemeColor = false;
  settings.appearance.liquidGlassAccentColor = key;
  const mapped = PRESET_HEX_MAP[key];
  if (mapped) syncWheelFromHex(mapped);
};

/**
 * 应用自由选色窗口选出的十六进制强调色
 * @param hex - #RRGGBB 颜色值
 */
const applyCustomAccentHex = (hex: string): void => {
  const normalized = hex.trim().toUpperCase();
  if (!/^#[0-9A-F]{6}$/.test(normalized)) return;
  settings.appearance.liquidGlassFollowThemeColor = false;
  settings.appearance.liquidGlassAccentColor = normalized;
  customHexInput.value = normalized;
};

/** 绘制 176x176 HSV 连续色轮画布 */
const drawColorWheel = (): void => {
  const canvas = wheelCanvasRef.value;
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const cx = w / 2;
  const cy = h / 2;
  const rad = w / 2;
  const img = ctx.createImageData(w, h);
  const d = img.data;
  const v = wheelVal.value;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      if (dist > rad) continue;
      let ang = (Math.atan2(dy, dx) * 180) / Math.PI;
      if (ang < 0) ang += 360;
      const [r, g, b] = hsvToRgb(ang, Math.min(1, dist / rad), v);
      const idx = (y * w + x) * 4;
      d[idx] = r;
      d[idx + 1] = g;
      d[idx + 2] = b;
      d[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
};

/**
 * 根据指针在色轮上的坐标更新 HSV 并应用自定义强调色
 * @param clientX - 指针视口 X 坐标
 * @param clientY - 指针视口 Y 坐标
 */
const pickWheelPoint = (clientX: number, clientY: number): void => {
  const box = wheelBoxRef.value;
  if (!box) return;
  const rect = box.getBoundingClientRect();
  const cx = rect.width / 2;
  const cy = rect.height / 2;
  const rad = rect.width / 2;
  let dx = clientX - rect.left - cx;
  let dy = clientY - rect.top - cy;
  const dist = Math.hypot(dx, dy);
  if (dist > rad && dist > 0) {
    dx = (dx / dist) * rad;
    dy = (dy / dist) * rad;
  }
  let ang = (Math.atan2(dy, dx) * 180) / Math.PI;
  if (ang < 0) ang += 360;
  wheelHue.value = ang;
  wheelSat.value = Math.min(1, dist / Math.max(1, rad));
  const [r, g, b] = hsvToRgb(wheelHue.value, wheelSat.value, wheelVal.value);
  applyCustomAccentHex(rgbToHex(r, g, b));
};

const onWheelPointerDown = (e: PointerEvent): void => {
  wheelDragging.value = true;
  try {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  } catch {
    // 忽略指针捕获受限
  }
  pickWheelPoint(e.clientX, e.clientY);
};

const onWheelPointerMove = (e: PointerEvent): void => {
  if (!wheelDragging.value) return;
  pickWheelPoint(e.clientX, e.clientY);
};

const onWheelPointerUp = (): void => {
  wheelDragging.value = false;
};

/** 亮度滑块变更时重绘色轮并实时更新强调色 */
const onBrightnessInput = (e: Event): void => {
  const raw = Number((e.target as HTMLInputElement).value);
  wheelVal.value = Math.min(1, Math.max(0.2, raw / 100));
  drawColorWheel();
  const [r, g, b] = hsvToRgb(wheelHue.value, wheelSat.value, wheelVal.value);
  applyCustomAccentHex(rgbToHex(r, g, b));
};

/** 手动输入十六进制色值时同步更新色轮与强调色 */
const onHexInput = (e: Event): void => {
  const raw = (e.target as HTMLInputElement).value.trim();
  customHexInput.value = raw;
  if (/^#[0-9a-fA-F]{6}$/.test(raw)) {
    syncWheelFromHex(raw);
    drawColorWheel();
    applyCustomAccentHex(raw);
  }
};

/** 点击预设蜡笔快捷色 */
const selectCrayonColor = (hex: string): void => {
  syncWheelFromHex(hex);
  drawColorWheel();
  applyCustomAccentHex(hex);
};

/** 打开独立自由选色窗口（NSColorPanel）并挂载 Liquid Glass 材质 */
const openFreeColorModal = (): void => {
  syncWheelFromHex(activeCustomHex.value);
  freeColorOpen.value = true;
  nextTick(() => {
    drawColorWheel();
    if (freeColorWindowRef.value) {
      LiquidGlassUI.applyGlass(freeColorWindowRef.value, "lgAlert", {
        fixed: true,
        initiallyHidden: false,
      });
      LiquidGlassUI.setGlassActive(freeColorWindowRef.value, true);
    }
  });
};

/** 关闭独立自由选色窗口 */
const closeFreeColorModal = (): void => {
  freeColorOpen.value = false;
  clearExactGlass(freeColorWindowRef.value);
};

useEventListener(window, "keydown", (e: KeyboardEvent) => {
  if (e.key === "Escape" && freeColorOpen.value) {
    e.preventDefault();
    closeFreeColorModal();
  }
});

/** 触发 Clarus 彩蛋与搜索框 macOS终端！动画 */
const triggerMoofEgg = (): void => {
  if (eggActive.value) return;
  eggActive.value = true;
  overscrollAccum = 0;
  clearEggTimers();
  (["m", "ma", "mac", "macO", "macOS", "macOS终", "macOS终端", "macOS终端！"] as const).forEach(
    (txt, idx) => {
      eggTimers.push(
        setTimeout(() => {
          searchText.value = txt;
          searchTextMode.value = idx === 7 ? "rainbow" : "solid";
          if (idx === 7) {
            eggTimers.push(
              setTimeout(() => {
                if (eggActive.value) searchTextMode.value = "solid";
              }, 950),
            );
          }
        }, idx * 85),
      );
    },
  );
};

/** 退出 Clarus 彩蛋并恢复搜索框默认文案 */
const exitMoofEgg = (): void => {
  clearEggTimers();
  overscrollAccum = 0;
  if (!eggActive.value) {
    searchText.value = "";
    searchTextMode.value = "idle";
    scrollBoxRef.value?.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }
  eggActive.value = false;
  searchText.value = "";
  searchTextMode.value = "idle";
};

/** 滚动至底部继续下拉触发 Clarus 彩蛋层 */
const onPreviewScroll = (): void => {
  const el = scrollBoxRef.value;
  if (!el) return;
  const nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
  if (!nearBottom) overscrollAccum = 0;
};

const onPreviewWheel = (e: WheelEvent): void => {
  clearPeekScroll();
  const el = scrollBoxRef.value;
  if (!el) return;
  const nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
  if (e.deltaY > 0 && nearBottom && !eggActive.value) {
    e.preventDefault();
    overscrollAccum += e.deltaY;
    if (overscrollAccum >= 90) triggerMoofEgg();
  } else if (e.deltaY < 0) {
    overscrollAccum = 0;
  }
};

/**
 * 桌面鼠标按下开始拖拽预览背景，便于无滚轮环境下直接观察液态玻璃实时折射
 * @param e - 指针按下事件
 */
const onPreviewPointerDown = (e: PointerEvent): void => {
  clearPeekScroll();
  if (e.pointerType !== "mouse" || e.button !== 0 || eggActive.value) return;
  const el = scrollBoxRef.value;
  if (!el) return;
  pointerDragActive = true;
  pointerDragStartY = e.clientY;
  pointerDragStartTop = el.scrollTop;
  el.style.scrollBehavior = "auto";
  el.setPointerCapture?.(e.pointerId);
};

/**
 * 拖拽过程中同步更新预览区滚动位置并在底部超拉时触发彩蛋
 * @param e - 指针移动事件
 */
const onPreviewPointerMove = (e: PointerEvent): void => {
  if (!pointerDragActive) return;
  const el = scrollBoxRef.value;
  if (!el) return;
  const dy = pointerDragStartY - e.clientY;
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  const target = pointerDragStartTop + dy;
  el.scrollTop = Math.max(0, Math.min(maxTop, target));
  if (target > maxTop + 55 && !eggActive.value) {
    pointerDragActive = false;
    el.style.scrollBehavior = "";
    triggerMoofEgg();
  }
};

/** 结束鼠标拖拽并恢复预览区默认滚动行为 */
const onPreviewPointerUp = (): void => {
  if (!pointerDragActive) return;
  pointerDragActive = false;
  if (scrollBoxRef.value) {
    scrollBoxRef.value.style.scrollBehavior = "";
  }
};

const onEggWheel = (e: WheelEvent): void => {
  if (eggActive.value && e.deltaY < -20) {
    e.preventDefault();
    exitMoofEgg();
  }
};

const onPreviewTouchStart = (e: TouchEvent): void => {
  clearPeekScroll();
  touchStartY = e.touches[0]?.clientY ?? 0;
};

const onPreviewTouchMove = (e: TouchEvent): void => {
  const el = scrollBoxRef.value;
  if (!el) return;
  const curY = e.touches[0]?.clientY ?? touchStartY;
  const dy = touchStartY - curY;
  const nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
  if (!eggActive.value && nearBottom && dy > 45) {
    triggerMoofEgg();
  } else if (eggActive.value && dy < -45) {
    exitMoofEgg();
  }
};

const toggleMoofEgg = (): void => {
  if (eggActive.value) exitMoofEgg();
  else triggerMoofEgg();
};

onMounted(() => {
  LiquidGlassUI.init({
    theme: theme.isDark ? "dark" : "light",
    tint: opacityVal.value,
  });
  if (floatMenuRef.value) {
    LiquidGlassUI.applyGlass(floatMenuRef.value, "lgIos27Circle", { fixed: true });
    LiquidGlassUI.setGlassActive(floatMenuRef.value, true);
  }
  if (searchPillRef.value) {
    LiquidGlassUI.applyGlass(searchPillRef.value, "lgIos27Search", { fixed: true });
    LiquidGlassUI.setGlassActive(searchPillRef.value, true);
  }
  scheduleInitialScrollPeek();
});

onBeforeUnmount(() => {
  clearPeekScroll();
  clearEggTimers();
  clearExactGlass(floatMenuRef.value);
  clearExactGlass(searchPillRef.value);
  clearExactGlass(freeColorWindowRef.value);
});
</script>

<template>
  <div class="flex flex-col gap-5 pb-4">
    <!-- 二级页面顶部栏：返回外观 + 预设快捷切换 -->
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-2 min-w-0">
        <button
          type="button"
          class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full bg-on-surface/6 hover:bg-on-surface/10 border-0 text-sm font-medium text-primary cursor-pointer transition-colors"
          @click="emit('back')"
        >
          <IconLucideChevronLeft class="size-4" />
          <span>{{ t("settings.group.appearance") }}</span>
        </button>
        <h3 class="m-0 text-lg font-semibold text-on-surface truncate">Liquid Glass</h3>
      </div>

      <div class="flex items-center gap-1.5 flex-wrap">
        <button
          v-for="p in presets"
          :key="p.value"
          type="button"
          class="px-2.5 py-1 rounded-full text-xs font-medium border border-solid cursor-pointer transition-colors"
          :class="
            Math.abs(opacityVal - p.value) < 0.04
              ? 'bg-primary text-on-primary border-primary'
              : 'bg-on-surface/6 text-on-surface-variant border-outline-variant/20 hover:bg-on-surface/10'
          "
          @click="opacityVal = p.value"
        >
          {{ p.label }}
        </button>
      </div>
    </div>

    <!-- iOS 27 / Demo HTML 1:1 实时光学折射效果预览舞台 + macOS 外观与强调色设置 -->
    <div
      class="ios27-stage rounded-2xl border border-solid border-outline-variant/18 bg-surface-panel/70 p-4 flex flex-col items-center gap-4"
    >
      <div class="w-full max-w-[390px] flex flex-col gap-3.5">
        <div
          class="ios27-preview-box"
          :class="{ 'egg-active': eggActive }"
          @touchstart.passive="onPreviewTouchStart"
          @touchmove.passive="onPreviewTouchMove"
        >
          <div
            ref="scrollBoxRef"
            class="ios27-scroll"
            @scroll="onPreviewScroll"
            @wheel="onPreviewWheel"
            @pointerdown="onPreviewPointerDown"
            @pointermove="onPreviewPointerMove"
            @pointerup="onPreviewPointerUp"
            @pointercancel="onPreviewPointerUp"
          >
            <img :src="previewBgUrl" alt="SPlayer-Next Pro 预览长图" decoding="async" />
            <div class="ios27-scroll-footer">
              {{ t("settings.liquidGlassSubpage.scrollHint") }}
            </div>
          </div>

          <div class="ios27-egg-layer" @click="exitMoofEgg" @wheel="onEggWheel">
            <img :src="eggBgUrl" alt="macOS-Terminal 彩蛋" decoding="async" />
          </div>

          <div class="ios27-float-bar">
            <div
              ref="floatMenuRef"
              class="ios27-float-circle"
              :title="t('settings.liquidGlassSubpage.showScene')"
              @click="toggleMoofEgg"
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.2"
                stroke-linecap="round"
              >
                <path d="M4 7h16M6 12h12M9 17h6" />
              </svg>
            </div>
            <div ref="searchPillRef" class="ios27-float-search" @click="exitMoofEgg">
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.2"
                stroke-linecap="round"
                style="opacity: 0.78"
              >
                <circle cx="11" cy="11" r="7" />
                <path d="M20 20l-3.8-3.8" />
              </svg>
              <span
                class="ios27-search-text"
                :class="searchTextMode !== 'idle' ? `moof-${searchTextMode}` : ''"
              >
                {{ searchText || t("common.search") }}
              </span>
            </div>
          </div>
        </div>

        <LiquidGlassSlider v-model="opacityVal" compact :show-hint="false" />

        <p class="m-0 px-1 text-xs leading-relaxed text-on-surface-variant/75">
          {{ t("settings.liquidGlassOpacity.hint") }}
        </p>
      </div>

      <!-- 1:1 macOS 外观与主题颜色设置（已移除文本高亮标记颜色） -->
      <div class="mac-pref-wrap w-full max-w-[540px]">
        <div class="mac-pref-group">
          <div class="mac-pref-row" :class="appearanceLocked ? 'opacity-50' : ''">
            <span class="mac-pref-label">{{ t("settings.group.appearance") }}</span>
            <div class="mac-appear-thumbs">
              <button
                v-for="item in appearanceOptions"
                :key="item.mode"
                type="button"
                class="mac-appear-btn"
                :class="{ active: theme.mode === item.mode }"
                :disabled="appearanceLocked"
                @click="selectAppearanceMode(item.mode)"
              >
                <div class="mac-thumb" :class="item.thumbClass">
                  <div class="mac-thumb-dots">
                    <i style="background: #ff5f57" />
                    <i style="background: #febc2e" />
                    <i style="background: #28c840" />
                  </div>
                </div>
                <span>{{ item.label }}</span>
              </button>
            </div>
          </div>
        </div>

        <div class="mac-pref-section-title">
          {{ t("settings.liquidGlassSubpage.themeSection") }}
        </div>
        <div class="mac-pref-group">
          <div class="mac-pref-row">
            <div class="min-w-0">
              <div class="mac-pref-label">
                {{ t("settings.liquidGlassAccent.followThemeLabel") }}
              </div>
              <div class="text-xs text-on-surface-variant/75 mt-0.5">
                {{ t("settings.liquidGlassAccent.followThemeDesc") }}
              </div>
            </div>
            <SSwitch v-model="followThemeColor" />
          </div>

          <div
            class="mac-pref-row mac-pref-row--swatches"
            :class="followThemeColor ? 'opacity-65' : ''"
          >
            <span class="mac-pref-label mt-0.5">
              {{ t("settings.liquidGlassSubpage.colorLabel") }}
            </span>
            <div class="mac-swatches-row">
              <div v-for="opt in accentOptions" :key="opt.key" class="mac-swatch-item">
                <button
                  type="button"
                  class="mac-swatch-btn"
                  :class="{
                    active:
                      !followThemeColor && settings.appearance.liquidGlassAccentColor === opt.key,
                  }"
                  :title="opt.label"
                  :aria-label="opt.label"
                  :style="{ background: opt.swatch }"
                  @click="selectAccentPreset(opt.key)"
                />
                <span class="mac-swatch-name">{{ opt.label }}</span>
              </div>
              <div class="mac-swatch-item">
                <button
                  type="button"
                  class="mac-free-color-btn"
                  :class="{ active: isCustomHexAccent }"
                  :style="{ '--free-pick-bg': activeCustomHex }"
                  :title="t('settings.liquidGlassSubpage.customColorTitle')"
                  :aria-label="t('settings.liquidGlassSubpage.customColor')"
                  @click="openFreeColorModal"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2.4"
                    stroke-linecap="round"
                  >
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                </button>
                <span class="mac-swatch-name">
                  {{ t("settings.liquidGlassSubpage.customColor") }}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 独立自由选色窗口（NSColorPanel） -->
    <Teleport to="body">
      <div
        v-if="freeColorOpen"
        class="free-color-modal-portal open"
        role="dialog"
        aria-modal="true"
        :aria-label="t('settings.liquidGlassSubpage.freeColorTitle')"
      >
        <div class="free-color-modal-backdrop" @click="closeFreeColorModal" />
        <div ref="freeColorWindowRef" class="free-color-window">
          <div class="free-color-titlebar">
            <button
              type="button"
              class="free-color-close"
              :aria-label="t('common.close')"
              @click="closeFreeColorModal"
            />
            <span class="free-color-title">
              {{ t("settings.liquidGlassSubpage.freeColorTitle") }}
            </span>
            <button type="button" class="free-color-done" @click="closeFreeColorModal">
              {{ t("settings.liquidGlassSubpage.done") }}
            </button>
          </div>

          <div class="macos-cp-head">
            <span>{{ t("settings.liquidGlassSubpage.colorWheelLabel") }}</span>
            <span class="font-mono font-medium text-xs">{{ pickedRgbLabel }}</span>
          </div>

          <div
            ref="wheelBoxRef"
            class="macos-wheel-box"
            @pointerdown="onWheelPointerDown"
            @pointermove="onWheelPointerMove"
            @pointerup="onWheelPointerUp"
            @pointercancel="onWheelPointerUp"
          >
            <canvas ref="wheelCanvasRef" width="176" height="176" class="block rounded-full" />
            <div class="macos-wheel-cursor" :style="wheelCursorStyle" />
          </div>

          <div class="macos-v-row">
            <span>{{ t("settings.liquidGlassSubpage.brightnessLabel") }}</span>
            <input
              type="range"
              class="macos-v-slider"
              min="20"
              max="100"
              :value="Math.round(wheelVal * 100)"
              @input="onBrightnessInput"
            />
          </div>

          <div class="macos-readout">
            <div class="macos-preview-chip" :style="{ background: activeCustomHex }" />
            <input
              type="text"
              class="macos-hex-input"
              :value="customHexInput"
              maxlength="7"
              @input="onHexInput"
            />
          </div>

          <div class="macos-crayons">
            <button
              v-for="hex in CRAYON_COLORS"
              :key="hex"
              type="button"
              class="macos-crayon"
              :style="{ background: hex }"
              :title="hex"
              :aria-label="hex"
              @click="selectCrayonColor(hex)"
            />
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.ios27-preview-box {
  position: relative;
  width: 100%;
  height: 372px;
  border-radius: 28px;
  overflow: hidden;
  contain: layout style paint;
  background: #f5f4ef;
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.18);
  border: 1px solid rgba(255, 255, 255, 0.14);
}
:global(:root:not(.dark)) .ios27-preview-box {
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.12);
  border: 1px solid rgba(0, 0, 0, 0.08);
}
.ios27-scroll {
  position: absolute;
  inset: 0;
  overflow-y: auto;
  overflow-x: hidden;
  scroll-behavior: smooth;
  overscroll-behavior: contain;
  background: #f5f4ef;
  transition:
    transform 0.42s cubic-bezier(0.22, 1, 0.36, 1),
    opacity 0.32s ease;
}
.ios27-scroll::-webkit-scrollbar {
  width: 4px;
}
.ios27-scroll::-webkit-scrollbar-thumb {
  background: rgba(0, 0, 0, 0.22);
  border-radius: 4px;
}
.ios27-scroll img {
  display: block;
  width: 100%;
  height: auto;
  pointer-events: none;
  user-select: none;
}
.ios27-scroll-footer {
  padding: 8px 18px 82px;
  font-size: 11.5px;
  color: #8e8e93;
  text-align: center;
}
.ios27-egg-layer {
  position: absolute;
  inset: 0;
  z-index: 4;
  transform: translateY(100%);
  opacity: 0;
  pointer-events: none;
  cursor: pointer;
  transition:
    transform 0.52s cubic-bezier(0.22, 1.06, 0.36, 1),
    opacity 0.38s ease;
}
.ios27-preview-box.egg-active .ios27-egg-layer {
  transform: translateY(0);
  opacity: 1;
  pointer-events: auto;
}
.ios27-preview-box.egg-active .ios27-scroll {
  transform: translateY(-28px) scale(0.97);
  opacity: 0;
}
.ios27-egg-layer img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  pointer-events: none;
}
.ios27-float-bar {
  position: absolute;
  left: 16px;
  right: 16px;
  bottom: 16px;
  z-index: 8;
  display: flex;
  align-items: center;
  gap: 10px;
  pointer-events: none;
}
.ios27-float-circle {
  width: 44px;
  height: 44px;
  border-radius: 22px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #f5f5f7;
  pointer-events: auto;
  cursor: pointer;
  background: rgba(var(--lg-glass-rgb), var(--lg-glass-tint-alpha));
  box-shadow:
    0 6px 20px var(--lg-glass-shadow),
    inset 0 1px 1.2px var(--lg-glass-rim);
  border: 1px solid rgba(255, 255, 255, 0.22);
  transition:
    color 0.22s ease,
    border-color 0.22s ease;
}
:global(:root:not(.dark)) .ios27-float-circle {
  color: #1c1c1e;
  border-color: rgba(255, 255, 255, 0.58);
}
.ios27-float-search {
  flex: 1;
  height: 44px;
  border-radius: 22px;
  padding: 0 16px;
  display: flex;
  align-items: center;
  gap: 9px;
  color: #f5f5f7;
  font-size: 16px;
  pointer-events: auto;
  cursor: pointer;
  background: rgba(var(--lg-glass-rgb), var(--lg-glass-tint-alpha));
  box-shadow:
    0 6px 20px var(--lg-glass-shadow),
    inset 0 1px 1.2px var(--lg-glass-rim);
  border: 1px solid rgba(255, 255, 255, 0.22);
  transition:
    color 0.22s ease,
    border-color 0.22s ease;
}
:global(:root:not(.dark)) .ios27-float-search {
  color: #1c1c1e;
  border-color: rgba(255, 255, 255, 0.58);
}
.ios27-search-text {
  font-family: var(--lg-sf-text, inherit);
  font-size: 16px;
  color: rgba(245, 245, 247, 0.78);
  transition: color 0.25s ease;
}
:global(:root:not(.dark)) .ios27-search-text {
  color: rgba(28, 28, 30, 0.72);
}
.ios27-search-text.moof-rainbow {
  font-weight: 600;
  background: linear-gradient(90deg, #ff3b30, #ff9500, #ffcc00, #34c759, #007aff, #af52de);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}
.ios27-search-text.moof-solid {
  font-weight: 500;
  color: rgba(245, 245, 247, 0.94);
}
:global(:root:not(.dark)) .ios27-search-text.moof-solid {
  color: rgba(28, 28, 30, 0.9);
}

/* 1:1 macOS 系统设置 · 外观与强调色色板 */
.mac-pref-wrap {
  margin-top: 4px;
  padding-top: 16px;
  border-top: 1px solid rgba(var(--s-on-surface), 0.1);
}
.mac-pref-group {
  --mac-group-bg: rgba(255, 255, 255, 0.055);
  background: var(--mac-group-bg);
  border: 0.5px solid rgba(var(--s-on-surface), 0.12);
  border-radius: 14px;
  padding: 0 16px;
}
:global(:root:not(.dark)) .mac-pref-group {
  --mac-group-bg: rgba(0, 0, 0, 0.032);
}
.mac-pref-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 13px 0;
}
.mac-pref-row--swatches {
  align-items: flex-start;
  padding-top: 15px;
}
.mac-pref-row + .mac-pref-row {
  border-top: 0.5px solid rgba(var(--s-on-surface), 0.1);
}
.mac-pref-label {
  font-size: 13.5px;
  font-weight: 500;
  color: rgb(var(--s-on-surface));
  white-space: nowrap;
}
.mac-pref-section-title {
  margin: 16px 0 8px 4px;
  font-size: 13.5px;
  font-weight: 700;
  color: rgb(var(--s-on-surface));
}
.mac-appear-thumbs {
  display: flex;
  align-items: flex-start;
  gap: 14px;
  flex-wrap: wrap;
}
.mac-appear-btn {
  background: none;
  border: 0;
  padding: 0;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  color: rgba(var(--s-on-surface-variant), 0.8);
  font-size: 11.5px;
  font-weight: 500;
}
.mac-appear-btn:disabled {
  cursor: not-allowed;
}
.mac-appear-btn.active {
  color: rgb(var(--s-on-surface));
  font-weight: 700;
}
.mac-thumb {
  position: relative;
  width: 66px;
  height: 44px;
  border-radius: 8px;
  overflow: hidden;
  border: 2px solid transparent;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.22);
  transition:
    border-color 0.16s ease,
    transform 0.14s ease;
}
.mac-appear-btn.active .mac-thumb {
  border-color: var(--lg-accent, #0088ff);
  box-shadow:
    0 0 0 1px var(--lg-accent, #0088ff),
    0 3px 10px rgba(0, 136, 255, 0.28);
}
.mac-appear-btn:active .mac-thumb {
  transform: scale(0.96);
}
.mac-thumb-light {
  background: linear-gradient(135deg, #d7ecff 0%, #7eb8f7 48%, #4789e6 100%);
}
.mac-thumb-light::after {
  content: "";
  position: absolute;
  right: -4px;
  bottom: -4px;
  width: 42px;
  height: 24px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.94);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.16);
}
.mac-thumb-dark {
  background: linear-gradient(135deg, #273770 0%, #162357 52%, #0a1026 100%);
}
.mac-thumb-dark::after {
  content: "";
  position: absolute;
  right: -4px;
  bottom: -4px;
  width: 42px;
  height: 24px;
  border-radius: 6px;
  background: rgba(22, 24, 30, 0.95);
  box-shadow: 0 1px 5px rgba(0, 0, 0, 0.45);
}
.mac-thumb-auto {
  background: linear-gradient(90deg, #8ec5fc 0%, #8ec5fc 50%, #1b285c 50%, #0b1128 100%);
}
.mac-thumb-auto::before {
  content: "";
  position: absolute;
  left: 6px;
  bottom: -4px;
  width: 27px;
  height: 24px;
  border-radius: 6px 0 0 0;
  background: rgba(255, 255, 255, 0.94);
}
.mac-thumb-auto::after {
  content: "";
  position: absolute;
  right: -4px;
  bottom: -4px;
  width: 37px;
  height: 24px;
  border-radius: 6px 0 0 0;
  background: rgba(20, 22, 28, 0.95);
}
.mac-thumb-dots {
  position: absolute;
  bottom: 8px;
  right: 8px;
  z-index: 2;
  display: flex;
  gap: 3px;
}
.mac-thumb-dots i {
  width: 4.5px;
  height: 4.5px;
  border-radius: 50%;
  display: block;
}
.mac-swatches-row {
  display: flex;
  align-items: flex-start;
  gap: 11px;
  flex-wrap: wrap;
  justify-content: flex-end;
  padding-bottom: 18px;
}
.mac-swatch-item {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
}
.mac-swatch-btn {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  border: 0;
  padding: 0;
  cursor: pointer;
  position: relative;
  box-shadow: inset 0 0 0 0.5px rgba(0, 0, 0, 0.16);
  transition:
    transform 0.14s ease,
    box-shadow 0.16s ease;
}
.mac-swatch-btn:hover {
  transform: scale(1.1);
}
.mac-swatch-btn.active {
  box-shadow:
    0 0 0 2px var(--mac-group-bg),
    0 0 0 4px var(--lg-accent, #0088ff);
}
.mac-swatch-name {
  position: absolute;
  top: 28px;
  font-size: 11px;
  color: rgba(var(--s-on-surface-variant), 0.78);
  white-space: nowrap;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.15s ease;
}
.mac-swatch-btn.active + .mac-swatch-name,
.mac-free-color-btn.active + .mac-swatch-name {
  opacity: 1;
  color: rgb(var(--s-on-surface));
  font-weight: 500;
}
.mac-free-color-btn {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  border: 0;
  padding: 0;
  cursor: pointer;
  background: conic-gradient(
    #ff3b30,
    #ff9500,
    #ffcc00,
    #34c759,
    #007aff,
    #af52de,
    #ff2d55,
    #ff3b30
  );
  display: inline-flex;
  align-items: center;
  justify-content: center;
  position: relative;
  transition:
    transform 0.14s ease,
    box-shadow 0.16s ease;
}
.mac-free-color-btn::before {
  content: "";
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--free-pick-bg, #1c1c1e);
  box-shadow: inset 0 0 0 0.5px rgba(255, 255, 255, 0.28);
}
.mac-free-color-btn svg {
  position: absolute;
  width: 10px;
  height: 10px;
  color: #ffffff;
  pointer-events: none;
}
.mac-free-color-btn:hover {
  transform: scale(1.12);
}
.mac-free-color-btn.active {
  box-shadow:
    0 0 0 2px var(--mac-group-bg),
    0 0 0 4px var(--lg-accent, #0088ff);
}
</style>

<style>
/* 独立自由选色窗口（NSColorPanel，挂载于 body） */
.free-color-modal-portal {
  position: fixed;
  inset: 0;
  z-index: 160;
  display: flex;
  align-items: center;
  justify-content: center;
}
.free-color-modal-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.28);
}
.free-color-window {
  position: relative;
  z-index: 2;
  width: min(312px, calc(100vw - 32px));
  border-radius: 22px;
  padding: 14px 16px 16px;
  background: rgba(var(--lg-glass-rgb, 32, 32, 32), max(var(--lg-glass-tint-alpha, 0.22), 0.28));
  border: 0.5px solid rgba(255, 255, 255, 0.22);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
  color: rgb(var(--s-on-surface));
  display: flex;
  flex-direction: column;
  gap: 10px;
}
:root:not(.dark) .free-color-window {
  background: rgba(255, 255, 255, 0.82);
  border-color: rgba(0, 0, 0, 0.1);
}
.free-color-titlebar {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.free-color-close {
  width: 13px;
  height: 13px;
  border-radius: 50%;
  border: 0;
  padding: 0;
  background: #ff5f57;
  cursor: pointer;
}
.free-color-title {
  font-size: 13px;
  font-weight: 700;
}
.free-color-done {
  border: 0;
  border-radius: 999px;
  padding: 5px 12px;
  background: var(--lg-accent, #0088ff);
  color: #ffffff;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.macos-cp-head {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
  opacity: 0.82;
}
.macos-wheel-box {
  position: relative;
  width: 176px;
  height: 176px;
  margin: 0 auto 2px;
  border-radius: 50%;
  box-shadow:
    0 6px 22px rgba(0, 0, 0, 0.35),
    inset 0 0 0 1px rgba(255, 255, 255, 0.18);
  cursor: crosshair;
  touch-action: none;
}
.macos-wheel-cursor {
  position: absolute;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  border: 2.5px solid #ffffff;
  box-shadow: 0 1px 5px rgba(0, 0, 0, 0.65);
  transform: translate(-50%, -50%);
  pointer-events: none;
}
.macos-v-row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
  opacity: 0.85;
}
.macos-v-slider {
  flex: 1;
  accent-color: var(--lg-accent, #0088ff);
  cursor: pointer;
}
.macos-readout {
  width: 100%;
  display: grid;
  grid-template-columns: 36px 1fr;
  gap: 10px;
  align-items: center;
  padding: 8px 10px;
  border-radius: 10px;
  background: rgba(128, 128, 128, 0.12);
}
.macos-preview-chip {
  width: 36px;
  height: 36px;
  border-radius: 9px;
  border: 1px solid rgba(255, 255, 255, 0.24);
}
.macos-hex-input {
  width: 100%;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid rgba(128, 128, 128, 0.28);
  background: rgba(0, 0, 0, 0.2);
  color: inherit;
  font-family: ui-monospace, SFMono-Regular, monospace;
  font-size: 12.5px;
  font-weight: 600;
}
:root:not(.dark) .macos-hex-input {
  background: rgba(255, 255, 255, 0.94);
}
.macos-crayons {
  width: 100%;
  display: grid;
  grid-template-columns: repeat(6, 1fr);
  gap: 6px;
}
.macos-crayon {
  height: 18px;
  border-radius: 5px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  cursor: pointer;
  transition: transform 0.14s ease;
}
.macos-crayon:hover {
  transform: translateY(-2px);
}
</style>
