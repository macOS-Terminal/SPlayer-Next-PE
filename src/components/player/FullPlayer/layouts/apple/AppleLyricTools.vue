<script setup lang="ts">
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { useKaraokeVocal } from "@/composables/useKaraokeVocal";
import { isWordPinyinRuby } from "@/utils/lyric/chineseRuby";
import { LiquidGlassUI } from "@/vendor/liquid-glass-ui";
import {
  applyExactGlass,
  clearExactGlass,
  mountGlassPortalWidget,
  RAW_AM_ICONS,
  type MountedGlassMenu,
} from "@/composables/useLiquidGlassWidget";
import { useFullPlayer } from "../../context";

/**
 * 歌词工具栏（参照 Apple Music iOS/iPadOS 26/27）
 * split 布局：左下为音译/翻译液滴菜单（向上展开），右下为 K歌音量胶囊（向上展开）
 * rail 布局：右上竖排（上为 K歌，下为音译/翻译液滴菜单）
 */

const props = withDefaults(
  defineProps<{
    /** 按钮尺寸模式：横屏或竖屏 */
    mode?: "landscape" | "portrait";
    /** 排列方式：rail 为右上竖排，split 为底部左右分散（默认竖屏 split、横屏 rail） */
    layout?: "rail" | "split";
    /** 是否处于隐藏状态（隐藏时自动收起弹层并屏蔽触发） */
    hidden?: boolean;
  }>(),
  { mode: "landscape", layout: undefined, hidden: false },
);

const isPortrait = computed(() => props.mode === "portrait");
const isSplitLayout = computed(
  () => (props.layout ?? (isPortrait.value ? "split" : "rail")) === "split",
);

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

const pillRef = ref<HTMLElement | null>(null);
const translateHostRef = ref<HTMLElement | null>(null);
let mountedTranslateMenu: MountedGlassMenu | null = null;
let platterHoverCleanup: (() => void) | null = null;
let pillGlassTimer: ReturnType<typeof setTimeout> | undefined;
let isPressing = false;
let wasEnabledOnDown = false;
let pointerStartY = 0;
let pointerDragged = false;

/**
 * 按指针垂直位置更新当前人声分离音量
 * @param e - 指针事件
 */
const updateFromPointer = (e: PointerEvent): void => {
  const rect = pillRef.value?.getBoundingClientRect();
  if (!rect || rect.height <= 0) return;
  const ratio = 1 - (e.clientY - rect.top) / rect.height;
  setSliderValue(ratio);
};

/**
 * 释放音量胶囊指针捕获
 * @param e - 指针事件
 */
const releasePillCapture = (e: PointerEvent): void => {
  const target = e.currentTarget as HTMLElement | null;
  if (target?.hasPointerCapture?.(e.pointerId)) {
    target.releasePointerCapture(e.pointerId);
  }
};

/**
 * 开始按压 K歌按钮或音量胶囊
 * @param e - 指针按下事件
 */
const onPillDown = (e: PointerEvent): void => {
  if (e.button !== 0) return;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  isPressing = true;
  wasEnabledOnDown = karaokeEnabled.value;
  pointerStartY = e.clientY;
  pointerDragged = false;
};

/**
 * 拖动过程中实时调节音量（仅开启态响应拖动）
 * @param e - 指针移动事件
 */
const onPillMove = (e: PointerEvent): void => {
  if (!isPressing || !wasEnabledOnDown) return;
  if (!pointerDragged && Math.abs(e.clientY - pointerStartY) > 5) {
    pointerDragged = true;
  }
  if (pointerDragged) updateFromPointer(e);
};

/**
 * 结束按压：关闭态点击则开启并展开常驻音量条；开启态拖动则保留现状，轻点则关闭并恢复原音量
 * @param e - 指针抬起事件
 */
const onPillUp = (e: PointerEvent): void => {
  if (!isPressing) return;
  isPressing = false;
  releasePillCapture(e);
  if (!wasEnabledOnDown) {
    toggle();
    return;
  }
  if (pointerDragged) {
    pointerDragged = false;
    return;
  }
  disable();
};

/**
 * 指针被系统取消时清理按压与捕获状态
 * @param e - 指针取消事件
 */
const onPillCancel = (e: PointerEvent): void => {
  isPressing = false;
  pointerDragged = false;
  releasePillCapture(e);
};

/** 键盘激活与无障碍点击切换 K歌模式 */
const onKeyboardToggle = (): void => {
  if (karaokeEnabled.value) disable();
  else toggle();
};

/**
 * 滚轮微调 K歌音量并保持胶囊常驻
 * @param e - 滚轮事件
 */
const onPillWheel = (e: WheelEvent): void => {
  if (!karaokeEnabled.value || e.deltaY === 0) return;
  const delta = e.deltaY < 0 ? 0.05 : -0.05;
  setSliderValue(sliderValue.value + delta);
};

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

const LYRIC_TOOL_GLASS_OPTS = {
  bezel: 8,
  thick: 160,
  ior: 1.62,
  blur: 16,
  sat: 4.8,
  specOp: 1.22,
  refr: 2.3,
  rimBoost: 1.4,
  rimStyle: "vertical",
  fixed: true,
} as const;

let translateMaskSeq = 0;

/** 提取内置 SVG 的内部绘图元素（去除外层 svg 标签） */
const extractInnerSvg = (rawSvg: string): string =>
  rawSvg
    .trim()
    .replace(/^<svg[^>]*>/i, "")
    .replace(/<\/svg>\s*$/i, "");

/** 为内联 SVG 注入满容器尺寸属性，避免无固定宽高的 SVG 在 flex 容器内坍缩为 0（保留描边图标原始笔画） */
const normalizeInlineSvg = (rawSvg: string): string =>
  rawSvg
    .trim()
    .replace(
      /<svg\b([^>]*)>/i,
      '<svg$1 width="100%" height="100%" style="width:100%;height:100%;display:block">',
    );

/**
 * 构造裁剪居中的未激活态翻译按钮 SVG（去除杂点与留白后按真实中心点缩放居中，与 K 歌图标视觉等大）
 * @returns 居中裁剪后的纯白翻译图标 HTML
 */
const buildTranslateTriggerSvg = (): string => {
  const inner = extractInnerSvg(RAW_AM_ICONS.translate);
  return `<span class="am-translate-trigger-icon"><svg viewBox="4.8 6.4 14.4 11.2" fill="currentColor" width="100%" height="100%" style="width:100%;height:100%;display:block" aria-hidden="true">${inner}</svg></span>`;
};

/**
 * 构造激活态纯白圆盘与内部透明镂空翻译图标（整圆填充配合父级 rounded-full，杜绝圆边重影发虚）
 * @param maskId - SVG 遮罩唯一标识
 * @returns 带遮罩镂空的纯白 SVG 字符串
 */
const buildTranslateCutoutSvg = (maskId: string): string => {
  const inner = extractInnerSvg(RAW_AM_ICONS.translate);
  return `<svg viewBox="0 0 40 40" width="100%" height="100%" style="width:100%;height:100%;display:block" aria-hidden="true"><defs><mask id="${maskId}" maskUnits="userSpaceOnUse" x="0" y="0" width="40" height="40"><rect width="40" height="40" fill="#ffffff"/><g transform="translate(-3.5 -3.52) scale(1.96)" fill="#000000" color="#000000">${inner}</g></mask></defs><rect width="40" height="40" fill="#ffffff" mask="url(#${maskId})"/></svg>`;
};

/** 同步 K歌按钮/胶囊精确像素尺寸的零模糊 Liquid Glass 光学折射 */
const syncPillGlass = (): void => {
  if (!pillRef.value) return;
  applyExactGlass(
    pillRef.value,
    karaokeEnabled.value ? "amKaraokePill" : "amKaraokeBtn",
    LYRIC_TOOL_GLASS_OPTS,
  );
};

/** 仅在尺寸稳定或视口变化后同步滤镜，避免 K歌胶囊展开过渡期间逐帧重建 SVG */
const schedulePillGlassSync = (delayMs = 0): void => {
  clearTimeout(pillGlassTimer);
  if (delayMs <= 0) {
    nextTick(() => requestAnimationFrame(syncPillGlass));
    return;
  }
  pillGlassTimer = setTimeout(() => {
    syncPillGlass();
  }, delayMs);
};

watch(
  pillRef,
  (el) => {
    if (el) schedulePillGlassSync(0);
  },
  { immediate: true, flush: "post" },
);

watch(
  [karaokeEnabled, isPortrait, isSplitLayout],
  () => {
    schedulePillGlassSync(270);
  },
  { flush: "post" },
);

/** 包装内联 SVG 以显式尺寸渲染在 GlassMenu 圆形按钮与下拉条目中 */
const wrapSvgIcon = (rawSvg: string, wrapperClass: string): string =>
  `<span class="${wrapperClass}">${normalizeInlineSvg(rawSvg)}</span>`;

/** 销毁当前音译/翻译液滴菜单实例及其中央 Portal */
const teardownTranslateMenu = (): void => {
  platterHoverCleanup?.();
  platterHoverCleanup = null;
  if (mountedTranslateMenu) {
    mountedTranslateMenu.destroy();
    mountedTranslateMenu = null;
  }
  if (translateHostRef.value) translateHostRef.value.innerHTML = "";
};

/** 挂载或重建音译/翻译 Portal 液滴菜单：打开时自动隐藏触发按钮并展开形态变形，关闭后弹性归位 */
const syncTranslateMenu = (): void => {
  teardownTranslateMenu();
  const host = translateHostRef.value;
  if (!host || !hasSubLyric.value) return;

  const list = switches.value;
  const active = subLyricActive.value;
  const triggerLabel = active
    ? buildTranslateCutoutSvg(`am-translate-cutout-${++translateMaskSeq}`)
    : buildTranslateTriggerSvg();

  mountedTranslateMenu = mountGlassPortalWidget(host, () =>
    LiquidGlassUI.GlassMenu({
      label: triggerLabel,
      preferUp: isSplitLayout.value,
      width: 172,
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
    triggerEl.setAttribute("aria-label", t("player.lyricTranslationToggle"));
    triggerEl.setAttribute("title", t("player.lyricTranslationToggle"));
    triggerEl.setAttribute("aria-pressed", String(active));
    // 根据点亮态决定采用零模糊高对比光学折射或柔白实体按钮
    if (active) {
      clearExactGlass(triggerEl);
      triggerEl.style.backdropFilter = "none";
      triggerEl.style.setProperty("-webkit-backdrop-filter", "none");
    } else {
      requestAnimationFrame(() =>
        applyExactGlass(triggerEl, "amTranslateBtn", LYRIC_TOOL_GLASS_OPTS),
      );
    }
  }
};

onMounted(() => {
  syncTranslateMenu();
});

watch(
  [
    hasSubLyric,
    () => switches.value.map((s) => `${s.key}:${s.label}:${s.checked}`).join("|"),
    isPortrait,
    isSplitLayout,
  ],
  () => {
    syncTranslateMenu();
  },
  { flush: "post" },
);

watch(
  () => props.hidden,
  (hidden) => {
    if (hidden && !mountedTranslateMenu?.view.isOpen()) {
      mountedTranslateMenu?.view.setOpen(false);
    }
  },
);

onBeforeUnmount(() => {
  clearTimeout(pillGlassTimer);
  clearExactGlass(pillRef.value);
  teardownTranslateMenu();
});

/** K歌内图标尺寸：与翻译图标视觉大小严格一致 */
const KARAOKE_ICON_SIZE_CLASS = computed(() =>
  isPortrait.value ? "size-[clamp(27px,7vw,31px)]" : "size-[28px]",
);

/** K歌音量胶囊白色填充高度 */
const pillFillHeight = computed(() => `calc(10px + (100% - 10px) * ${sliderValue.value})`);
</script>

<template>
  <div
    v-show="railVisible"
    class="app-no-drag"
    :class="
      isSplitLayout
        ? 'pointer-events-none flex w-full items-end justify-between'
        : 'flex flex-col items-center gap-4'
    "
    @mouseenter="onBarEnter"
    @mouseleave="onBarLeave"
  >
    <!-- K歌：split 模式位于右侧向上展开；rail 模式位于右上向下展开 -->
    <div
      ref="pillRef"
      tabindex="0"
      class="relative overflow-hidden rounded-full touch-none select-none cursor-pointer outline-none transition-[width,height,background-color,border-color,box-shadow] duration-250 ease-out"
      :class="[
        isSplitLayout
          ? props.hidden
            ? 'order-2 pointer-events-none ml-auto'
            : 'order-2 pointer-events-auto ml-auto'
          : '',
        karaokeEnabled
          ? isPortrait
            ? 'h-[clamp(96px,13vh,112px)] w-[clamp(42px,11vw,46px)] border-0 bg-white/10 shadow-[inset_0_1px_0.5px_rgba(255,255,255,0.96),inset_0_1.5px_1.2px_rgba(255,255,255,0.36),inset_0_-1px_0.5px_rgba(255,255,255,0.86),inset_0_-1.5px_1.2px_rgba(255,255,255,0.26),inset_0_6px_10px_-6px_rgba(255,255,255,0.3),inset_0_-6px_10px_-6px_rgba(255,255,255,0.24),0_6px_18px_rgba(0,0,0,0.24)]'
            : 'h-[92px] w-10 border-0 bg-white/10 shadow-[inset_0_1px_0.5px_rgba(255,255,255,0.96),inset_0_1.5px_1.2px_rgba(255,255,255,0.36),inset_0_-1px_0.5px_rgba(255,255,255,0.86),inset_0_-1.5px_1.2px_rgba(255,255,255,0.26),inset_0_6px_10px_-6px_rgba(255,255,255,0.3),inset_0_-6px_10px_-6px_rgba(255,255,255,0.24),0_6px_18px_rgba(0,0,0,0.24)]'
          : isPortrait
            ? 'h-[clamp(42px,11vw,46px)] w-[clamp(42px,11vw,46px)] bg-white/10 border-0 shadow-[inset_0_1px_0.5px_rgba(255,255,255,0.96),inset_0_1.5px_1.2px_rgba(255,255,255,0.36),inset_0_-1px_0.5px_rgba(255,255,255,0.86),inset_0_-1.5px_1.2px_rgba(255,255,255,0.26),inset_0_6px_10px_-6px_rgba(255,255,255,0.3),inset_0_-6px_10px_-6px_rgba(255,255,255,0.24),0_6px_18px_rgba(0,0,0,0.24)]'
            : 'h-10 w-10 bg-white/10 border-0 shadow-[inset_0_1px_0.5px_rgba(255,255,255,0.96),inset_0_1.5px_1.2px_rgba(255,255,255,0.36),inset_0_-1px_0.5px_rgba(255,255,255,0.86),inset_0_-1.5px_1.2px_rgba(255,255,255,0.26),inset_0_6px_10px_-6px_rgba(255,255,255,0.3),inset_0_-6px_10px_-6px_rgba(255,255,255,0.24),0_6px_18px_rgba(0,0,0,0.24)]',
      ]"
      :role="karaokeEnabled ? 'slider' : 'button'"
      :aria-orientation="karaokeEnabled ? 'vertical' : undefined"
      :aria-label="t('player.karaoke')"
      :title="t('player.karaoke')"
      :aria-pressed="karaokeEnabled"
      :aria-valuenow="karaokeEnabled ? Math.round(sliderValue * 100) : undefined"
      :aria-valuemin="karaokeEnabled ? 0 : undefined"
      :aria-valuemax="karaokeEnabled ? 100 : undefined"
      @pointerdown="onPillDown"
      @pointermove="onPillMove"
      @pointerup="onPillUp"
      @pointercancel="onPillCancel"
      @wheel.prevent="onPillWheel"
      @contextmenu.prevent="disable"
      @keydown.enter.prevent="onKeyboardToggle"
      @keydown.space.prevent="onKeyboardToggle"
    >
      <div
        class="pointer-events-none absolute inset-x-0 bottom-0 bg-white/95 transition-[height,opacity] duration-150"
        :class="karaokeEnabled ? 'opacity-100' : 'opacity-0'"
        :style="{ height: pillFillHeight }"
      />
      <IconSpAmKaraoke
        class="pointer-events-none absolute left-1/2 -translate-x-1/2 transition-colors duration-200"
        :class="[
          KARAOKE_ICON_SIZE_CLASS,
          isPortrait ? 'bottom-[clamp(7px,1.8vw,8px)]' : 'bottom-[6px]',
          karaokeEnabled && sliderValue >= 0.22 ? 'text-[#3f3b38]' : 'text-white',
        ]"
      />
    </div>

    <!-- 音译 / 翻译 / Ruby：使用 Portal FlClash 液滴弹出菜单（展开隐藏按钮，收起弹性回弹） -->
    <div
      v-if="hasSubLyric"
      ref="translateHostRef"
      class="am-translate-menu-host inline-flex items-center justify-center"
      :class="[
        isSplitLayout
          ? props.hidden
            ? 'order-1 pointer-events-none'
            : 'order-1 pointer-events-auto'
          : '',
        subLyricActive ? 'is-active' : '',
        isPortrait ? 'is-portrait' : 'is-landscape',
      ]"
    />
  </div>
</template>

<style scoped>
.am-translate-menu-host :deep(.lg-yzrt-mini-circle) {
  width: 40px;
  height: 40px;
  border-radius: 9999px;
  background: rgba(255, 255, 255, 0.1);
  border: 0;
  color: #ffffff;
  box-shadow:
    inset 0 1px 0.5px rgba(255, 255, 255, 0.96),
    inset 0 1.5px 1.2px rgba(255, 255, 255, 0.36),
    inset 0 -1px 0.5px rgba(255, 255, 255, 0.86),
    inset 0 -1.5px 1.2px rgba(255, 255, 255, 0.26),
    inset 0 6px 10px -6px rgba(255, 255, 255, 0.3),
    inset 0 -6px 10px -6px rgba(255, 255, 255, 0.24),
    0 6px 18px rgba(0, 0, 0, 0.24);
}

.am-translate-menu-host.is-portrait :deep(.lg-yzrt-mini-circle) {
  width: clamp(42px, 11vw, 46px);
  height: clamp(42px, 11vw, 46px);
}

.am-translate-menu-host :deep(.am-translate-trigger-icon) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 22px;
  color: #ffffff;
}

.am-translate-menu-host.is-portrait :deep(.am-translate-trigger-icon) {
  width: clamp(30px, 7.8vw, 33px);
  height: clamp(23px, 6vw, 26px);
}

.am-translate-menu-host.is-active :deep(.lg-yzrt-mini-circle) {
  background: transparent !important;
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
  border: 0 !important;
  padding: 0 !important;
  overflow: hidden;
  color: transparent;
  opacity: 1;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22) !important;
}
</style>

<style>
.lg-menu-portal .am-lyric-menu-text {
  color: #ffffff;
  font-weight: 500;
}

.lg-menu-portal .am-translate-item-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  color: #ffffff;
  flex-shrink: 0;
}
</style>
