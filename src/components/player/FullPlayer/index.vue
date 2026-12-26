<script setup lang="ts">
import type { Component } from "vue";
import type { PlayerLayout } from "@/types/settings";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { useImmersiveMode } from "@/composables/useImmersiveMode";
import { usePortraitMode } from "@/composables/usePortraitMode";
import {
  fullPlayerTransitioning,
  playerTransitionActive,
  setPlayerExpanded,
  switchPlayerLayout,
} from "@/services/playerTransition";
import { LiquidGlassUI } from "@/vendor/liquid-glass-ui";
import { fullPlayerContextKey } from "./context";
import ClassicLayout from "./layouts/standard/ClassicLayout.vue";
import FullCoverLayout from "./layouts/standard/FullCoverLayout.vue";
import FullLyricLayout from "./layouts/standard/FullLyricLayout.vue";
import AppleLayout from "./layouts/apple/AppleLayout.vue";

/** 布局设置与布局组件的对应关系 */
const LAYOUTS: Record<PlayerLayout, Component> = {
  classic: ClassicLayout,
  fullCover: FullCoverLayout,
  fullLyric: FullLyricLayout,
  apple: AppleLayout,
};

const status = useStatusStore();
const route = useRoute();
const settings = useSettingsStore();
const { isPlaying, isPlayerExpanded } = storeToRefs(status);

// 在歌词播放页内触发前往专辑/歌手/搜索/歌单等页面跳转时自动收起全屏播放器
watch(
  () => route.fullPath,
  () => {
    if (isPlayerExpanded.value) setPlayerExpanded(false);
  },
);

useEventListener(window, "splayer:android-back-request", (event) => {
  if (!isPlayerExpanded.value) return;
  event.preventDefault();
  setPlayerExpanded(false);
});

const lyricMounted = ref(false);
const lyricReady = ref(false);
const contentPrepared = ref(false);
const playerVisible = ref(false);
const visualizerMounted = ref(false);
let visualizerIdle = 0;
let visualizerFallbackTimer: ReturnType<typeof setTimeout> | null = null;
const visibility = useDocumentVisibility();

const contentActive = computed(
  () => isPlayerExpanded.value && contentPrepared.value && visibility.value === "visible",
);

/** 竖屏比例与 AppleLayout 共用同一判定 */
const { isPortrait } = usePortraitMode();

watch(
  [playerTransitionActive, fullPlayerTransitioning],
  ([vtActive, cssActive]) => {
    LiquidGlassUI.setAnimating(vtActive || cssActive);
  },
  { immediate: true },
);

/** 底部频谱是否显示：竖屏可按设置隐藏，避免压住竖屏底部的控制区 */
const spectrumVisible = computed(
  () =>
    settings.player.enableSpectrum && !(isPortrait.value && settings.player.portraitHideSpectrum),
);

/** 实际渲染的布局，与设置解耦以便在切换前截取旧快照 */
const layout = ref(settings.player.layout);
/** 竖屏全屏播放器强制锁定 Apple Music 布局 */
const activeLayout = computed<PlayerLayout>(() => (isPortrait.value ? "apple" : layout.value));
watch(
  () => settings.player.layout,
  (value) => switchPlayerLayout(() => (layout.value = value)),
  { flush: "sync" },
);

/** 歌词首帧就绪或进入全屏封面态后安排可视化初始化 */
const scheduleVisualizers = (): void => {
  if (
    visualizerIdle ||
    visualizerMounted.value ||
    playerTransitionActive.value ||
    !isPlayerExpanded.value ||
    visibility.value !== "visible"
  ) {
    return;
  }
  visualizerIdle = requestIdleCallback(
    () => {
      visualizerIdle = 0;
      if (
        isPlayerExpanded.value &&
        !playerTransitionActive.value &&
        visibility.value === "visible"
      ) {
        visualizerMounted.value = true;
      }
    },
    { timeout: 180 },
  );
};

/** 歌词完成首次布局后安排可视化初始化 */
const onLyricReady = (): void => {
  if (!isPlayerExpanded.value) return;
  lyricReady.value = true;
  if (visualizerFallbackTimer) {
    clearTimeout(visualizerFallbackTimer);
    visualizerFallbackTimer = null;
  }
  scheduleVisualizers();
};

watch(visibility, (value) => {
  if (value === "visible" && contentPrepared.value) scheduleVisualizers();
});

/** 每次展开初始化歌词与背景；即使当前隐藏歌词或处于纯封面视图也按时挂载动态背景 */
const preparePlayerContent = (): void => {
  if (contentPrepared.value) return;
  contentPrepared.value = true;
  lyricMounted.value = true;
  if (visualizerFallbackTimer) clearTimeout(visualizerFallbackTimer);
  visualizerFallbackTimer = setTimeout(() => {
    visualizerFallbackTimer = null;
    scheduleVisualizers();
  }, 120);
  nextTick(() => {
    if (isPlayerExpanded.value && lyricReady.value) scheduleVisualizers();
  });
};

/** 展开前仅显示静态背景与封面 */
const onBeforeEnter = (): void => {
  fullPlayerTransitioning.value = true;
  playerVisible.value = true;
  contentPrepared.value = false;
};

/** 普通过渡完成后准备内容，共享过渡由快照结束驱动 */
const onAfterEnter = (): void => {
  fullPlayerTransitioning.value = false;
  if (!isPlayerExpanded.value || playerTransitionActive.value) return;
  preparePlayerContent();
};

/** 展开过渡被中途打断时复位过渡标记 */
const onEnterCancelled = (): void => {
  fullPlayerTransitioning.value = false;
};

watch(
  playerTransitionActive,
  (active, previous, onCleanup) => {
    if (active || !previous || !isPlayerExpanded.value) return;
    // 动画结束后再加载歌词引擎，避免解析抢占动画帧
    const idle = requestIdleCallback(
      () => {
        if (!playerTransitionActive.value && isPlayerExpanded.value) preparePlayerContent();
      },
      { timeout: 300 },
    );
    onCleanup(() => cancelIdleCallback(idle));
  },
  { immediate: true },
);

/** 收起前取消可视化初始化，歌词随 contentActive 冻结 */
const onBeforeLeave = (): void => {
  fullPlayerTransitioning.value = true;
  if (visualizerFallbackTimer) {
    clearTimeout(visualizerFallbackTimer);
    visualizerFallbackTimer = null;
  }
  cancelIdleCallback(visualizerIdle);
  visualizerIdle = 0;
};

/** 收起结束后卸载歌词与可视化 */
const onAfterLeave = (): void => {
  fullPlayerTransitioning.value = false;
  playerVisible.value = false;
  lyricMounted.value = false;
  lyricReady.value = false;
  visualizerMounted.value = false;
};

/** 收起过渡被中途打断时复位过渡标记 */
const onLeaveCancelled = (): void => {
  fullPlayerTransitioning.value = false;
};

onBeforeUnmount(() => {
  fullPlayerTransitioning.value = false;
  LiquidGlassUI.setAnimating(false);
  if (visualizerFallbackTimer) clearTimeout(visualizerFallbackTimer);
  cancelIdleCallback(visualizerIdle);
});

const { immersive, onPlayerMouseEnter, onPlayerMouseLeave, onMainMove, onBarEnter, onBarLeave } =
  useImmersiveMode(isPlayerExpanded);

provide(fullPlayerContextKey, {
  immersive,
  playerVisible,
  lyricMounted,
  contentActive,
  onLyricReady,
  onBarEnter,
  onBarLeave,
});
</script>

<template>
  <Teleport to="body">
    <Transition
      appear
      :css="!playerTransitionActive"
      enter-active-class="transition-transform duration-500 ease-[cubic-bezier(0.7,0,0.3,1)]"
      leave-active-class="transition-transform duration-500 ease-[cubic-bezier(0.7,0,0.3,1)]"
      enter-from-class="translate-y-full"
      leave-to-class="translate-y-full"
      @after-enter="onAfterEnter"
      @before-enter="onBeforeEnter"
      @enter-cancelled="onEnterCancelled"
      @before-leave="onBeforeLeave"
      @after-leave="onAfterLeave"
      @leave-cancelled="onLeaveCancelled"
    >
      <div
        v-show="isPlayerExpanded"
        class="player-panel fixed inset-0 z-200 overflow-hidden text-cover [contain:layout_style_paint]"
        :class="[
          immersive ? 'cursor-none [&_*]:!cursor-none' : '',
          fullPlayerTransitioning ? 'will-change-transform [backface-visibility:hidden]' : '',
        ]"
        style="--lp-color: rgb(var(--s-cover))"
        @mouseenter="onPlayerMouseEnter"
        @mousemove="onMainMove"
        @mouseleave="onPlayerMouseLeave"
      >
        <PlayerBackground :visible="playerVisible" :active="visualizerMounted" />
        <BottomSpectrum
          v-if="isPlayerExpanded && visualizerMounted && spectrumVisible"
          :show="isPlaying && immersive"
        />
        <component :is="LAYOUTS[activeLayout]" />
      </div>
    </Transition>
  </Teleport>
</template>
