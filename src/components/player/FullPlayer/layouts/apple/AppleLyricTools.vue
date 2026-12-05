<script setup lang="ts">
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { useKaraokeVocal } from "@/composables/useKaraokeVocal";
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
 * 横屏（右上竖排）：上为 K歌音量胶囊（向下展开，翻译按钮自动下移），下为音译/翻译液滴菜单
 * 竖屏（歌词底部左右分散）：左为音译/翻译液滴菜单，右为 K歌音量胶囊（向上展开）
 */

const props = withDefaults(
  defineProps<{
    /** 横屏右上竖排，或竖屏歌词底部左右布局 */
    mode?: "landscape" | "portrait";
    /** 是否处于隐藏状态（隐藏时自动收起弹层并屏蔽触发） */
    hidden?: boolean;
  }>(),
  { mode: "landscape", hidden: false },
);

const isPortrait = computed(() => props.mode === "portrait");

const { t } = useI18n();
const media = useMediaStore();
const status = useStatusStore();
const settings = useSettingsStore();
const { onBarEnter, onBarLeave } = useFullPlayer();

const hasTrack = computed(() => Boolean(media.track ?? status.currentTrack));

/** 检测当前歌词实际具备哪些辅助显示内容（命中三项后立即停止扫描） */
const lyricCapabilities = computed(() => {
  let hasTranslation = false;
  let hasRomanization = false;
  let hasRuby = false;
  for (const line of media.parsedLyric) {
    if (!hasTranslation && line.translatedLyric?.trim()) {
      hasTranslation = true;
    }
    if (!hasRomanization && line.romanLyric?.trim()) {
      hasRomanization = true;
    }
    if (!hasRomanization || !hasRuby) {
      for (const word of line.words ?? []) {
        if (!hasRomanization && word.romanWord?.trim()) {
          hasRomanization = true;
        }
        if (!hasRuby && word.ruby?.some((span) => Boolean(span.word?.trim()))) {
          hasRuby = true;
        }
        if (hasRomanization && hasRuby) break;
      }
    }
    if (hasTranslation && hasRomanization && hasRuby) break;
  }
  return { hasTranslation, hasRomanization, hasRuby };
});

/** 当前歌词是否存在音译、翻译或 Ruby 之一 */
const hasSubLyric = computed(
  () =>
    lyricCapabilities.value.hasRomanization ||
    lyricCapabilities.value.hasTranslation ||
    lyricCapabilities.value.hasRuby,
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
  const { hasRomanization, hasTranslation, hasRuby } = lyricCapabilities.value;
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
  bezel: 22,
  thick: 150,
  ior: 1.62,
  blur: 6,
  tier: "fixed",
  sat: 5.2,
  specOp: 0.96,
  refr: 1.85,
  rimBoost: 1.8,
  rimMode: "fixed",
  rimAngle: 90,
  rimBrightness: 2.1,
  fixed: true,
} as const;

let translateMaskSeq = 0;

/**
 * 构造激活态纯白圆盘与内部透明镂空翻译图标
 * @param maskId - SVG 遮罩唯一标识
 * @returns 带遮罩镂空的 SVG 字符串
 */
const buildTranslateCutoutSvg = (maskId: string): string => {
  const inner = RAW_AM_ICONS.translate.replace(/^<svg[^>]*>|<\/svg>$/gi, "");
  return `<svg viewBox="0 0 40 40" class="size-full block" aria-hidden="true"><defs><mask id="${maskId}" maskUnits="userSpaceOnUse" x="0" y="0" width="40" height="40"><rect width="40" height="40" fill="#ffffff"/><g transform="translate(5.5 5.5) scale(1.208333)" fill="#000000" color="#000000">${inner}</g></mask></defs><circle cx="20" cy="20" r="20" fill="rgba(255,255,255,0.96)" mask="url(#${maskId})"/></svg>`;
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
  [karaokeEnabled, isPortrait],
  () => {
    schedulePillGlassSync(270);
  },
  { flush: "post" },
);

/** 包装内联 SVG 尺寸以在 GlassMenu 圆形按钮与下拉条目中统一视觉比例（缩至约 90%） */
const wrapSvgIcon = (rawSvg: string, sizeClass: string): string =>
  `<span class="inline-flex items-center justify-center ${sizeClass} [&>svg]:size-full">${rawSvg}</span>`;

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
  const triggerIconSize = isPortrait.value ? "size-[clamp(27px,7vw,31px)]" : "size-[28px]";
  const triggerLabel = subLyricActive.value
    ? buildTranslateCutoutSvg(`am-translate-cutout-${++translateMaskSeq}`)
    : wrapSvgIcon(RAW_AM_ICONS.translate, triggerIconSize);

  mountedTranslateMenu = mountGlassPortalWidget(host, () =>
    LiquidGlassUI.GlassMenu({
      label: triggerLabel,
      align: isPortrait.value ? "left" : "right",
      preferUp: isPortrait.value,
      width: 172,
      items: list.map((sw) => ({
        value: sw.key,
        label: `<span class="am-lyric-menu-text">${sw.label}</span>`,
        icon: wrapSvgIcon(sw.iconSvg, "size-[20px] text-white"),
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

/** K歌内图标尺寸：缩至原版约 90%，保留清爽留白 */
const KARAOKE_ICON_SIZE_CLASS = computed(() =>
  isPortrait.value ? "size-[clamp(25px,6.4vw,29px)]" : "size-[26px]",
);

/** K歌音量胶囊白色填充高度 */
const pillFillHeight = computed(() => `calc(10px + (100% - 10px) * ${sliderValue.value})`);
</script>

<template>
  <div
    v-show="railVisible"
    class="app-no-drag"
    :class="
      isPortrait
        ? 'pointer-events-none flex w-full items-end justify-between'
        : 'flex flex-col items-center gap-2.5'
    "
    @mouseenter="onBarEnter"
    @mouseleave="onBarLeave"
  >
    <!-- K歌：横屏右上固定向下展开更紧致的音量胶囊；竖屏右下角向上展开 -->
    <div
      ref="pillRef"
      tabindex="0"
      class="relative overflow-hidden rounded-full touch-none select-none cursor-pointer outline-none transition-[width,height,background-color,border-color,box-shadow] duration-250 ease-out"
      :class="[
        isPortrait
          ? props.hidden
            ? 'order-2 pointer-events-none ml-auto'
            : 'order-2 pointer-events-auto ml-auto'
          : '',
        karaokeEnabled
          ? isPortrait
            ? 'h-[clamp(96px,13vh,112px)] w-[clamp(42px,11vw,46px)] border border-solid border-white/38 bg-white/10 shadow-[inset_0_1.2px_1.4px_rgba(255,255,255,0.52),0_8px_22px_rgba(0,0,0,0.28)]'
            : 'h-[92px] w-10 border border-solid border-white/38 bg-white/10 shadow-[inset_0_1.2px_1.4px_rgba(255,255,255,0.52),0_8px_22px_rgba(0,0,0,0.28)]'
          : isPortrait
            ? 'h-[clamp(42px,11vw,46px)] w-[clamp(42px,11vw,46px)] bg-[radial-gradient(circle_at_30%_25%,rgba(255,255,255,0.28),rgba(255,255,255,0.08)_68%)] border border-solid border-white/58 shadow-[inset_0_1.8px_0.8px_rgba(255,255,255,0.92),inset_0_-1.8px_0.8px_rgba(255,255,255,0.82),0_8px_24px_rgba(0,0,0,0.3)]'
            : 'h-10 w-10 bg-[radial-gradient(circle_at_30%_25%,rgba(255,255,255,0.28),rgba(255,255,255,0.08)_68%)] border border-solid border-white/58 shadow-[inset_0_1.8px_0.8px_rgba(255,255,255,0.92),inset_0_-1.8px_0.8px_rgba(255,255,255,0.82),0_8px_24px_rgba(0,0,0,0.3)]',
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
        isPortrait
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
  background: radial-gradient(
    circle at 30% 25%,
    rgba(255, 255, 255, 0.28),
    rgba(255, 255, 255, 0.08) 68%
  );
  border: 1px solid rgba(255, 255, 255, 0.58);
  color: #ffffff;
  box-shadow:
    inset 0 1.8px 0.8px rgba(255, 255, 255, 0.92),
    inset 0 -1.8px 0.8px rgba(255, 255, 255, 0.82),
    0 8px 24px rgba(0, 0, 0, 0.3);
}

.am-translate-menu-host.is-portrait :deep(.lg-yzrt-mini-circle) {
  width: clamp(42px, 11vw, 46px);
  height: clamp(42px, 11vw, 46px);
}

.am-translate-menu-host.is-active :deep(.lg-yzrt-mini-circle) {
  background: transparent;
  border-color: transparent;
  padding: 0;
  overflow: hidden;
  color: transparent;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.22);
}
</style>

<style>
.lg-menu-portal .am-lyric-menu-text {
  color: #ffffff;
  font-weight: 500;
}
</style>
