<script setup lang="ts">
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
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
const AM_TRANSLATE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100" fill="currentColor"><path fill-rule="evenodd" d="M8.20,23.60L7.30,25.84L6.85,28.54L6.85,47.30L7.42,50.56L8.99,53.60L9.89,54.61L11.46,55.84L13.03,56.63L14.83,57.19L19.33,57.53L19.33,64.94L19.78,66.18L20.79,67.19L21.69,67.53L22.81,67.53L24.04,67.08L35.51,57.42L43.60,57.42L43.82,57.75L43.82,62.25L44.49,65.06L45.84,67.42L47.98,69.44L49.89,70.45L52.58,71.12L64.49,71.24L75.17,80.34L76.74,81.24L77.87,81.35L79.33,80.79L80.00,80.11L80.45,79.21L80.56,71.35L84.16,71.12L85.51,70.90L87.42,70.22L89.66,68.76L91.57,66.52L92.58,64.16L93.03,61.46L93.03,42.02L92.58,39.33L91.57,36.97L90.56,35.62L88.43,33.82L86.18,32.81L82.25,32.25L56.29,32.25L55.84,26.52L55.17,24.38L54.04,22.47L52.81,21.12L51.46,20.11L49.55,19.21L47.08,18.65L15.84,18.65L14.16,18.99L11.91,19.89L10.45,20.90L9.10,22.25Z M57.53,44.94L58.31,44.49L66.74,44.49L65.51,41.91L65.51,41.24L65.96,40.67L67.75,40.00L68.20,40.00L68.88,40.56L70.45,44.49L78.88,44.61L79.44,45.28L79.33,47.42L78.88,47.87L75.51,47.98L75.06,49.55L74.04,51.80L72.36,54.49L70.90,56.18L73.93,58.20L76.52,59.44L79.10,60.34L79.55,60.90L79.55,61.35L78.65,62.92L77.98,63.48L75.96,62.92L71.80,60.90L68.43,58.54L65.39,60.79L62.81,62.13L59.33,63.48L58.54,63.37L57.30,61.57L57.30,60.79L57.75,60.34L61.24,59.10L64.04,57.64L65.96,56.29L64.72,54.94L63.03,52.47L61.80,50.00L61.12,47.98L58.31,47.98L57.53,47.53L57.30,46.97L57.30,45.39Z M64.61,47.98L66.07,51.12L68.31,54.04L68.88,53.60L70.56,51.24L71.91,47.98Z M12.25,24.72L13.15,23.82L14.27,23.15L17.19,22.47L45.84,22.47L47.42,22.70L49.66,23.71L51.01,25.06L51.91,27.08L52.13,28.31L52.13,32.36L51.91,32.58L49.66,33.15L47.42,34.49L45.96,35.96L44.61,38.20L43.82,41.35L43.82,53.37L34.04,53.60L23.37,62.47L23.26,54.94L23.03,54.38L22.47,53.82L21.57,53.48L16.63,53.48L14.72,53.03L13.26,52.25L12.02,51.01L11.12,49.10L10.79,47.08L10.79,28.99L11.24,26.52Z M30.11,28.31L29.21,28.99L28.54,30.34L23.03,45.73L23.03,46.74L23.26,47.19L24.16,47.87L24.83,47.98L26.07,47.53L26.74,46.52L27.75,43.26L28.20,42.81L34.83,42.81L36.63,47.30L37.42,47.87L38.76,47.87L39.89,46.85L39.89,45.51L33.93,29.21L32.58,28.20L30.90,28.09Z M31.46,31.91L34.04,39.89L28.88,40.00L29.21,38.43Z"/></svg>`;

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
/** 按视口高度自适应工具按钮尺寸（兼顾高 DPI 紧凑屏与 2K/4K 大屏等比缩放） */
const toolSizePx = computed(() =>
  Math.round(Math.min(60, Math.max(30, windowHeight.value * 0.0593))),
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
  const karaokeIconSize = Math.round((toolSizePx.value * 0.6) / 2) * 2;
  const karaokeSvg = widget.el.querySelector<SVGElement>(".lg-karaoke-icon svg");
  if (karaokeSvg) {
    karaokeSvg.style.width = `${karaokeIconSize}px`;
    karaokeSvg.style.height = `${karaokeIconSize}px`;
    karaokeSvg.style.transform = "translate(0.6px, 1.2px)";
  }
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

/**
 * 挂载新版 Liquid Glass Portal 液滴弹出菜单到翻译按钮（即使只有 1 个选项也会弹出）：
 * 直接复用新版 GlassMenu 光学玻璃材质，通过 fixedTheme/fixedTint 锁定恒定通透外观（不受深浅色与全局透明度参数影响），
 * 并固定一致圆角半径（1/2/3 项均保持统一 R 角不坍缩为胶囊）
 */
const mountTranslate = (): void => {
  teardownTranslate();
  const host = translateMountRef.value;
  if (!host || !hasSubLyric.value) return;

  const size = toolSizePx.value;
  const iconSize = Math.round((size * 0.86) / 2) * 2;
  const list = switches.value;

  mountedTranslateMenu = mountGlassPortalWidget(host, () =>
    LiquidGlassUI.GlassMenu({
      label: " ",
      preferUp: isHorizontalLayout.value,
      align: isSplitLayout.value ? "left" : "right",
      width: 244,
      cornerRadius: 26,
      anchorGap: 0,
      keepTriggerVisible: false,
      immediateSelect: true,
      menuFilter: {
        r: 26,
        bezel: 22,
        thick: 96,
        ior: 1.52,
        blur: 6.5,
        sat: 3.4,
        specOp: 0.88,
        refr: 0.94,
        rimBoost: 1.18,
        fixedTheme: "dark",
        fixedTint: 0.28,
      },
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
    triggerEl.classList.remove("lg-glasmio-btn", "is-regular", "is-icon");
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
/* 直接采用新版 Liquid Glass GlassMenu 原生材质，锁定恒定透明外观（无深浅色白底/黑底叠加，不受透明度参数影响） */
.lg-menu-portal.am-translate-portal .lg-menu-main {
  background: transparent !important;
}

.lg-menu-portal.am-translate-portal .lg-menu-inner {
  padding: 14px 16px !important;
  gap: 4px !important;
}

.lg-menu-portal.am-translate-portal .lg-menu-item {
  padding: 11px 10px !important;
  gap: 14px !important;
  border-radius: 14px !important;
  font-size: 16.5px !important;
  line-height: 1.24 !important;
  color: rgba(255, 255, 255, 0.92) !important;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.22);
}

.lg-menu-portal.am-translate-portal .lg-menu-item.selected {
  color: #ffffff !important;
}

.lg-menu-portal.am-translate-portal .lg-menu-item:hover,
.lg-menu-portal.am-translate-portal .lg-menu-item.hovered {
  background: rgba(255, 255, 255, 0.14) !important;
}

.lg-menu-portal .am-lyric-menu-text {
  color: inherit;
  font-weight: 500;
  letter-spacing: 0.01em;
}

.lg-menu-portal .am-translate-item-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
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
