<script setup lang="ts">
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { useThemeStore } from "@/stores/theme";
import { useKaraokeVocal } from "@/composables/useKaraokeVocal";
import { isWordPinyinRuby } from "@/utils/lyric/chineseRuby";
import { LiquidGlassUI } from "@/vendor/liquid-glass-ui";
import {
  mountGlassPortalWidget,
  RAW_AM_ICONS,
  type MountedGlassMenu,
} from "@/composables/useLiquidGlassWidget";
import { useFullPlayer } from "../../context";

/**
 * 歌词工具栏（保留新版 demo.html 矢量 K 歌/翻译按钮，并恢复翻译按钮的 Liquid Glass 液滴弹出菜单）
 * split 布局（竖屏默认）：最左为音译/翻译液滴菜单，最右同高为 K 歌音量胶囊
 * row 布局：右侧底部水平并排
 * rail 布局（横屏默认）：右上竖排（上为 K 歌，下为音译/翻译液滴菜单）
 */

type KaraokeWidget = ReturnType<typeof LiquidGlassUI.GlassKaraokeButton>;

/** 与新版 demo.html 一致的 K 歌麦克风矢量图标 */
const AM_KARAOKE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100" fill="currentColor">  <path fill-rule="evenodd" d="M48.24,72.87L47.93,72.99L47.63,73.42L46.47,78.35L46.17,79.08L45.80,79.62L45.01,80.41L44.16,80.90L38.87,82.18L38.44,82.48L38.32,82.73L38.32,83.21L38.44,83.45L38.87,83.76L44.04,84.98L44.65,85.28L45.50,85.95L46.11,86.74L46.47,87.59L47.69,92.70L48.05,93.00L48.60,93.07L49.15,92.64L50.36,87.47L51.03,86.25L51.70,85.58L52.92,84.91L58.09,83.70L58.39,83.39L58.52,82.85L58.39,82.54L58.09,82.24L52.98,81.02L52.37,80.78L51.64,80.29L50.85,79.44L50.36,78.47L49.21,73.48L48.84,72.99L48.60,72.87Z M76.46,50.18L76.16,50.30L75.67,50.91L73.97,58.27L73.48,59.31L72.87,60.16L71.96,61.01L70.68,61.74L68.73,62.29L62.96,63.63L62.53,63.87L62.35,64.11L62.23,64.84L62.47,65.39L62.90,65.69L70.38,67.46L71.41,67.94L72.26,68.55L73.30,69.71L73.97,71.05L75.67,78.41L75.97,78.89L76.40,79.14L76.82,79.20L77.37,79.01L77.74,78.59L79.38,71.47L79.99,70.01L80.66,69.10L81.51,68.31L83.09,67.46L90.57,65.69L91.12,65.21L91.24,64.48L90.94,63.87L90.51,63.63L83.27,61.92L81.93,61.31L81.20,60.77L80.23,59.67L79.62,58.58L77.74,50.73L77.43,50.36L77.19,50.24Z M55.29,16.30L52.92,18.67L51.89,20.19L51.09,21.78L50.61,23.11L50.18,25.12L50.06,26.46L50.18,28.83L13.69,69.53L13.14,70.92L13.02,72.63L13.38,74.15L14.29,75.61L9.55,80.54L9.06,81.20L8.76,82.06L8.70,82.97L8.94,83.94L9.31,84.55L10.16,85.34L11.74,85.83L13.38,85.40L18.73,79.93L19.95,80.60L21.29,80.96L23.24,80.84L25.06,79.99L64.78,42.52L66.24,42.58L67.94,42.40L71.17,41.42L73.84,39.84L76.52,37.35Z M52.25,35.89L53.71,37.77L54.99,39.05L56.02,39.90L57.48,40.88L21.78,75.43L18.55,72.26L18.67,72.02L51.70,36.37Z M23.18,13.75L22.81,13.87L22.45,14.29L21.05,20.26L20.68,21.11L20.13,21.90L19.10,22.81L18.13,23.30L11.98,24.76L11.56,25.12L11.44,25.79L11.62,26.22L12.04,26.52L18.07,27.92L19.16,28.47L19.83,29.01L20.56,29.93L21.11,31.20L22.45,36.98L22.87,37.41L23.54,37.47L23.91,37.29L24.15,36.98L25.55,31.02L26.28,29.56L27.25,28.59L28.35,27.98L34.55,26.52L34.98,26.22L35.16,25.79L35.16,25.43L35.04,25.12L34.61,24.76L28.65,23.36L27.68,22.93L27.01,22.45L26.28,21.65L25.85,20.99L25.55,20.26L24.15,14.29L23.84,13.93Z M61.80,9.85L60.64,10.83L58.82,12.65L80.05,33.70L80.17,33.70L82.54,31.20L83.94,29.14L84.91,27.01L85.46,25.12L85.64,24.03L85.77,21.72L85.58,19.89L85.28,18.49L84.55,16.42L83.76,14.90L82.79,13.44L81.81,12.29L80.47,10.95L78.22,9.18L76.95,8.45L75.43,7.79L72.99,7.12L71.47,6.93L69.46,6.93L67.40,7.24L64.66,8.15L63.26,8.88Z"/></svg>`;

/** 与新版 demo.html 一致的歌词翻译双气泡矢量图标 */
const AM_TRANSLATE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100" fill="currentColor">  <path fill-rule="evenodd" d="M9.80,20.94L8.76,22.33L7.92,24.01L7.38,25.84L7.03,28.27L6.93,45.00L7.43,49.60L8.66,52.72L9.70,54.16L11.49,55.79L13.07,56.73L14.80,57.38L19.60,58.02L19.70,65.54L20.15,66.78L21.14,67.82L22.97,68.27L24.90,67.57L35.99,57.97L43.32,57.92L43.56,62.18L44.31,65.20L45.84,67.82L47.92,69.75L49.95,70.84L52.67,71.53L56.14,71.78L63.91,71.78L74.55,81.63L75.99,82.48L77.67,82.67L79.16,81.98L79.80,81.19L80.20,80.15L80.35,71.83L84.31,71.44L86.98,70.59L89.60,68.81L91.39,66.58L92.48,63.91L92.97,60.35L92.87,42.87L92.38,40.15L91.39,37.82L90.10,36.09L87.82,34.26L84.70,33.07L81.14,32.67L56.63,32.67L56.29,26.58L55.74,24.41L54.90,22.57L53.71,20.94L51.93,19.36L49.80,18.22L47.72,17.62L44.16,17.28L17.67,17.38L15.54,17.67L13.37,18.37L11.39,19.50Z M57.62,45.50L57.92,45.25L58.27,45.15L78.07,45.15L78.51,45.30L78.86,45.64L78.96,45.89L78.96,48.12L78.76,48.51L78.12,48.86L75.20,48.86L74.46,50.84L73.17,53.32L72.18,54.80L70.84,56.44L71.29,56.83L72.43,57.57L74.50,58.71L76.68,59.65L78.71,60.35L79.06,60.79L79.11,61.24L77.82,63.32L77.33,63.66L76.88,63.66L74.16,62.62L71.49,61.29L69.80,60.25L68.22,59.06L65.84,60.79L63.32,62.18L61.73,62.87L59.65,63.61L59.11,63.71L58.61,63.51L58.37,63.22L57.28,61.29L57.28,60.89L57.38,60.64L57.87,60.25L59.95,59.60L61.63,58.91L63.02,58.22L64.80,57.13L65.50,56.53L63.91,54.65L62.62,52.67L61.73,50.94L60.94,48.91L58.22,48.86L57.82,48.71L57.52,48.42L57.38,47.92L57.38,46.14L57.43,45.84Z M64.75,48.86L65.54,50.59L66.19,51.68L67.03,52.87L68.17,54.16L68.76,53.47L69.85,51.93L70.40,50.99L71.34,48.96L71.34,48.86Z M67.08,38.22L67.62,38.27L68.07,38.66L69.21,40.54L70.00,42.28L69.95,42.87L69.65,43.22L67.33,44.11L66.93,44.06L66.49,43.71L65.79,42.13L64.55,40.25L64.41,39.90L64.46,39.55L64.80,39.11Z M48.81,22.97L49.70,23.61L50.45,24.41L51.14,25.59L51.44,26.44L51.83,29.16L51.88,33.02L49.41,33.81L47.52,34.95L45.64,36.83L44.41,38.96L43.76,41.09L43.47,43.22L43.32,47.52L43.32,53.17L42.52,53.27L35.25,53.27L34.65,53.42L33.91,53.86L24.11,62.38L24.06,55.20L23.61,54.16L23.02,53.61L22.28,53.32L17.57,53.12L15.35,52.57L14.41,52.08L13.17,50.94L12.57,50.05L12.08,48.81L11.78,47.23L11.63,44.80L11.63,30.40L11.98,26.83L12.38,25.59L12.82,24.75L13.91,23.51L15.40,22.62L17.08,22.18L19.46,21.98L44.06,21.98L47.18,22.33Z M30.05,27.13L29.50,27.43L29.11,27.82L28.66,28.66L22.48,46.09L22.43,47.03L22.52,47.38L22.97,47.92L23.66,48.22L24.75,48.27L25.30,48.17L25.84,47.92L26.19,47.62L26.58,47.03L27.97,42.92L35.50,42.92L36.68,46.49L37.03,47.28L37.33,47.67L37.62,47.92L38.37,48.22L39.46,48.27L40.15,48.12L40.59,47.87L40.99,47.33L41.09,46.98L41.04,46.09L34.75,28.42L34.41,27.82L34.01,27.43L33.32,27.08L32.82,26.98L30.64,26.98Z M31.68,31.14L31.78,31.14L31.88,31.29L32.23,32.57L34.50,39.55L34.46,39.65L28.96,39.60Z"/></svg>`;

const props = withDefaults(
  defineProps<{
    /** 按钮尺寸模式：横屏或竖屏 */
    mode?: "landscape" | "portrait";
    /** 排列方式：rail 为右上竖排，split 为底部左右同高分置（竖屏默认），row 为右下并排 */
    layout?: "rail" | "row" | "split";
    /** 是否处于隐藏状态（隐藏时自动收起弹层并屏蔽触发） */
    hidden?: boolean;
  }>(),
  { mode: "landscape", layout: undefined, hidden: false },
);

const isPortrait = computed(() => props.mode === "portrait");
const effectiveLayout = computed(() => props.layout ?? (isPortrait.value ? "split" : "rail"));
const isHorizontalLayout = computed(
  () => effectiveLayout.value === "row" || effectiveLayout.value === "split",
);
const isSplitLayout = computed(() => effectiveLayout.value === "split");

const { t } = useI18n();
const media = useMediaStore();
const status = useStatusStore();
const settings = useSettingsStore();
const theme = useThemeStore();
const { onBarEnter, onBarLeave } = useFullPlayer();

const hasTrack = computed(() => Boolean(media.track ?? status.currentTrack));

/** 检测当前歌词实际具备哪些辅助显示内容（分离原生 Ruby 与中文拼音，互不影响） */
const lyricCapabilities = computed(() => {
  let hasTranslation = false;
  let hasRomanization = false;
  let hasRuby = false;
  let hasPinyin = false;
  for (const line of media.parsedLyric) {
    if (!hasTranslation && line.translatedLyric?.trim()) {
      hasTranslation = true;
    }
    if (!hasRomanization && line.romanLyric?.trim()) {
      hasRomanization = true;
    }
    if (!hasRomanization || !hasRuby || !hasPinyin) {
      for (const word of line.words ?? []) {
        if (!hasRomanization && word.romanWord?.trim()) {
          hasRomanization = true;
        }
        if (word.ruby?.some((span) => Boolean(span.word?.trim()))) {
          if (isWordPinyinRuby(word)) {
            hasPinyin = true;
          } else {
            hasRuby = true;
          }
        }
        if (hasRomanization && hasRuby && hasPinyin) break;
      }
    }
    if (hasTranslation && hasRomanization && hasRuby && hasPinyin) break;
  }
  return { hasTranslation, hasRomanization, hasRuby, hasPinyin };
});

/** 当前歌词是否存在音译、翻译、Ruby 或拼音之一 */
const hasSubLyric = computed(
  () =>
    lyricCapabilities.value.hasRomanization ||
    lyricCapabilities.value.hasTranslation ||
    lyricCapabilities.value.hasRuby ||
    lyricCapabilities.value.hasPinyin,
);

const { enabled: karaokeEnabled, sliderValue, setSliderValue, toggle, disable } = useKaraokeVocal();

const railVisible = computed(() => hasTrack.value || hasSubLyric.value || karaokeEnabled.value);

/** 音译总开关（同步控制逐行音译与逐字音译，确保 TTML/AMLL 音译即时生效） */
const romanizationEnabled = computed(() =>
  Boolean(settings.lyric.showRomanization || settings.lyric.showWordRomanization),
);

/** 仅列出当前歌曲歌词实际存在的显示开关，操作直接写入全局 lyric 设置 */
const switches = computed(() => {
  const { hasRomanization, hasTranslation, hasRuby, hasPinyin } = lyricCapabilities.value;
  return [
    ...(hasRomanization
      ? [
          {
            key: "showRomanization",
            label: romanizationEnabled.value
              ? t("player.hideRomanization")
              : t("player.showRomanization"),
            iconSvg: RAW_AM_ICONS.pronunciation,
            checked: romanizationEnabled.value,
            toggle: () => {
              const next = !romanizationEnabled.value;
              settings.lyric.showRomanization = next;
              settings.lyric.showWordRomanization = next;
            },
          },
        ]
      : []),
    ...(hasTranslation
      ? [
          {
            key: "showTranslation",
            label: settings.lyric.showTranslation
              ? t("player.hideTranslation")
              : t("player.showTranslation"),
            iconSvg: RAW_AM_ICONS.lyricTranslate,
            checked: Boolean(settings.lyric.showTranslation),
            toggle: () => {
              settings.lyric.showTranslation = !settings.lyric.showTranslation;
            },
          },
        ]
      : []),
    ...(hasPinyin
      ? [
          {
            key: "showPinyin",
            label: settings.lyric.chineseRuby ? t("player.hidePinyin") : t("player.showPinyin"),
            iconSvg: RAW_AM_ICONS.ruby,
            checked: Boolean(settings.lyric.chineseRuby),
            toggle: () => {
              settings.lyric.chineseRuby = !settings.lyric.chineseRuby;
            },
          },
        ]
      : []),
    ...(hasRuby
      ? [
          {
            key: "showRuby",
            label: settings.lyric.showRuby ? t("player.hideRuby") : t("player.showRuby"),
            iconSvg: RAW_AM_ICONS.ruby,
            checked: Boolean(settings.lyric.showRuby),
            toggle: () => {
              settings.lyric.showRuby = !settings.lyric.showRuby;
            },
          },
        ]
      : []),
  ];
});

const subLyricActive = computed(() => switches.value.some((sw) => sw.checked));

const karaokeMountRef = ref<HTMLElement | null>(null);
const translateMountRef = ref<HTMLElement | null>(null);

let karaokeWidget: KaraokeWidget | null = null;
let wheelCleanup: (() => void) | null = null;
let mountedTranslateMenu: MountedGlassMenu | null = null;
let platterHoverCleanup: (() => void) | null = null;
let translateActiveDiscEl: HTMLElement | null = null;
let translateIconEl: HTMLElement | null = null;
let translateTriggerEl: HTMLElement | null = null;
let menuLabelRefreshTimer: ReturnType<typeof setTimeout> | undefined;

/** 为内联 SVG 注入满容器尺寸属性，避免在弹层菜单项中尺寸坍缩 */
const normalizeInlineSvg = (rawSvg: string): string =>
  rawSvg
    .trim()
    .replace(
      /<svg\b([^>]*)>/i,
      '<svg$1 width="100%" height="100%" style="width:100%;height:100%;display:block">',
    );

/**
 * 包装内联 SVG 以显式尺寸渲染在 Liquid Glass 菜单条目中
 * @param rawSvg - 原始 SVG 字符串
 * @param wrapperClass - 外层容器类名
 * @returns 带尺寸包装的 HTML 字符串
 */
const wrapSvgIcon = (rawSvg: string, wrapperClass: string): string =>
  `<span class="${wrapperClass}">${normalizeInlineSvg(rawSvg)}</span>`;

const { height: windowHeight } = useWindowSize();
/** 按视口高度自适应工具按钮尺寸（常规屏 40px，Windows 高 DPI 紧凑逻辑高度同步缩放防碰撞） */
const toolSizePx = computed(() =>
  Math.round(Math.min(40, Math.max(28, windowHeight.value * 0.043))),
);
const karaokeExpandedHeightPx = computed(() => Math.round(toolSizePx.value * 2.25));

/** 销毁已挂载的 K歌组件与滚轮监听 */
const teardownKaraoke = (): void => {
  wheelCleanup?.();
  wheelCleanup = null;
  karaokeWidget?.destroy();
  karaokeWidget = null;
  if (karaokeMountRef.value) karaokeMountRef.value.innerHTML = "";
};

/** 挂载 HTML 原生风格的 GlassKaraokeButton */
const mountKaraoke = (): void => {
  teardownKaraoke();
  const host = karaokeMountRef.value;
  if (!host) return;
  const widget = LiquidGlassUI.GlassKaraokeButton({
    active: karaokeEnabled.value,
    vocalLevel: sliderValue.value,
    size: toolSizePx.value,
    expandedHeight: karaokeExpandedHeightPx.value,
    minFillRatio: 0.88,
    iconSvg: AM_KARAOKE_SVG,
    fixed: true,
    ariaLabel: t("player.karaoke"),
    onToggle: (nextActive) => {
      if (nextActive) {
        if (!karaokeEnabled.value) {
          void Promise.resolve(toggle()).finally(() => {
            karaokeWidget?.setActive(karaokeEnabled.value);
          });
        }
      } else {
        disable();
      }
    },
    onVocalChange: (level) => {
      setSliderValue(level);
    },
  });
  host.appendChild(widget.el);
  karaokeWidget = widget;

  const onWheel = (e: WheelEvent) => {
    if (!karaokeEnabled.value || e.deltaY === 0) return;
    e.preventDefault();
    const delta = e.deltaY < 0 ? 0.05 : -0.05;
    setSliderValue(sliderValue.value + delta);
  };
  widget.el.addEventListener("wheel", onWheel, { passive: false });
  wheelCleanup = () => widget.el.removeEventListener("wheel", onWheel);
};

/** 同步翻译触发按钮的纯白反相镂空圆盘与液态玻璃激发态（严格复刻 demo.html GlassTranslateButton） */
const syncTranslateTriggerVisual = (): void => {
  const triggerEl = translateTriggerEl;
  if (!triggerEl) return;
  const active = subLyricActive.value;
  triggerEl.classList.toggle("active", active);
  triggerEl.setAttribute("aria-pressed", active ? "true" : "false");
  LiquidGlassUI.setGlassActive(triggerEl, !active);
  triggerEl.style.backgroundColor = active ? "transparent" : "rgba(255, 255, 255, 0.12)";
  if (translateActiveDiscEl) translateActiveDiscEl.style.opacity = active ? "1" : "0";
  if (translateIconEl) translateIconEl.style.opacity = active ? "0" : "1";
};

/** 就地刷新已挂载 GlassMenu 内的选项文案与勾选状态，避免销毁正在执行液滴收回动画的 Portal */
const refreshTranslateMenuItemsInPlace = (): void => {
  const platter = mountedTranslateMenu?.platterEl;
  if (!platter) return;
  const rows = platter.querySelectorAll<HTMLElement>(".lg-menu-inner .am-lyric-menu-text");
  switches.value.forEach((sw, idx) => {
    const labelEl = rows[idx];
    if (labelEl) labelEl.textContent = sw.label;
    const rowEl = labelEl?.closest<HTMLElement>(".lg-menu-item");
    if (rowEl) rowEl.classList.toggle("selected", sw.checked);
  });
};

/** 销毁已挂载的翻译液滴弹出菜单组件 */
const teardownTranslate = (): void => {
  clearTimeout(menuLabelRefreshTimer);
  platterHoverCleanup?.();
  platterHoverCleanup = null;
  translateTriggerEl = null;
  translateActiveDiscEl = null;
  translateIconEl = null;
  mountedTranslateMenu?.destroy();
  mountedTranslateMenu = null;
  if (translateMountRef.value) translateMountRef.value.innerHTML = "";
};

/** 当前液态玻璃透明度设置值（0~1，默认 0.5） */
const glassOpacity = computed(() =>
  Math.min(1, Math.max(0, Number(settings.appearance?.liquidGlassOpacity ?? 0.5))),
);

/**
 * 同步翻译弹出菜单的液态玻璃材质、透明度、上下高光边与深浅色文字配色
 * 保留 GlassMenu 原生 tier="regular" 光学折射与动态 regBlur，确保随透明度设置实时变化
 */
const syncTranslateGlassMaterial = (): void => {
  const tVal = glassOpacity.value;
  const dark = theme.isDark;
  if (typeof LiquidGlassUI.setTheme === "function") {
    LiquidGlassUI.setTheme(dark ? "dark" : "light");
  }
  if (typeof LiquidGlassUI.setTint === "function") {
    LiquidGlassUI.setTint(tVal, { silent: true });
  }
  const platter = mountedTranslateMenu?.platterEl;
  if (!platter) return;
  platter.dataset.glassTheme = dark ? "dark" : "light";
  if (dark) {
    // 对标正版 Apple Music 深色液态玻璃：内部均匀通透微提亮，无上下浑浊白雾带，随透明度从清透过渡到浓郁磨砂
    const lowT = Math.min(1, tVal * 2);
    const highT = Math.max(0, (tVal - 0.5) * 2);
    const fillR = Math.round(118 - highT * 70);
    const fillG = Math.round(110 - highT * 68);
    const fillB = Math.round(104 - highT * 66);
    const fillAlpha = tVal <= 0.5 ? 0.04 + lowT * 0.12 : 0.16 + highT * 0.4;
    const rimTop = 0.31 - tVal * 0.06;
    const rimCornerTop = 0.155 - tVal * 0.03;
    const rimShoulderTop = 0.05 - tVal * 0.012;
    const rimShoulderBot = 0.038 - tVal * 0.01;
    const rimCornerBot = 0.12 - tVal * 0.025;
    const rimBot = 0.23 - tVal * 0.045;
    const bevelTop = 0.065 - tVal * 0.015;
    const bevelBot = 0.085 - tVal * 0.02;
    platter.style.setProperty(
      "--am-glass-bg",
      `rgba(${fillR}, ${fillG}, ${fillB}, ${fillAlpha.toFixed(3)})`,
    );
    platter.style.setProperty("--am-glass-text", "rgba(255, 255, 255, 0.94)");
    platter.style.setProperty("--am-glass-text-selected", "#ffffff");
    platter.style.setProperty("--am-glass-text-shadow", "0 1px 2px rgba(0, 0, 0, 0.22)");
    platter.style.setProperty("--am-glass-hover", "rgba(255, 255, 255, 0.14)");
    platter.style.setProperty("--am-glass-rim-top", `rgba(255, 255, 255, ${rimTop.toFixed(3)})`);
    platter.style.setProperty(
      "--am-glass-rim-corner-top",
      `rgba(255, 255, 255, ${rimCornerTop.toFixed(3)})`,
    );
    platter.style.setProperty(
      "--am-glass-rim-shoulder-top",
      `rgba(255, 255, 255, ${rimShoulderTop.toFixed(3)})`,
    );
    platter.style.setProperty(
      "--am-glass-rim-shoulder-bot",
      `rgba(255, 255, 255, ${rimShoulderBot.toFixed(3)})`,
    );
    platter.style.setProperty(
      "--am-glass-rim-corner-bot",
      `rgba(255, 255, 255, ${rimCornerBot.toFixed(3)})`,
    );
    platter.style.setProperty("--am-glass-rim-bot", `rgba(255, 255, 255, ${rimBot.toFixed(3)})`);
    platter.style.setProperty("--am-glass-rim-blend", "plus-lighter");
    platter.style.setProperty(
      "--am-glass-shadow",
      `0 0 0 0.75px rgba(0, 0, 0, 0.48), 0 18px 42px rgba(0, 0, 0, 0.34), inset 0 1px 2px rgba(255, 255, 255, ${bevelTop.toFixed(3)}), inset 0 -2px 5px rgba(255, 255, 255, ${bevelBot.toFixed(3)})`,
    );
  } else {
    const fillAlpha = 0.22 + tVal * 0.5;
    const rimTop = 0.74 - tVal * 0.1;
    const rimCornerTop = 0.38 - tVal * 0.07;
    const rimShoulderTop = 0.12 - tVal * 0.025;
    const rimShoulderBot = 0.095 - tVal * 0.02;
    const rimCornerBot = 0.3 - tVal * 0.06;
    const rimBot = 0.56 - tVal * 0.09;
    const bevelTop = 0.42 - tVal * 0.08;
    const bevelBot = 0.24 - tVal * 0.06;
    platter.style.setProperty("--am-glass-bg", `rgba(250, 250, 254, ${fillAlpha.toFixed(3)})`);
    platter.style.setProperty("--am-glass-text", "rgba(17, 17, 22, 0.92)");
    platter.style.setProperty("--am-glass-text-selected", "#111116");
    platter.style.setProperty("--am-glass-text-shadow", "0 1px 0 rgba(255, 255, 255, 0.28)");
    platter.style.setProperty("--am-glass-hover", "rgba(0, 0, 0, 0.07)");
    platter.style.setProperty("--am-glass-rim-top", `rgba(255, 255, 255, ${rimTop.toFixed(3)})`);
    platter.style.setProperty(
      "--am-glass-rim-corner-top",
      `rgba(255, 255, 255, ${rimCornerTop.toFixed(3)})`,
    );
    platter.style.setProperty(
      "--am-glass-rim-shoulder-top",
      `rgba(255, 255, 255, ${rimShoulderTop.toFixed(3)})`,
    );
    platter.style.setProperty(
      "--am-glass-rim-shoulder-bot",
      `rgba(255, 255, 255, ${rimShoulderBot.toFixed(3)})`,
    );
    platter.style.setProperty(
      "--am-glass-rim-corner-bot",
      `rgba(255, 255, 255, ${rimCornerBot.toFixed(3)})`,
    );
    platter.style.setProperty("--am-glass-rim-bot", `rgba(255, 255, 255, ${rimBot.toFixed(3)})`);
    platter.style.setProperty("--am-glass-rim-blend", "normal");
    platter.style.setProperty(
      "--am-glass-shadow",
      `0 0 0 0.5px rgba(0, 0, 0, 0.14), 0 14px 36px rgba(0, 0, 0, 0.14), inset 0 1px 1.5px rgba(255, 255, 255, ${bevelTop.toFixed(3)}), inset 0 -1.5px 3px rgba(255, 255, 255, ${bevelBot.toFixed(3)})`,
    );
  }
};

/**
 * 挂载原版 Liquid Glass Portal 液滴弹出菜单到翻译按钮（即使只有 1 个选项也会弹出）：
 * 触发器沿用 demo.html 的 GlassTranslateButton，菜单保留原生 Glasmio tier="regular" 折射并随透明度设置与深浅色自适应
 */
const mountTranslate = (): void => {
  teardownTranslate();
  const host = translateMountRef.value;
  if (!host || !hasSubLyric.value) return;

  const size = toolSizePx.value;
  const iconSize = Math.round((size * 0.74) / 2) * 2;
  const list = switches.value;

  mountedTranslateMenu = mountGlassPortalWidget(host, () =>
    LiquidGlassUI.GlassMenu({
      label: " ",
      preferUp: isHorizontalLayout.value,
      align: isSplitLayout.value ? "left" : "right",
      width: 248,
      anchorGap: 0,
      keepTriggerVisible: false,
      menuFilter: { specOp: 0, bezel: 24, refr: 1.22 },
      items: list.map((sw) => ({
        value: sw.key,
        label: `<span class="am-lyric-menu-text">${sw.label}</span>`,
        icon: wrapSvgIcon(sw.iconSvg, "am-translate-item-icon"),
      })),
      onSelect: (_idx, item) => {
        const matched = switches.value.find((sw) => sw.key === item.value);
        matched?.toggle();
      },
    }),
  );

  const platter = mountedTranslateMenu.platterEl;
  if (platter) {
    platter.classList.add("am-translate-portal");
    const ghostEl = platter.querySelector<HTMLElement>(".lg-bulb-ghost");
    if (ghostEl) {
      ghostEl.innerHTML = `<span class="am-translate-ghost-icon">${normalizeInlineSvg(AM_TRANSLATE_SVG)}</span>`;
    }
    syncTranslateGlassMaterial();

    const enter = () => onBarEnter();
    const leave = () => onBarLeave();
    platter.addEventListener("pointerenter", enter);
    platter.addEventListener("pointerleave", leave);
    platterHoverCleanup = () => {
      platter.removeEventListener("pointerenter", enter);
      platter.removeEventListener("pointerleave", leave);
    };
  }

  const triggerEl = mountedTranslateMenu.view.el.querySelector<HTMLElement>(".lg-yzrt-mini");
  if (triggerEl) {
    translateTriggerEl = triggerEl;
    triggerEl.classList.add("lg-translate-btn");
    triggerEl.style.width = `${size}px`;
    triggerEl.style.height = `${size}px`;
    triggerEl.style.padding = "0";
    triggerEl.setAttribute("role", "button");
    triggerEl.setAttribute("aria-label", t("player.lyricTranslationToggle"));
    triggerEl.setAttribute("title", t("player.lyricTranslationToggle"));

    const maskUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
      AM_TRANSLATE_SVG.replace(/currentColor/g, "#ffffff"),
    )}`;
    const activeDisc = document.createElement("span");
    activeDisc.className = "lg-translate-active-disc";
    const maskImg = `linear-gradient(#fff, #fff), url("${maskUri}")`;
    activeDisc.style.webkitMaskImage = maskImg;
    activeDisc.style.maskImage = maskImg;
    activeDisc.style.webkitMaskPosition = "center, center";
    activeDisc.style.maskPosition = "center, center";
    activeDisc.style.webkitMaskSize = `100% 100%, ${iconSize}px ${iconSize}px`;
    activeDisc.style.maskSize = `100% 100%, ${iconSize}px ${iconSize}px`;
    activeDisc.style.webkitMaskRepeat = "no-repeat, no-repeat";
    activeDisc.style.maskRepeat = "no-repeat, no-repeat";
    activeDisc.style.webkitMaskComposite = "xor";
    activeDisc.style.maskComposite = "exclude";

    const iconEl = document.createElement("span");
    iconEl.className = "lg-translate-icon";
    iconEl.innerHTML = AM_TRANSLATE_SVG;
    const svgNode = iconEl.querySelector("svg");
    if (svgNode) {
      svgNode.style.width = `${iconSize}px`;
      svgNode.style.height = `${iconSize}px`;
      svgNode.style.display = "block";
    }

    triggerEl.replaceChildren(activeDisc, iconEl);
    translateActiveDiscEl = activeDisc;
    translateIconEl = iconEl;

    const active = subLyricActive.value;
    LiquidGlassUI.applyGlass(triggerEl, "lgLyricOrb", { fixed: true, initiallyHidden: active });
    syncTranslateTriggerVisual();
  }
  refreshTranslateMenuItemsInPlace();
};

onMounted(() => {
  mountKaraoke();
  mountTranslate();
});

watch(toolSizePx, () => {
  mountKaraoke();
  if (hasSubLyric.value) mountTranslate();
});

watch(karaokeEnabled, (val) => {
  karaokeWidget?.setActive(val);
});

watch(sliderValue, (val) => {
  if (karaokeWidget && Math.abs(karaokeWidget.getVocalLevel() - val) > 0.002) {
    karaokeWidget.setVocalLevel(val);
  }
});

watch(
  [hasSubLyric, () => switches.value.map((s) => s.key).join("|"), effectiveLayout],
  ([visible]) => {
    if (visible) {
      nextTick(() => mountTranslate());
    } else {
      teardownTranslate();
    }
  },
  { flush: "post" },
);

watch(
  [subLyricActive, () => switches.value.map((s) => `${s.key}:${s.label}:${s.checked}`).join("|")],
  () => {
    syncTranslateTriggerVisual();
    clearTimeout(menuLabelRefreshTimer);
    menuLabelRefreshTimer = setTimeout(refreshTranslateMenuItemsInPlace, 320);
  },
  { flush: "post" },
);

watch([glassOpacity, () => theme.isDark], () => {
  syncTranslateGlassMaterial();
});

watch(
  () => props.hidden,
  (hidden) => {
    if (hidden) mountedTranslateMenu?.view.setOpen(false);
  },
);

onBeforeUnmount(() => {
  teardownKaraoke();
  teardownTranslate();
});
</script>

<template>
  <div
    v-show="railVisible"
    class="app-no-drag"
    :class="
      effectiveLayout === 'split'
        ? 'pointer-events-none flex w-full items-end justify-between'
        : effectiveLayout === 'row'
          ? 'pointer-events-none flex w-full items-end justify-end gap-2.5'
          : 'flex flex-col items-center gap-4'
    "
    :style="{ '--am-tool-size': `${toolSizePx}px` }"
    @mouseenter="onBarEnter"
    @mouseleave="onBarLeave"
  >
    <!-- K歌按钮与垂直音量胶囊：row/split 模式位于右侧，rail 模式位于上方 -->
    <div
      ref="karaokeMountRef"
      class="am-tool-mount inline-flex items-end justify-center"
      :class="
        isHorizontalLayout
          ? [
              'order-2',
              effectiveLayout === 'split' ? 'ml-auto' : '',
              props.hidden ? 'pointer-events-none' : 'pointer-events-auto',
            ]
          : ''
      "
    />

    <!-- 翻译 / 音译 / 拼音 / Ruby：使用原版 Liquid Glass Portal 液滴弹出菜单 -->
    <div
      v-if="hasSubLyric"
      ref="translateMountRef"
      class="am-tool-mount am-translate-menu-host inline-flex items-center justify-center"
      :class="[
        isHorizontalLayout
          ? ['order-1', props.hidden ? 'pointer-events-none' : 'pointer-events-auto']
          : '',
        subLyricActive ? 'is-active' : '',
      ]"
    />
  </div>
</template>

<style scoped>
.am-translate-menu-host :deep(.lg-yzrt-mini.lg-translate-btn) {
  padding: 0;
  border: none;
  outline: none;
  border-radius: 999px;
}

.am-translate-menu-host.is-active :deep(.lg-yzrt-mini.lg-translate-btn) {
  background-color: transparent !important;
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
}
</style>

<style>
/* 对标正版 Apple Music 翻译液态玻璃弹出菜单（原生 Glasmio tier=regular 折射与动态模糊，不覆盖变形期 border-radius，随透明度设置与深浅色自适应） */
.lg-menu-portal.am-translate-portal .lg-menu-main {
  background: var(--am-glass-bg, rgba(38, 34, 32, 0.3)) !important;
  border: none !important;
  box-shadow: var(
    --am-glass-shadow,
    0 18px 42px rgba(0, 0, 0, 0.34),
    inset 0 1px 2px rgba(255, 255, 255, 0.24)
  ) !important;
}

/* 锐利 1px 上下极性包角高光细边（仅在非 clip-path 轮廓态显露，变形轮廓期由 SVG rimSpec 同款极性渐变无缝接管，绝不出现切角断线） */
.lg-menu-portal.am-translate-portal .lg-menu-main::after {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  padding: 1px;
  background: linear-gradient(
    180deg,
    var(--am-glass-rim-top, rgba(255, 255, 255, 0.46)) 0%,
    var(--am-glass-rim-corner-top, rgba(255, 255, 255, 0.235)) 10%,
    var(--am-glass-rim-shoulder-top, rgba(255, 255, 255, 0.076)) 23%,
    rgba(255, 255, 255, 0) 37%,
    rgba(255, 255, 255, 0) 63%,
    var(--am-glass-rim-shoulder-bot, rgba(255, 255, 255, 0.058)) 77%,
    var(--am-glass-rim-corner-bot, rgba(255, 255, 255, 0.18)) 90%,
    var(--am-glass-rim-bot, rgba(255, 255, 255, 0.345)) 100%
  );
  mix-blend-mode: var(--am-glass-rim-blend, plus-lighter);
  -webkit-mask:
    linear-gradient(#fff 0 0) content-box,
    linear-gradient(#fff 0 0);
  mask:
    linear-gradient(#fff 0 0) content-box,
    linear-gradient(#fff 0 0);
  -webkit-mask-composite: xor;
  mask-composite: exclude;
  pointer-events: none;
  z-index: 8;
  opacity: 0;
  transition: opacity 140ms ease;
}

.lg-menu-portal.am-translate-portal.ready:not(.lg-contour-clipped) .lg-menu-main::after {
  opacity: 1;
}

.lg-menu-portal.am-translate-portal .lg-menu-inner {
  padding: 14px 22px !important;
  gap: 6px !important;
}

.lg-menu-portal.am-translate-portal .lg-menu-item {
  padding: 10px 10px !important;
  gap: 18px !important;
  border-radius: 18px !important;
  font-size: 17px !important;
  line-height: 1.24 !important;
  color: var(--am-glass-text, rgba(255, 255, 255, 0.94)) !important;
  text-shadow: var(--am-glass-text-shadow, 0 1px 2px rgba(0, 0, 0, 0.22));
}

.lg-menu-portal.am-translate-portal .lg-menu-item.selected {
  color: var(--am-glass-text-selected, #ffffff) !important;
}

.lg-menu-portal.am-translate-portal .lg-menu-item:hover {
  background: var(--am-glass-hover, rgba(255, 255, 255, 0.14)) !important;
}

.lg-menu-portal .am-lyric-menu-text {
  color: inherit;
  font-weight: 500;
  letter-spacing: 0.015em;
}

.lg-menu-portal .am-translate-item-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  color: inherit;
  flex-shrink: 0;
}

.lg-menu-portal .am-translate-ghost-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  color: #ffffff;
}
</style>
