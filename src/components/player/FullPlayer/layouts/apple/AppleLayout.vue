<script setup lang="ts">
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { usePortraitMode } from "@/composables/usePortraitMode";
import { useAppleImmersiveState } from "@/composables/useAppleImmersiveState";
import { useCoverBottomLuminance } from "@/composables/useCoverBottomLuminance";
import { useSwipeGesture } from "@/composables/useSwipeGesture";
import { setPlayerExpanded } from "@/services/playerTransition";
import * as player from "@/core/player";
import { useFullPlayer } from "../../context";
import AppleControls from "./AppleControls.vue";
import AppleLyricTools from "./AppleLyricTools.vue";
import AppleBarIcons from "./AppleBarIcons.vue";
import CoverEdgeBlurCanvas from "./CoverEdgeBlurCanvas.vue";

const { t } = useI18n();
const status = useStatusStore();
const media = useMediaStore();
const settings = useSettingsStore();
const { showLyric } = storeToRefs(status);
const { immersive, onBarEnter, onBarLeave } = useFullPlayer();
const { isPortrait } = usePortraitMode();
const { portraitMotionReady, landscapeMotionReady, portraitCover, landscapeImmersive } =
  useAppleImmersiveState();

/** 触控手势容器：封面舞台支持左右切歌与下拉收起 */
const portraitCoverGestureRef = ref<HTMLElement | null>(null);
const collapseHandleRef = ref<HTMLElement | null>(null);

useSwipeGesture(portraitCoverGestureRef, {
  threshold: 52,
  onSwipe: (dir) => {
    if (dir === "down") setPlayerExpanded(false);
    else if (dir === "left") void player.nextTrack();
    else if (dir === "right") void player.prevTrack();
  },
});

useSwipeGesture(collapseHandleRef, {
  threshold: 42,
  ignoreInteractiveTargets: false,
  onSwipe: (dir) => {
    if (dir === "down") setPlayerExpanded(false);
  },
});

const hasLyric = computed(() => media.parsedLyric.length > 0 || media.lyricLoading);

const lyricVisible = computed(() => showLyric.value && hasLyric.value && !status.fullQueueOpen);

/** 点击竖屏歌词/队列顶部缩略封面时退出浮层回到封面页 */
const exitPortraitOverlay = (): void => {
  status.fullQueueOpen = false;
  showLyric.value = false;
};

/** 横屏无歌词且不看队列时，封面与控制列居中 */
const soloInfo = computed(() => !status.fullQueueOpen && !lyricVisible.value);

const MASK_EXIT_MS = 660;
const landscapeMaskActive = ref(landscapeImmersive.value);
let landscapeMaskTimer: ReturnType<typeof setTimeout> | null = null;

/** 延迟移除横屏退出态渐进模糊层，确保收缩/归位动画全程平滑而不残留合成层开销 */
watch(landscapeImmersive, (active) => {
  if (landscapeMaskTimer) {
    clearTimeout(landscapeMaskTimer);
    landscapeMaskTimer = null;
  }
  if (active) {
    landscapeMaskActive.value = true;
    return;
  }
  const delay = settings.reducedMotion ? 0 : MASK_EXIT_MS;
  if (delay === 0) {
    landscapeMaskActive.value = false;
    return;
  }
  landscapeMaskTimer = setTimeout(() => {
    landscapeMaskActive.value = false;
    landscapeMaskTimer = null;
  }, delay);
});

/** 横屏左侧控制区引用，用于测量实时高度以平滑对齐普通/沉浸控制栏位置 */
const landscapeControlsRef = ref<HTMLElement | null>(null);
const { height: landscapeControlsHeight } = useElementSize(landscapeControlsRef);

/** 封面组件实例引用（仅暴露激活视频给低开销微画布边缘模糊层，零 backdrop-filter 开销） */
interface ExposedPlayerCover {
  getActiveVideo: () => HTMLVideoElement | undefined;
}
const landscapePlayerCoverRef = ref<ExposedPlayerCover | null>(null);
const landscapeCoverStageRef = ref<HTMLElement | null>(null);
const portraitPlayerCoverRef = ref<ExposedPlayerCover | null>(null);
/** 当前激活的横屏动态封面视频元素（由 PlayerCover 响应式回传，切歌与变体升级实时同步） */
const landscapeMotionVideo = shallowRef<HTMLVideoElement | undefined>(undefined);
/** 当前激活的竖屏动态封面视频元素（供竖屏渐进迷雾画布实时同步帧） */
const portraitMotionVideo = shallowRef<HTMLVideoElement | undefined>(undefined);
const getLandscapeVideo = (): HTMLVideoElement | undefined =>
  landscapeMotionVideo.value ?? landscapePlayerCoverRef.value?.getActiveVideo();
const getPortraitVideo = (): HTMLVideoElement | undefined =>
  portraitMotionVideo.value ?? portraitPlayerCoverRef.value?.getActiveVideo();
const getLandscapeCoverStage = (): HTMLElement | null => landscapeCoverStageRef.value;
const getLandscapeControls = (): HTMLElement | null => landscapeControlsRef.value;

/** 沉浸封面渐进模糊层所用的 300px 缩略图 */
const blurCoverSrc = computed(() => (media.track ?? status.currentTrack)?.cover ?? "");
const { brightCoverFactor, landscapeScrimFactor, darkTintRgb } =
  useCoverBottomLuminance(blurCoverSrc);

/** 歌名/进度条下半区克制可读性柔化（避免与 AppleMusicNextBackground v12 双层叠黑压脏红苹果/暖金走廊色泽，仅在浅亮封面轻度护字） */
const landscapeBottomToneScrimStyle = computed(() => {
  const rgb = darkTintRgb.value;
  const k = landscapeScrimFactor.value;
  const bright = brightCoverFactor.value;
  const a62 = (0.06 * k + 0.03 * bright).toFixed(4);
  const a68 = (0.14 * k + 0.05 * bright).toFixed(4);
  const a75 = (0.2 * k + 0.07 * bright).toFixed(4);
  const a100 = (0.16 * k + 0.06 * bright).toFixed(4);
  return {
    background: `linear-gradient(to bottom, rgba(${rgb}, 0) 0%, rgba(${rgb}, 0) 56%, rgba(${rgb}, ${a62}) 62%, rgba(${rgb}, ${a68}) 68%, rgba(${rgb}, ${a75}) 75%, rgba(${rgb}, ${a100}) 100%)`,
  };
});

/** 竖屏浅亮封面底区同源色调托底样式（全宽贯通无硬边，位于控件层下方不阻断 plus-lighter） */
const portraitBrightScrimStyle = computed(() => {
  const rgb = darkTintRgb.value;
  return {
    opacity: brightCoverFactor.value,
    background: `linear-gradient(to bottom, rgba(${rgb}, 0) 0%, rgba(${rgb}, 0) 48%, rgba(${rgb}, 0.14) 64%, rgba(${rgb}, 0.28) 82%, rgba(${rgb}, 0.38) 100%)`,
  };
});

const { width: viewportWidth, height: viewportHeight } = useWindowSize();
/** 横屏当前展示封面的真实宽高比（1:1 为 1，3:4 竖版为 0.75） */
const landscapeMediaAspect = ref(1);
/** 竖屏当前展示封面的真实宽高比 */
const portraitMediaAspect = ref(1);

/** 横屏是否为回退命中的竖版封面（3:4 / 9:16） */
const landscapeIsTallMedia = computed(
  () => landscapeMediaAspect.value > 0 && landscapeMediaAspect.value < 0.88,
);

/** 横屏沉浸封面垂直取景锚点：1:1 方幅舞台下方形封面居中零裁切零偏移，竖版封面顶对齐保住顶部构图与人物完整度 */
const landscapeObjectPosY = computed(() => (landscapeIsTallMedia.value ? 0 : 0.5));

/** 竖屏是否为竖版封面（3:4 / 9:16） */
const portraitIsTallMedia = computed(
  () => portraitMediaAspect.value > 0 && portraitMediaAspect.value < 0.88,
);

/** 竖屏沉浸封面最大不裁切宽比：手机细长屏保持 100% 满屏出血，桌面宽竖屏自动限宽柔和收边防竖版封面被裁半 */
const portraitSafeMaxWidthRatio = computed(() => {
  const aspect = Math.max(0.5, Math.min(1.2, portraitMediaAspect.value || 1));
  return portraitIsTallMedia.value ? 0.76 * aspect : 0.92 * aspect;
});

/** 当前竖屏窗口是否宽于封面安全展宽（需要居中收边以完整显示竖版封面主体） */
const portraitSideFit = computed(() => {
  if (!portraitCover.value || viewportHeight.value <= 0) return false;
  const vpAspect = viewportWidth.value / viewportHeight.value;
  return vpAspect > portraitSafeMaxWidthRatio.value + 0.02;
});

/** 竖屏渐进迷雾画布与清晰封面的水平比例（手机满宽为 1，桌面宽竖屏与居中限宽容器严格同步） */
const portraitMistWidthRatio = computed(() => {
  if (!portraitSideFit.value || viewportWidth.value <= 0 || viewportHeight.value <= 0) return 1;
  return Math.min(
    1,
    (portraitSafeMaxWidthRatio.value * viewportHeight.value) / viewportWidth.value,
  );
});

/** 竖屏沉浸封面舞台样式变量（同步实时媒体宽高比与取景锚点） */
const portraitCoverVars = computed(() => ({
  "--portrait-obj-pos-y": portraitIsTallMedia.value ? "0%" : "22%",
  "--portrait-fit-w": `${(portraitSafeMaxWidthRatio.value * 100).toFixed(2)}vh`,
}));

/**
 * 横屏响应式尺寸变量（横屏沉浸封面严格锁定为 1:1 等宽等高方幅舞台并居中对齐播控中轴，
 * 无论 Windows 100%/125%/150% 缩放、16:9 或 4:3 比例，所有 1:1 封面均 100% 无放大、无下移、无裁切且切歌零跳动）
 */
const landscapeVars = computed(() => {
  const baseImmSize = landscapeImmersive.value
    ? "min(50.9vw, 72.3vh)"
    : "min(calc(var(--apple-col-w) + 6.4vh), max(56vh, calc(var(--apple-controls-top) + 5.8vh)))";
  return {
    "--apple-left-inset": landscapeImmersive.value
      ? "clamp(20px, 5.45vw, 140px)"
      : "clamp(20px, 4.8vw, 128px)",
    "--apple-right-inset": "clamp(16px, 2.8vw, 72px)",
    "--apple-col-w": landscapeImmersive.value
      ? "min(44vw, 59.5vh)"
      : "min(46vh, 36vw, max(150px, calc(100vh - var(--apple-controls-h) - clamp(90px, 14vh, 180px))))",
    "--apple-imm-w": baseImmSize,
    "--apple-cover-w": baseImmSize,
    "--landscape-obj-pos-y": landscapeIsTallMedia.value ? "0%" : "50%",
    "--apple-controls-h": `${landscapeControlsHeight.value > 0 ? Math.round(landscapeControlsHeight.value) : Math.round(viewportHeight.value * 0.264)}px`,
  };
});

onBeforeUnmount(() => {
  if (landscapeMaskTimer) clearTimeout(landscapeMaskTimer);
});

/** 沉浸态安全取值（兼容测试上下文） */
const isImmersive = computed(() => Boolean(immersive?.value));

/** Apple Music 模式下按 Esc 收起全屏播放器（不抢占输入框或已打开的顶层弹层） */
const isInteractiveOverlayOpen = (): boolean => {
  const el = document.activeElement as HTMLElement | null;
  if (
    el &&
    (el.tagName === "INPUT" ||
      el.tagName === "TEXTAREA" ||
      el.tagName === "SELECT" ||
      el.isContentEditable)
  ) {
    return true;
  }
  return Boolean(
    document.querySelector(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [data-reka-popper-content-wrapper]',
    ),
  );
};

useEventListener(window, "keydown", (event: KeyboardEvent) => {
  if (!status.isPlayerExpanded || event.defaultPrevented) return;
  if (event.key !== "Escape" || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
    return;
  }
  if (isInteractiveOverlayOpen()) return;
  event.preventDefault();
  setPlayerExpanded(false);
});
</script>

<template>
  <PlayerTopBar :compact="isPortrait" />

  <!-- 收起把手（横屏对齐 iPadOS 顶部 ~2.6vh，Android 端自动避让前置摄像头挖孔，挖孔左右保留流体背景） -->
  <div
    ref="collapseHandleRef"
    class="app-no-drag absolute left-1/2 -translate-x-1/2 z-30"
    :class="
      isPortrait
        ? 'top-[calc(var(--app-cutout-bottom,0px)+clamp(8px,1.3vh,14px))]'
        : 'top-[calc(var(--app-cutout-bottom,0px)+clamp(10px,2.6vh,26px))]'
    "
    @mouseenter="onBarEnter"
    @mouseleave="onBarLeave"
  >
    <SButton
      type="cover"
      variant="ghost"
      size="auto"
      class="px-4 py-2 rounded-full"
      :aria-label="t('player.collapse')"
      @click="setPlayerExpanded(false)"
    >
      <span
        class="block rounded-full"
        :class="
          isPortrait
            ? 'w-[clamp(36px,9.6vw,50px)] h-[4.5px] bg-white/42'
            : 'w-[clamp(48px,5.0vw,74px)] h-[4px] bg-cover/40'
        "
      />
    </SButton>
  </div>

  <!-- ================= 竖屏（iPhone iOS 27 Apple Music） ================= -->
  <div v-if="isPortrait" class="portrait-root absolute inset-0">
    <!-- 竖屏浅亮封面自适应底区同源色调托底（全屏 inset: 0 位于控件下方，零硬边且不阻断 plus-lighter） -->
    <div
      class="pointer-events-none absolute inset-0 transition-opacity duration-500"
      :style="portraitBrightScrimStyle"
      aria-hidden="true"
    />

    <!-- 竖屏播放队列（不设非 auto z-index，保证内部 plus-lighter 控件直接与动态背景混合） -->
    <div
      v-if="status.fullQueueOpen"
      class="absolute inset-0 flex flex-col pb-[var(--portrait-footer-h)] bg-black/28 backdrop-blur-md"
    >
      <div
        class="shrink-0 px-[7.5vw] pt-[calc(var(--app-cutout-bottom,0px)+clamp(30px,4.2vh,46px))] pb-[clamp(4px,0.8vh,10px)]"
      >
        <AppleControls portrait header-only mini>
          <template #leading>
            <button
              type="button"
              class="appearance-none border-0 bg-transparent p-0 shrink-0 cursor-pointer transition-transform duration-150 active:scale-95"
              :aria-label="t('player.backToCover')"
              :title="t('player.backToCover')"
              @click="exitPortraitOverlay"
            >
              <SImg
                :src="media.track?.cover"
                :alt="media.track?.title ?? ''"
                class="size-[clamp(50px,min(13.6vw,6.0vh),62px)] shrink-0 rounded-[clamp(8px,2.2vw,11px)] object-cover shadow-[0_3px_10px_rgba(0,0,0,0.22)]"
              />
            </button>
          </template>
        </AppleControls>
      </div>
      <div class="flex-1 min-h-0 px-[7.5vw]">
        <QueuePanel compact @close="status.fullQueueOpen = false" />
      </div>
      <div class="shrink-0 h-[var(--portrait-controls-h)] px-[7.5vw] flex flex-col">
        <AppleControls portrait controls-only show-quality spread />
      </div>
    </div>

    <!-- 竖屏歌词界面 -->
    <div
      v-else-if="lyricVisible"
      class="absolute inset-0 flex flex-col pb-[var(--portrait-footer-h)]"
    >
      <div
        class="shrink-0 px-[7.5vw] pt-[calc(var(--app-cutout-bottom,0px)+clamp(30px,4.2vh,46px))] pb-[clamp(4px,0.7vh,8px)]"
      >
        <AppleControls portrait header-only mini>
          <template #leading>
            <button
              type="button"
              class="appearance-none border-0 bg-transparent p-0 shrink-0 cursor-pointer transition-transform duration-150 active:scale-95"
              :aria-label="t('player.backToCover')"
              :title="t('player.backToCover')"
              @click="exitPortraitOverlay"
            >
              <SImg
                :src="media.track?.cover"
                :alt="media.track?.title ?? ''"
                class="size-[clamp(50px,min(13.6vw,6.0vh),62px)] shrink-0 rounded-[clamp(8px,2.2vw,11px)] object-cover shadow-[0_3px_10px_rgba(0,0,0,0.22)]"
              />
            </button>
          </template>
        </AppleControls>
      </div>

      <!-- 歌词主体与底缘工具（扣除 16px 水平溢出缓冲以与 7.5vw 全局左右基准线严格齐平，防止间奏三点缩放与激活行字形在边界被裁切） -->
      <div
        class="group relative flex-1 min-h-0 flex flex-col px-[max(0px,calc(7.5vw-16px))] pt-0.5 pb-0"
      >
        <PlayerLyric
          :visible="lyricVisible"
          :enable-blur="true"
          :align-position-cap="0.18"
          portrait
        />
        <LyricActions placement="portrait" />
        <div
          class="pointer-events-none absolute inset-x-[7.5vw] bottom-[clamp(14px,2.5vh,28px)] z-20 transition-[opacity,transform] duration-300"
          :class="isImmersive ? 'opacity-0 translate-y-2 [&_*]:!pointer-events-none' : ''"
        >
          <AppleLyricTools mode="portrait" :hidden="isImmersive" />
        </div>
      </div>

      <!-- 底部播控与音量：与竖屏封面页共用 --portrait-controls-h 锁定同一组纵坐标，切页零跳动 -->
      <div
        class="shrink-0 px-[7.5vw] overflow-hidden flex flex-col transition-[height,opacity] duration-300"
        :class="
          isImmersive
            ? 'h-0 opacity-0 pointer-events-none'
            : 'h-[var(--portrait-controls-h)] opacity-100'
        "
      >
        <AppleControls portrait controls-only show-quality spread />
      </div>
    </div>

    <!-- 竖屏封面播放页：保持挂载，开关歌词或队列时动态封面视频不断流；底部由原画双段渐进高斯模糊无缝承接歌名/歌手/播控区再融回流体背景 -->
    <div v-show="!status.fullQueueOpen && !lyricVisible" class="absolute inset-0">
      <!-- 竖屏全高原画渐进模糊迷雾画布（对齐 iOS 26 AM：~48% 起渐进柔焦承接歌名与歌手，深雾色韵顺滑延展至播控区后方） -->
      <div
        v-if="portraitCover"
        class="pointer-events-none absolute inset-0 transition-opacity duration-500"
        aria-hidden="true"
      >
        <CoverEdgeBlurCanvas
          :cover-src="blurCoverSrc"
          :motion-ready="portraitMotionReady"
          :video="portraitMotionVideo"
          :get-video="getPortraitVideo"
          :active="
            portraitCover && !status.fullQueueOpen && !lyricVisible && status.isPlayerExpanded
          "
          :playing="status.isPlaying"
          :object-pos-x="0.5"
          :object-pos-y="portraitIsTallMedia ? 0 : 0.22"
          :blur-px="3.6"
          :cover-height-ratio="0.64"
          :cover-width-ratio="portraitMistWidthRatio"
          extend-mist
        />
      </div>

      <!-- 保持单一可变形阶段容器与 PlayerCover 实例，普通卡片与顶部铺满沉浸态同步变形+交叉淡入，并响应触控手势 -->
      <div
        ref="portraitCoverGestureRef"
        class="portrait-cover-stage pointer-events-auto touch-pan-y"
        :style="portraitCoverVars"
        :data-immersive="portraitCover ? 'true' : 'false'"
        :data-side-fit="portraitSideFit ? 'true' : 'false'"
        :data-paused="!portraitCover && !status.isPlaying ? 'true' : 'false'"
        :data-reduced-motion="settings.reducedMotion ? 'true' : 'false'"
      >
        <div
          class="portrait-cover-mask relative size-full overflow-hidden rounded-[inherit]"
          :class="{
            'portrait-cover-mask--active': portraitCover && !portraitSideFit,
            'portrait-cover-mask--side-fit': portraitCover && portraitSideFit,
          }"
          :data-immersive="portraitCover ? 'true' : 'false'"
          :data-reduced-motion="settings.reducedMotion ? 'true' : 'false'"
        >
          <PlayerCover
            ref="portraitPlayerCoverRef"
            :active="!status.fullQueueOpen && !lyricVisible"
            :motion-variant="settings.player.portraitImmersiveCover === 'off' ? 'square' : 'tall'"
            class="size-full [&_img]:!object-cover [&_video]:!object-cover"
            @motion-ready="portraitMotionReady = $event"
            @motion-video="portraitMotionVideo = $event"
            @media-aspect="portraitMediaAspect = $event"
          />
        </div>
      </div>

      <div
        class="pointer-events-none relative flex h-full flex-col px-[7.5vw] pb-[var(--portrait-footer-h)]"
      >
        <div
          class="pointer-events-none flex-1 min-h-0 flex flex-col justify-end mb-[clamp(14px,2.0vh,22px)]"
        >
          <div class="pointer-events-auto">
            <AppleControls portrait header-only />
          </div>
        </div>
        <div class="pointer-events-auto shrink-0 h-[var(--portrait-controls-h)] flex flex-col">
          <AppleControls portrait controls-only show-quality spread />
        </div>
      </div>
    </div>

    <!-- 竖屏共享固定底栏：对齐正版 iOS 27 iPhone 23% / 50% / 77% 与收紧的音量条-隔空投送间距 -->
    <div
      class="pointer-events-none absolute inset-x-0 bottom-0 flex h-[var(--portrait-footer-h)] items-center justify-center pt-0 pb-[calc(var(--app-safe-bottom,0px)+clamp(14px,2.7vh,26px))]"
    >
      <AppleBarIcons class="pointer-events-auto" mode="portrait" />
    </div>
  </div>

  <!-- ================= 横屏（控件布局对齐 iPadOS 26，居中沉浸封面 + 歌名重叠渐进模糊 + 透底动态流体反射） ================= -->
  <template v-else>
    <div class="landscape-root absolute inset-0" :style="landscapeVars">
      <!-- 横屏沉浸全屏可读性暗化已统一收敛至 AppleMusicNextBackground v12 唯一入口，避免双层叠暗压灰浅色封面 -->

      <!-- 全屏（inset: 0）双级渐进柔焦画布（位于清晰封面之下，所有渐隐在抵达屏幕边缘前提前 15%–35% 归零）：
           中度毛玻璃散景层聚焦歌名/歌手行柔化木椅与衣褶，重度溶底层跨过进度条丝滑融入全局流体背景 -->
      <div
        v-if="landscapeMaskActive"
        class="pointer-events-none absolute inset-0 transition-opacity duration-600"
        :class="landscapeImmersive ? 'opacity-100' : 'opacity-0'"
        aria-hidden="true"
      >
        <CoverEdgeBlurCanvas
          :cover-src="blurCoverSrc"
          :motion-ready="landscapeMotionReady"
          :video="landscapeMotionVideo"
          :get-video="getLandscapeVideo"
          :get-cover-element="getLandscapeCoverStage"
          :get-controls-element="getLandscapeControls"
          :active="landscapeImmersive && status.isPlayerExpanded"
          :playing="status.isPlaying"
          :object-pos-x="0.5"
          :object-pos-y="landscapeObjectPosY"
          :blur-px="2.4"
          :cover-width-ratio="0.46"
          :cover-height-ratio="0.65"
          landscape-extend
        />
      </div>

      <!-- 清晰封面主体层（横屏优先采用 1:1 方形动态封面与正版 iPadOS 对齐，无方形时自动回退竖版并按真实比例限宽防裁切） -->
      <div
        ref="landscapeCoverStageRef"
        class="landscape-cover-stage pointer-events-none"
        :data-immersive="landscapeImmersive ? 'true' : 'false'"
        :data-solo="!landscapeImmersive && soloInfo ? 'true' : 'false'"
        :data-paused="!landscapeImmersive && !status.isPlaying ? 'true' : 'false'"
        :data-reduced-motion="settings.reducedMotion ? 'true' : 'false'"
      >
        <div
          class="landscape-cover-mask relative size-full overflow-hidden rounded-[inherit]"
          :class="{ 'landscape-cover-mask--active': landscapeImmersive }"
          :data-immersive="landscapeImmersive ? 'true' : 'false'"
          :data-reduced-motion="settings.reducedMotion ? 'true' : 'false'"
        >
          <PlayerCover
            ref="landscapePlayerCoverRef"
            motion-variant="square"
            class="size-full [&_img]:!object-cover [&_video]:!object-cover"
            @motion-ready="landscapeMotionReady = $event"
            @motion-video="landscapeMotionVideo = $event"
            @media-aspect="landscapeMediaAspect = $event"
          />
        </div>
      </div>

      <!-- 固件逆向 MediaCoreUI DoubleOverlayEffect.firstBlurLayer (0x1cf1c57d4) + FullBleedArtworkEffect.BlurLayer (0x1cf49b718)：仅横屏沉浸模式挂载 -->
      <div
        v-if="landscapeImmersive"
        class="immersive-left-blur-landscape pointer-events-none"
        aria-hidden="true"
      />
      <div
        v-if="landscapeImmersive"
        class="immersive-title-blur-landscape pointer-events-none"
        aria-hidden="true"
      >
        <div class="itb-tier itb-t1" />
        <div class="itb-tier itb-t2" />
      </div>

      <!-- 全屏（inset: 0）下半区同源色柔化收敛层：仅在无歌词沉浸态启用；横屏歌词态统一由 AppleMusicNextBackground v14 唯一二维 scrim 承担，避免双层叠暗 -->
      <div
        v-if="landscapeImmersive && !lyricVisible"
        class="pointer-events-none absolute inset-0 transition-[background] duration-500"
        :style="landscapeBottomToneScrimStyle"
        aria-hidden="true"
      />

      <!-- 左侧播控栏：不设 isolation/transform/z-index，确保进度条、音量条、歌手名与音质铭牌的 plus-lighter 直接融合动态背景 -->
      <div
        ref="landscapeControlsRef"
        class="landscape-controls-stage"
        :data-immersive="landscapeImmersive ? 'true' : 'false'"
        :data-solo="!landscapeImmersive && soloInfo ? 'true' : 'false'"
        :data-reduced-motion="settings.reducedMotion ? 'true' : 'false'"
      >
        <AppleControls :immersive="landscapeImmersive" />
      </div>

      <!-- 右侧工具、歌词与队列（顶底安全区按 vh 缩放，杜绝 Windows 高 DPI 下空间挤压与重叠） -->
      <div
        class="pointer-events-none absolute top-[clamp(24px,4.6vh,48px)] inset-x-0 bottom-[clamp(22px,4.8vh,48px)]"
      >
        <!-- 右上竖排工具：与底栏待播列表按钮共享 --apple-right-inset 实现右缘严格对齐 -->
        <div
          class="pointer-events-auto absolute top-[clamp(22px,4.5vh,48px)] right-[var(--apple-right-inset)] z-20"
        >
          <AppleLyricTools />
        </div>

        <!-- 右侧歌词（沉浸封面下紧随居中封面右缘衔接，杜绝宽屏中缝空档并预留右上悬浮工具区留白） -->
        <div
          class="group absolute inset-y-0 right-0 flex flex-col transition-[opacity,left,width,padding] duration-500 ease-[cubic-bezier(0.5,0,0.5,1)]"
          :class="[
            landscapeImmersive
              ? 'left-[calc(var(--apple-col-cx)+var(--apple-imm-w)/2+clamp(12px,2.2vw,38px))] pr-[calc(var(--apple-right-inset)+clamp(38px,5.4vh,52px))]'
              : 'w-[55%] pl-6 pr-[calc(var(--apple-right-inset)+clamp(38px,5.4vh,52px))]',
            lyricVisible ? 'pointer-events-auto opacity-100' : 'opacity-0 pointer-events-none',
          ]"
        >
          <PlayerLyric :visible="lyricVisible" :enable-blur="true" :align-position-cap="0.22" />
          <LyricActions placement="below-tools" />
        </div>

        <!-- 播放队列（与歌词区统一按 --apple-right-inset + 响应式工具宽预留右上 K 歌/翻译安全区，杜绝与 AutoMix 按钮重叠） -->
        <div
          class="absolute inset-y-0 right-0 py-[clamp(12px,2.4vh,24px)] flex items-center transition-[left,width,padding] duration-500 ease-[cubic-bezier(0.5,0,0.5,1)]"
          :class="[
            landscapeImmersive
              ? 'left-[calc(var(--apple-col-cx)+var(--apple-imm-w)/2+clamp(12px,2.2vw,38px))] pr-[calc(var(--apple-right-inset)+clamp(44px,6.0vh,58px))]'
              : 'w-[55%] pl-6 pr-[calc(var(--apple-right-inset)+clamp(44px,6.0vh,58px))]',
            status.fullQueueOpen ? 'pointer-events-auto' : 'pointer-events-none',
          ]"
        >
          <Transition
            enter-active-class="transition-opacity duration-500"
            enter-from-class="opacity-0"
            leave-active-class="transition-opacity duration-500"
            leave-to-class="opacity-0"
          >
            <div v-if="status.fullQueueOpen" class="w-full h-full">
              <QueuePanel managed-right-inset @close="status.fullQueueOpen = false" />
            </div>
          </Transition>
        </div>
      </div>

      <!-- 底栏：纵向按 vh 锚定对齐正版 iPadOS（~92.6vh），放宽像素上限确保 2K/4K 同步比例，图标尺寸由 --apple-u 等比缩放 -->
      <div
        class="pointer-events-none absolute bottom-[clamp(16px,5.1vh,96px)] left-[var(--apple-left-inset)] right-[var(--apple-right-inset)] h-[clamp(24px,calc(var(--apple-u)*4.6),72px)] flex items-center"
      >
        <AppleBarIcons class="pointer-events-auto" mode="landscape" />
      </div>
    </div>
  </template>
</template>

<style scoped>
.portrait-root {
  --portrait-footer-h: clamp(58px, 10.2vh, 96px);
  --portrait-controls-h: clamp(180px, 22.8vh, 236px);
}

.portrait-cover-stage {
  --card-size: min(84.4vw, 41vh);
  --card-top: max(36px, calc((53vh - var(--card-size)) / 2 + 12px));
  position: absolute;
  top: var(--card-top);
  left: calc((100% - var(--card-size)) / 2);
  width: var(--card-size);
  height: var(--card-size);
  border-radius: 16px;
  box-shadow: 0 22px 54px rgba(0, 0, 0, 0.45);
  transform: scale(1);
  transition:
    top 620ms cubic-bezier(0.22, 1, 0.36, 1),
    left 620ms cubic-bezier(0.22, 1, 0.36, 1),
    width 620ms cubic-bezier(0.22, 1, 0.36, 1),
    height 620ms cubic-bezier(0.22, 1, 0.36, 1),
    border-radius 620ms cubic-bezier(0.22, 1, 0.36, 1),
    box-shadow 620ms cubic-bezier(0.22, 1, 0.36, 1),
    transform 520ms cubic-bezier(0.22, 1, 0.36, 1);
}

.portrait-cover-stage[data-paused="true"] {
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.3);
  transform: scale(0.86);
}

.portrait-cover-stage[data-immersive="true"] {
  top: 0;
  left: 0;
  width: 100%;
  height: 64%;
  border-radius: 0px;
  box-shadow: 0 0 0 rgba(0, 0, 0, 0);
  transform: scale(1);
}

/* 桌面宽竖屏下按竖版封面安全宽居中限宽，避免 3:4 / 9:16 封面被横向拉伸并裁掉下半主体 */
.portrait-cover-stage[data-immersive="true"][data-side-fit="true"] {
  left: calc((100% - var(--portrait-fit-w)) / 2);
  width: var(--portrait-fit-w);
}

/* 竖屏沉浸取景按封面真实比例自适应：竖版封面顶对齐（50% 0%）不裁顶部建筑与标题，方形封面轻微下移（50% 22%） */
.portrait-cover-stage[data-immersive="true"] :deep(.player-cover-still img),
.portrait-cover-stage[data-immersive="true"] :deep(.player-cover-motion) {
  object-position: 50% var(--portrait-obj-pos-y, 0%) !important;
}

/* 竖屏 iOS 26 AM：上/左/右满屏出血，0%→43% 视口高清晰，43%→59% 在歌名上方起平滑移交给底层三级渐进高斯迷雾，歌名与歌手背后零锐利边界 */
.portrait-cover-mask--active {
  -webkit-mask-image: linear-gradient(
    to bottom,
    rgba(0, 0, 0, 1) 0%,
    rgba(0, 0, 0, 1) 67%,
    rgba(0, 0, 0, 0.78) 74%,
    rgba(0, 0, 0, 0.42) 81%,
    rgba(0, 0, 0, 0.14) 87.5%,
    rgba(0, 0, 0, 0) 92.5%
  );
  mask-image: linear-gradient(
    to bottom,
    rgba(0, 0, 0, 1) 0%,
    rgba(0, 0, 0, 1) 67%,
    rgba(0, 0, 0, 0.78) 74%,
    rgba(0, 0, 0, 0.42) 81%,
    rgba(0, 0, 0, 0.14) 87.5%,
    rgba(0, 0, 0, 0) 92.5%
  );
}

/* 桌面宽竖屏居中限宽态：左右补齐柔和透明羽化，底缘与手机竖屏渐进模糊曲线严格一致 */
.portrait-cover-mask--side-fit {
  -webkit-mask-image:
    linear-gradient(
      to right,
      rgba(0, 0, 0, 0) 0%,
      rgba(0, 0, 0, 0.45) 4%,
      rgba(0, 0, 0, 1) 10%,
      rgba(0, 0, 0, 1) 90%,
      rgba(0, 0, 0, 0.45) 96%,
      rgba(0, 0, 0, 0) 100%
    ),
    linear-gradient(
      to bottom,
      rgba(0, 0, 0, 1) 0%,
      rgba(0, 0, 0, 1) 67%,
      rgba(0, 0, 0, 0.78) 74%,
      rgba(0, 0, 0, 0.42) 81%,
      rgba(0, 0, 0, 0.14) 87.5%,
      rgba(0, 0, 0, 0) 92.5%
    );
  mask-image:
    linear-gradient(
      to right,
      rgba(0, 0, 0, 0) 0%,
      rgba(0, 0, 0, 0.45) 4%,
      rgba(0, 0, 0, 1) 10%,
      rgba(0, 0, 0, 1) 90%,
      rgba(0, 0, 0, 0.45) 96%,
      rgba(0, 0, 0, 0) 100%
    ),
    linear-gradient(
      to bottom,
      rgba(0, 0, 0, 1) 0%,
      rgba(0, 0, 0, 1) 67%,
      rgba(0, 0, 0, 0.78) 74%,
      rgba(0, 0, 0, 0.42) 81%,
      rgba(0, 0, 0, 0.14) 87.5%,
      rgba(0, 0, 0, 0) 92.5%
    );
  -webkit-mask-composite: source-in;
  mask-composite: intersect;
}

.landscape-root {
  /* 统一宽高比安全缩放基准：放宽像素上限确保 Windows 100% 1080p/2K/4K 播控顶缘稳定在 ~60vh，不再下沉放大裁切封面 */
  --apple-u: min(1vh, 0.72vw);
  --apple-controls-bottom: clamp(48px, 13vh, 240px);
  --apple-controls-top: calc(100vh - var(--apple-controls-bottom) - var(--apple-controls-h));
  --apple-stack-top: max(
    clamp(28px, 5.5vh, 56px),
    calc(
      clamp(28px, 5.5vh, 56px) +
        (
          100vh - clamp(76px, 12.2vh, 120px) - var(--apple-col-w) - 3.2vh - var(--apple-controls-h)
        ) /
        2
    )
  );
  --apple-solo-shift: calc(50vw - var(--apple-col-w) / 2 - var(--apple-left-inset));
  --apple-col-cx: calc(var(--apple-left-inset) + var(--apple-col-w) / 2);
  /* 跨分辨率、DPI 与窗口比例统一锚定沉浸封面舞台坐标，使封面始终居中于左栏播控中轴 */
  --apple-imm-top: clamp(4px, 1.2vh, 16px);
  --apple-imm-left: max(0px, calc(var(--apple-col-cx) - var(--apple-imm-w) / 2));
}

.landscape-cover-stage {
  position: absolute;
  top: var(--apple-stack-top);
  left: var(--apple-left-inset);
  width: var(--apple-col-w);
  height: var(--apple-col-w);
  border-radius: 12px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.38);
  contain: layout style paint;
  transform: translateX(0) scale(1);
  transition:
    top 620ms cubic-bezier(0.22, 1, 0.36, 1),
    left 620ms cubic-bezier(0.22, 1, 0.36, 1),
    width 620ms cubic-bezier(0.22, 1, 0.36, 1),
    height 620ms cubic-bezier(0.22, 1, 0.36, 1),
    border-radius 620ms cubic-bezier(0.22, 1, 0.36, 1),
    box-shadow 620ms cubic-bezier(0.22, 1, 0.36, 1),
    transform 520ms cubic-bezier(0.5, 0, 0.5, 1);
}

.landscape-cover-stage[data-solo="true"] {
  transform: translateX(var(--apple-solo-shift)) scale(1);
}

.landscape-cover-stage[data-paused="true"] {
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.26);
  transform: translateX(0) scale(0.91);
}

.landscape-cover-stage[data-solo="true"][data-paused="true"] {
  transform: translateX(var(--apple-solo-shift)) scale(0.91);
}

/* 横屏沉浸封面严格锁定为 1:1 等宽等高方幅舞台并水平居中锚定在左侧播控栏中轴（--apple-col-cx），
   确保全部 1:1 封面在任意缩放与屏幕比例下均 100% 零放大、零下移、零裁切，且换封面尺寸与位置完全一致 */
.landscape-cover-stage[data-immersive="true"] {
  top: var(--apple-imm-top);
  left: var(--apple-imm-left);
  width: var(--apple-imm-w);
  height: var(--apple-imm-w);
  border-radius: 0px;
  box-shadow: 0 0 0 rgba(0, 0, 0, 0);
  contain: none;
  transform: translateX(0) scale(1);
}

/* 1:1 舞台下方形封面居中零裁切（50% 50%），竖版封面顶对齐（50% 0%）完整保留顶部建筑与标题 */
.landscape-cover-stage[data-immersive="true"] :deep(.player-cover-still img),
.landscape-cover-stage[data-immersive="true"] :deep(.player-cover-motion) {
  object-position: 50% var(--landscape-obj-pos-y, 50%) !important;
  transform: scale(1);
  transform-origin: 50% 0%;
  transition: transform 620ms cubic-bezier(0.22, 1, 0.36, 1);
}

.landscape-cover-mask {
  isolation: isolate;
  transform: translateZ(0);
}

/* 对标正版 iPadOS Apple Music（Oasis / 太阳之子）左/下/右三边柔和有机渐进融合：
   - 左 0%→10% 平缓 S 曲线羽化衔接底层柔焦，浅色封面无生硬左直边，清晰左缘自然落在歌名基准线附近；
   - 右 73%→96% 宽缓提前柔出交接底层宽幅大气散景，彻底消除浅色封面右侧发光竖墙感；
   - 底 72%→92%（约 47.4vh→60.5vh）在歌名上方提前平滑转交底层渐进模糊，保证歌名、歌手与星标背后零锐利木椅/衣边透底 */
.landscape-cover-mask--active {
  -webkit-mask-image:
    linear-gradient(
      to right,
      rgba(0, 0, 0, 0) 0%,
      rgba(0, 0, 0, 0) 3.5%,
      rgba(0, 0, 0, 0.36) 6.5%,
      rgba(0, 0, 0, 0.84) 9.2%,
      rgba(0, 0, 0, 1) 11.5%,
      rgba(0, 0, 0, 1) 75%,
      rgba(0, 0, 0, 0.82) 82%,
      rgba(0, 0, 0, 0.44) 88.5%,
      rgba(0, 0, 0, 0.14) 93.5%,
      rgba(0, 0, 0, 0) 97.5%
    ),
    linear-gradient(
      to bottom,
      rgba(0, 0, 0, 1) 0%,
      rgba(0, 0, 0, 1) 74%,
      rgba(0, 0, 0, 0.76) 80%,
      rgba(0, 0, 0, 0.38) 86%,
      rgba(0, 0, 0, 0.1) 92%,
      rgba(0, 0, 0, 0) 97%
    );
  mask-image:
    linear-gradient(
      to right,
      rgba(0, 0, 0, 0) 0%,
      rgba(0, 0, 0, 0) 3.5%,
      rgba(0, 0, 0, 0.36) 6.5%,
      rgba(0, 0, 0, 0.84) 9.2%,
      rgba(0, 0, 0, 1) 11.5%,
      rgba(0, 0, 0, 1) 75%,
      rgba(0, 0, 0, 0.82) 82%,
      rgba(0, 0, 0, 0.44) 88.5%,
      rgba(0, 0, 0, 0.14) 93.5%,
      rgba(0, 0, 0, 0) 97.5%
    ),
    linear-gradient(
      to bottom,
      rgba(0, 0, 0, 1) 0%,
      rgba(0, 0, 0, 1) 74%,
      rgba(0, 0, 0, 0.76) 80%,
      rgba(0, 0, 0, 0.38) 86%,
      rgba(0, 0, 0, 0.1) 92%,
      rgba(0, 0, 0, 0) 97%
    );
  -webkit-mask-composite: source-in;
  mask-composite: intersect;
}

/* 左侧边缘模糊严格锚定封面舞台左缘与尺寸，跨 4:3 / 16:9 / 21:9 及不同 DPI 保持完全一致的比例 */
.immersive-left-blur-landscape {
  position: absolute;
  top: 0;
  left: 0;
  width: calc(var(--apple-imm-left) + var(--apple-imm-w) * 0.088);
  height: calc(var(--apple-imm-top) + var(--apple-imm-w) * 1.04);
  backdrop-filter: blur(clamp(10px, calc(var(--apple-imm-w) * 0.027), 26px));
  -webkit-backdrop-filter: blur(clamp(10px, calc(var(--apple-imm-w) * 0.027), 26px));
  -webkit-mask-image:
    linear-gradient(
      to right,
      rgba(0, 0, 0, 1) 0%,
      rgba(0, 0, 0, 0.96) 52%,
      rgba(0, 0, 0, 0.45) 76%,
      rgba(0, 0, 0, 0) 100%
    ),
    linear-gradient(to bottom, rgba(0, 0, 0, 1) 0%, rgba(0, 0, 0, 1) 72%, rgba(0, 0, 0, 0) 100%);
  mask-image:
    linear-gradient(
      to right,
      rgba(0, 0, 0, 1) 0%,
      rgba(0, 0, 0, 0.96) 52%,
      rgba(0, 0, 0, 0.45) 76%,
      rgba(0, 0, 0, 0) 100%
    ),
    linear-gradient(to bottom, rgba(0, 0, 0, 1) 0%, rgba(0, 0, 0, 1) 72%, rgba(0, 0, 0, 0) 100%);
  -webkit-mask-composite: source-in;
  mask-composite: intersect;
}

/* 歌名区渐进可变模糊锚定于封面底缘，宽屏不溢入歌词区、高 DPI 与窄横屏不错位 */
.immersive-title-blur-landscape {
  position: absolute;
  top: calc(var(--apple-imm-top) + var(--apple-imm-w) * 0.634);
  left: 0;
  width: calc(var(--apple-imm-left) + var(--apple-imm-w) * 1.06);
  height: calc(var(--apple-imm-w) * 0.4);
}

.immersive-title-blur-landscape .itb-tier {
  position: absolute;
  inset: 0;
  pointer-events: none;
  -webkit-mask-composite: source-in;
  mask-composite: intersect;
}

/* 渐进可变模糊（progressive variable blur）：自封面 63.4% 处渐次加重，半径随封面尺寸等比缩放 */
.immersive-title-blur-landscape .itb-t1 {
  backdrop-filter: blur(clamp(2.5px, calc(var(--apple-imm-w) * 0.0052), 6px));
  -webkit-backdrop-filter: blur(clamp(2.5px, calc(var(--apple-imm-w) * 0.0052), 6px));
  -webkit-mask-image:
    linear-gradient(
      to bottom,
      rgba(0, 0, 0, 0) 0%,
      rgba(0, 0, 0, 0.55) 18%,
      rgba(0, 0, 0, 1) 42%,
      rgba(0, 0, 0, 0.65) 76%,
      rgba(0, 0, 0, 0) 100%
    ),
    linear-gradient(
      to right,
      rgba(0, 0, 0, 1) 0%,
      rgba(0, 0, 0, 1) 68%,
      rgba(0, 0, 0, 0.42) 86%,
      rgba(0, 0, 0, 0) 100%
    );
  mask-image:
    linear-gradient(
      to bottom,
      rgba(0, 0, 0, 0) 0%,
      rgba(0, 0, 0, 0.55) 18%,
      rgba(0, 0, 0, 1) 42%,
      rgba(0, 0, 0, 0.65) 76%,
      rgba(0, 0, 0, 0) 100%
    ),
    linear-gradient(
      to right,
      rgba(0, 0, 0, 1) 0%,
      rgba(0, 0, 0, 1) 68%,
      rgba(0, 0, 0, 0.42) 86%,
      rgba(0, 0, 0, 0) 100%
    );
}

.immersive-title-blur-landscape .itb-t2 {
  backdrop-filter: blur(clamp(7px, calc(var(--apple-imm-w) * 0.0165), 18px));
  -webkit-backdrop-filter: blur(clamp(7px, calc(var(--apple-imm-w) * 0.0165), 18px));
  -webkit-mask-image:
    linear-gradient(
      to bottom,
      rgba(0, 0, 0, 0) 20%,
      rgba(0, 0, 0, 0.52) 42%,
      rgba(0, 0, 0, 1) 66%,
      rgba(0, 0, 0, 0.35) 88%,
      rgba(0, 0, 0, 0) 100%
    ),
    linear-gradient(
      to right,
      rgba(0, 0, 0, 1) 0%,
      rgba(0, 0, 0, 1) 64%,
      rgba(0, 0, 0, 0.32) 84%,
      rgba(0, 0, 0, 0) 98%
    );
  mask-image:
    linear-gradient(
      to bottom,
      rgba(0, 0, 0, 0) 20%,
      rgba(0, 0, 0, 0.52) 42%,
      rgba(0, 0, 0, 1) 66%,
      rgba(0, 0, 0, 0.35) 88%,
      rgba(0, 0, 0, 0) 100%
    ),
    linear-gradient(
      to right,
      rgba(0, 0, 0, 1) 0%,
      rgba(0, 0, 0, 1) 64%,
      rgba(0, 0, 0, 0.32) 84%,
      rgba(0, 0, 0, 0) 98%
    );
}

/* 不使用 isolation/transform/z-index，让内部滑条、歌手名与音质铭牌的 mix-blend-mode: plus-lighter 直接叠加到底层动态背景上；统一以 bottom 定位避免冷启动高度未就绪时压到底栏隔空投送 */
.landscape-controls-stage {
  position: absolute;
  bottom: calc(
    100vh - var(--apple-stack-top) - var(--apple-col-w) - 3.2vh - var(--apple-controls-h)
  );
  left: var(--apple-left-inset);
  width: var(--apple-col-w);
  transition:
    bottom 620ms cubic-bezier(0.22, 1, 0.36, 1),
    left 620ms cubic-bezier(0.22, 1, 0.36, 1),
    width 620ms cubic-bezier(0.22, 1, 0.36, 1);
}

.landscape-controls-stage[data-solo="true"] {
  left: calc(50vw - var(--apple-col-w) / 2);
}

/* 纯 CSS bottom 锚定播控区与底栏隔空投送间距，跨比例及 Windows 100%–200% 高 DPI 绝不偏移或重叠 */
.landscape-controls-stage[data-immersive="true"] {
  bottom: var(--apple-controls-bottom);
}

[data-reduced-motion="true"] {
  transition: none !important;
}

:deep(.s-button:not(.apple-mode-btn):not(.apple-portrait-bar-active)) {
  border-radius: 0 !important;
  background: transparent !important;
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
  box-shadow: none !important;
}
</style>
