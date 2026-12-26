<script setup lang="ts">
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { usePortraitMode } from "@/composables/usePortraitMode";
import { useAppleImmersiveState } from "@/composables/useAppleImmersiveState";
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
const portraitMaskActive = ref(portraitCover.value);
const landscapeMaskActive = ref(landscapeImmersive.value);
let portraitMaskTimer: ReturnType<typeof setTimeout> | null = null;
let landscapeMaskTimer: ReturnType<typeof setTimeout> | null = null;

/** 延迟移除退出态羽化遮罩，确保收缩/归位动画全程平滑而不残留合成层开销 */
const syncMaskActive = (
  active: boolean,
  target: Ref<boolean>,
  getTimer: () => ReturnType<typeof setTimeout> | null,
  setTimer: (t: ReturnType<typeof setTimeout> | null) => void,
): void => {
  const prev = getTimer();
  if (prev) {
    clearTimeout(prev);
    setTimer(null);
  }
  if (active) {
    target.value = true;
    return;
  }
  const delay = settings.reducedMotion ? 0 : MASK_EXIT_MS;
  if (delay === 0) {
    target.value = false;
    return;
  }
  setTimer(
    setTimeout(() => {
      target.value = false;
      setTimer(null);
    }, delay),
  );
};

watch(portraitCover, (active) =>
  syncMaskActive(
    active,
    portraitMaskActive,
    () => portraitMaskTimer,
    (timer) => (portraitMaskTimer = timer),
  ),
);

watch(landscapeImmersive, (active) =>
  syncMaskActive(
    active,
    landscapeMaskActive,
    () => landscapeMaskTimer,
    (timer) => (landscapeMaskTimer = timer),
  ),
);

/** 横屏左侧控制区引用，用于测量实时高度以平滑对齐普通/沉浸控制栏位置 */
const landscapeControlsRef = ref<HTMLElement | null>(null);
const { height: landscapeControlsHeight } = useElementSize(landscapeControlsRef);

/** 封面组件实例引用（仅暴露激活视频给低开销微画布边缘模糊层，零 backdrop-filter 开销） */
interface ExposedPlayerCover {
  getActiveVideo: () => HTMLVideoElement | undefined;
}
const portraitPlayerCoverRef = ref<ExposedPlayerCover | null>(null);
const landscapePlayerCoverRef = ref<ExposedPlayerCover | null>(null);
const getPortraitVideo = (): HTMLVideoElement | undefined =>
  portraitPlayerCoverRef.value?.getActiveVideo();
const getLandscapeVideo = (): HTMLVideoElement | undefined =>
  landscapePlayerCoverRef.value?.getActiveVideo();

/** 沉浸封面渐进模糊层所用的 300px 缩略图 */
const blurCoverSrc = computed(() => (media.track ?? status.currentTrack)?.cover ?? "");

const landscapeVars = computed(() => ({
  "--apple-left-inset": landscapeImmersive.value
    ? "clamp(28px, 5.2vw, 72px)"
    : "clamp(32px, 4.8vw, 72px)",
  "--apple-col-w": landscapeImmersive.value
    ? "min(41.2vw, 66vh)"
    : "min(46vh, 36vw, max(160px, calc(100vh - var(--apple-controls-h) - 140px)))",
  "--apple-controls-h": `${landscapeControlsHeight.value > 0 ? Math.round(landscapeControlsHeight.value) : 230}px`,
}));

onBeforeUnmount(() => {
  if (portraitMaskTimer) clearTimeout(portraitMaskTimer);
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

  <!-- 收起把手（横屏对齐 iPadOS Apple Music 顶部 ~3.2vh 位置与 ~5vw 宽度） -->
  <div
    ref="collapseHandleRef"
    class="app-no-drag absolute left-1/2 -translate-x-1/2 z-30"
    :class="isPortrait ? 'top-1.5' : 'top-[clamp(10px,2.8vh,28px)]'"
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
            ? 'w-[clamp(38px,10.5vw,56px)] h-[clamp(4.5px,0.55vh,6px)] bg-white/38'
            : 'w-[clamp(48px,5.0vw,74px)] h-[4px] bg-cover/40'
        "
      />
    </SButton>
  </div>

  <!-- ================= 竖屏（iPhone iOS 26 Apple Music） ================= -->
  <div v-if="isPortrait" class="portrait-root absolute inset-0">
    <!-- 竖屏播放队列（不设非 auto z-index，保证内部 plus-lighter 控件直接与动态背景混合） -->
    <div
      v-if="status.fullQueueOpen"
      class="absolute inset-0 flex flex-col pb-[var(--portrait-footer-h)] bg-black/28 backdrop-blur-md"
    >
      <div class="shrink-0 px-[8.5vw] pt-[clamp(34px,4.4vh,50px)] pb-[clamp(4px,0.8vh,10px)]">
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
                class="size-[clamp(48px,min(15.0vw,6.9vh),76px)] shrink-0 rounded-[clamp(8px,2.2vw,12px)] object-cover shadow-[0_3px_10px_rgba(0,0,0,0.22)]"
              />
            </button>
          </template>
        </AppleControls>
      </div>
      <div class="flex-1 min-h-0 px-[8.5vw]">
        <QueuePanel compact @close="status.fullQueueOpen = false" />
      </div>
      <div class="shrink-0 h-[var(--portrait-controls-h)] px-[8.5vw] flex flex-col">
        <AppleControls portrait controls-only show-quality spread />
      </div>
    </div>

    <!-- 竖屏歌词界面 -->
    <div
      v-else-if="lyricVisible"
      class="absolute inset-0 flex flex-col pb-[var(--portrait-footer-h)]"
    >
      <div class="shrink-0 px-[8.5vw] pt-[clamp(34px,4.4vh,50px)] pb-[clamp(6px,0.9vh,12px)]">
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
                class="size-[clamp(48px,min(15.0vw,6.9vh),76px)] shrink-0 rounded-[clamp(8px,2.2vw,12px)] object-cover shadow-[0_3px_10px_rgba(0,0,0,0.22)]"
              />
            </button>
          </template>
        </AppleControls>
      </div>

      <!-- 歌词主体与底缘工具（向下延展贴近进度条，扣除 4px 字形防裁缓冲以与 8.5vw 全局左右基准线严格齐平） -->
      <div class="group relative flex-1 min-h-0 flex flex-col px-[calc(8.5vw-4px)] pt-0.5 pb-0">
        <PlayerLyric :visible="lyricVisible" :enable-blur="true" portrait />
        <LyricActions placement="portrait" />
        <div
          class="pointer-events-none absolute inset-x-[8.5vw] bottom-2 z-20 transition-[opacity,transform] duration-300"
          :class="isImmersive ? 'opacity-0 translate-y-2 [&_*]:!pointer-events-none' : ''"
        >
          <AppleLyricTools mode="portrait" :hidden="isImmersive" />
        </div>
      </div>

      <!-- 底部播控与音量：与竖屏封面页共用 --portrait-controls-h 锁定同一组纵坐标，切页零跳动 -->
      <div
        class="shrink-0 px-[8.5vw] overflow-hidden flex flex-col transition-[height,opacity] duration-300"
        :class="
          isImmersive
            ? 'h-0 opacity-0 pointer-events-none'
            : 'h-[var(--portrait-controls-h)] opacity-100'
        "
      >
        <AppleControls portrait controls-only show-quality spread />
      </div>
    </div>

    <!-- 竖屏封面播放页：保持挂载，开关歌词或队列时动态封面视频不断流（省略孤立 z-index 以透出 plus-lighter 混合） -->
    <div v-show="!status.fullQueueOpen && !lyricVisible" class="absolute inset-0">
      <!-- 竖屏原画延展渐进迷雾背景：由封面下半部无缝镜像延伸并分层柔焦，延续覆盖至底栏（零 backdrop-filter，稳 60 FPS） -->
      <div
        v-if="portraitMaskActive"
        class="portrait-mist-layer pointer-events-none absolute inset-0 transition-opacity duration-600"
        :class="portraitCover ? 'opacity-100' : 'opacity-0'"
        aria-hidden="true"
      >
        <CoverEdgeBlurCanvas
          :cover-src="blurCoverSrc"
          :motion-ready="portraitMotionReady"
          :get-video="getPortraitVideo"
          :active="
            portraitCover && status.isPlayerExpanded && !status.fullQueueOpen && !lyricVisible
          "
          :playing="status.isPlaying"
          :object-pos-x="0.5"
          :object-pos-y="0.18"
          :blur-px="3.1"
          :cover-height-ratio="0.65"
          extend-mist
        />
      </div>

      <!-- 保持单一可变形阶段容器与 PlayerCover 实例，普通卡片与顶部铺满沉浸态同步变形+交叉淡入，并响应触控手势 -->
      <div
        ref="portraitCoverGestureRef"
        class="portrait-cover-stage pointer-events-auto touch-pan-y"
        :data-immersive="portraitCover ? 'true' : 'false'"
        :data-paused="!portraitCover && !status.isPlaying ? 'true' : 'false'"
        :data-reduced-motion="settings.reducedMotion ? 'true' : 'false'"
      >
        <div
          class="portrait-cover-mask relative size-full overflow-hidden rounded-[inherit]"
          :class="{ 'portrait-cover-mask--active': portraitMaskActive }"
          :data-immersive="portraitCover ? 'true' : 'false'"
          :data-reduced-motion="settings.reducedMotion ? 'true' : 'false'"
        >
          <PlayerCover
            ref="portraitPlayerCoverRef"
            :active="!status.fullQueueOpen && !lyricVisible"
            :motion-variant="settings.player.portraitImmersiveCover === 'off' ? 'square' : 'tall'"
            class="size-full [&_img]:!object-cover [&_video]:!object-cover"
            @motion-ready="portraitMotionReady = $event"
          />
        </div>
      </div>

      <div
        class="pointer-events-none relative flex h-full flex-col px-[8.5vw] pb-[var(--portrait-footer-h)]"
      >
        <div
          class="pointer-events-none flex-1 min-h-0 flex flex-col justify-end mb-[clamp(24px,4.0vh,46px)]"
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

    <!-- 竖屏共享固定底栏：位于 DOM 最末自然置顶且不创建孤立层，锚点对齐正版 iPhone 20.8% / 50% / 79.2% 与 cy≈89.9% -->
    <div
      class="pointer-events-none absolute inset-x-0 bottom-0 flex h-[var(--portrait-footer-h)] items-center justify-center pt-[clamp(2px,0.5vh,6px)] pb-[clamp(22px,4.4vh,46px)]"
    >
      <AppleBarIcons class="pointer-events-auto" mode="portrait" />
    </div>
  </div>

  <!-- ================= 横屏（控件布局对齐 iPadOS 26，沉浸封面左全出血 + 右光晕漫射 + 深暖暗底） ================= -->
  <template v-else>
    <div class="landscape-root absolute inset-0" :style="landscapeVars">
      <!-- 底层双向延展漫射光层（位于清晰封面之下、全局背景之上）：向底延展中轴暖光消除竖线残影，向右 46%–75% 平滑衰减彩窗光晕 -->
      <div
        v-if="landscapeMaskActive"
        class="landscape-ambient-glow pointer-events-none absolute top-0 left-0 h-full w-[76%] transition-opacity duration-600"
        :class="landscapeImmersive ? 'opacity-100' : 'opacity-0'"
        aria-hidden="true"
      >
        <CoverEdgeBlurCanvas
          :cover-src="blurCoverSrc"
          :motion-ready="landscapeMotionReady"
          :get-video="getLandscapeVideo"
          :active="landscapeImmersive && status.isPlayerExpanded"
          :playing="status.isPlaying"
          :object-pos-x="0.5"
          :object-pos-y="0.18"
          :blur-px="4.6"
          :cover-width-ratio="0.697"
          :cover-height-ratio="0.68"
          landscape-extend
        />
      </div>

      <!-- 左侧可变形封面舞台（普通方形卡片 ↔ 无歌词居中 ↔ 左边 x:0% 全出血、右 44%–53% 与底 52%–68% 平滑渐隐融入模糊层） -->
      <div
        class="landscape-cover-stage pointer-events-none"
        :data-immersive="landscapeImmersive ? 'true' : 'false'"
        :data-solo="!landscapeImmersive && soloInfo ? 'true' : 'false'"
        :data-paused="!landscapeImmersive && !status.isPlaying ? 'true' : 'false'"
        :data-reduced-motion="settings.reducedMotion ? 'true' : 'false'"
      >
        <div
          class="landscape-cover-mask relative size-full overflow-hidden rounded-[inherit]"
          :class="{ 'landscape-cover-mask--active': landscapeMaskActive }"
          :data-immersive="landscapeImmersive ? 'true' : 'false'"
          :data-reduced-motion="settings.reducedMotion ? 'true' : 'false'"
        >
          <PlayerCover
            ref="landscapePlayerCoverRef"
            class="size-full [&_img]:!object-cover [&_video]:!object-cover"
            @motion-ready="landscapeMotionReady = $event"
          />
          <!-- 仅最左侧 1%–3% 克制暗色晕影，紧贴 x:0% 全出血保住左侧彩窗与木椅紧实质感 -->
          <div
            v-if="landscapeMaskActive"
            class="pointer-events-none absolute inset-y-0 left-0 w-[6%] transition-opacity duration-600"
            :class="landscapeImmersive ? 'opacity-100' : 'opacity-0'"
            style="
              background: linear-gradient(
                to right,
                rgba(0, 0, 0, 0.24) 0%,
                rgba(0, 0, 0, 0.1) 42%,
                transparent 100%
              );
            "
            aria-hidden="true"
          />
        </div>
      </div>

      <!-- 横屏沉浸深暖暗角遮罩（全宽无缝贯通，y: 52% → 100% 平滑压深至深暗棕黑 rgba(10, 6, 4, 0.66)，彻底消除底部奶咖感与残影） -->
      <div
        v-if="landscapeImmersive"
        class="pointer-events-none absolute inset-x-0 bottom-0 h-[48%]"
        style="
          background: linear-gradient(
            to bottom,
            transparent 0%,
            rgba(10, 6, 4, 0.14) 18%,
            rgba(10, 6, 4, 0.38) 46%,
            rgba(10, 6, 4, 0.56) 74%,
            rgba(10, 6, 4, 0.66) 100%
          );
        "
        aria-hidden="true"
      />

      <!-- 左侧播控栏：不设 isolation/transform/z-index，确保进度条、音量条与音质铭牌的 plus-lighter 直接融合动态背景与封面光影 -->
      <div
        ref="landscapeControlsRef"
        class="landscape-controls-stage"
        :data-immersive="landscapeImmersive ? 'true' : 'false'"
        :data-solo="!landscapeImmersive && soloInfo ? 'true' : 'false'"
        :data-reduced-motion="settings.reducedMotion ? 'true' : 'false'"
      >
        <AppleControls />
      </div>

      <!-- 右侧工具、歌词与队列 -->
      <div class="pointer-events-none absolute top-14 inset-x-0 bottom-[clamp(62px,10.2vh,96px)]">
        <!-- 右上竖排工具（保持当前右上位置不变）：上为 K 歌，下为音译/翻译 -->
        <div class="pointer-events-auto absolute top-1 right-3.5 z-20">
          <AppleLyricTools />
        </div>

        <!-- 右侧歌词（沉浸封面下左起点对齐 iPadOS 26 顶部横条附近 ~49.5%，右侧预留悬浮工具区留白） -->
        <div
          class="group absolute inset-y-0 right-0 flex flex-col transition-[opacity,width,padding] duration-500 ease-[cubic-bezier(0.5,0,0.5,1)]"
          :class="[
            landscapeImmersive
              ? 'w-[51%] pl-[clamp(10px,1.2vw,20px)] pr-[clamp(64px,7.2vw,100px)]'
              : 'w-[55%] pl-6 pr-18',
            lyricVisible ? 'pointer-events-auto opacity-100' : 'opacity-0 pointer-events-none',
          ]"
        >
          <PlayerLyric :visible="lyricVisible" :enable-blur="true" />
          <LyricActions placement="below-tools" />
        </div>

        <!-- 播放队列 -->
        <div
          class="absolute inset-y-0 right-0 py-6 flex items-center transition-[width,padding] duration-500 ease-[cubic-bezier(0.5,0,0.5,1)]"
          :class="[
            landscapeImmersive ? 'w-[50%] pl-3 pr-6' : 'w-[55%] pl-6',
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
              <QueuePanel @close="status.fullQueueOpen = false" />
            </div>
          </Transition>
        </div>
      </div>

      <!-- 底栏：左下隔空投送对齐左栏基准线，右下歌词 / 列表对齐 iPadOS 26 比例与纵向重心 (~92.8%) -->
      <div
        class="pointer-events-none absolute bottom-[clamp(14px,3.8vh,42px)] left-[calc(var(--apple-left-inset)-4px)] right-[clamp(28px,5.2vw,72px)] h-[clamp(36px,5.4vh,56px)] flex items-center"
      >
        <AppleBarIcons class="pointer-events-auto" mode="landscape" />
      </div>
    </div>
  </template>
</template>

<style>
@property --immersive-feather {
  syntax: "<number>";
  inherits: true;
  initial-value: 0;
}
</style>

<style scoped>
.portrait-root {
  --portrait-footer-h: clamp(68px, 15.4vh, 150px);
  --portrait-controls-h: clamp(148px, 22.8vh, 248px);
}

.portrait-cover-stage {
  --card-size: min(82vw, 42vh);
  --card-top: max(38px, calc((53vh - var(--card-size)) / 2 + 12px));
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
  height: 65%;
  border-radius: 0px;
  box-shadow: 0 0 0 rgba(0, 0, 0, 0);
  transform: scale(1);
}

/* 竖屏沉浸取景略微下调（50% 18%），避免顶部光点贴边并让人物自然承接歌名行 */
.portrait-cover-stage[data-immersive="true"] :deep(.player-cover-still img),
.portrait-cover-stage[data-immersive="true"] :deep(.player-cover-motion) {
  object-position: 50% 18%;
}

/* 竖屏渐进迷雾仅从约 44% 高度下方平滑显露，顶部保持清晰原画零溢色 */
.portrait-mist-layer {
  mask-image: linear-gradient(to bottom, transparent 0%, transparent 44%, #000 52%, #000 100%);
  -webkit-mask-image: linear-gradient(
    to bottom,
    transparent 0%,
    transparent 44%,
    #000 52%,
    #000 100%
  );
}

.portrait-cover-mask {
  --immersive-feather: 0;
  transition: --immersive-feather 620ms cubic-bezier(0.22, 1, 0.36, 1);
}

.portrait-cover-mask[data-immersive="true"] {
  --immersive-feather: 1;
}

/* 竖屏仅保留约 49%–65% 视口高度向底层延展迷雾平滑过渡，上/左/右三边 100% 满屏出血无羽化 */
.portrait-cover-mask--active {
  mask-image: linear-gradient(
    to bottom,
    rgb(0 0 0 / 1) 0%,
    rgb(0 0 0 / 1) 75%,
    rgb(0 0 0 / calc(1 - 0.32 * var(--immersive-feather))) 84%,
    rgb(0 0 0 / calc(1 - 0.72 * var(--immersive-feather))) 93%,
    rgb(0 0 0 / calc(1 - var(--immersive-feather))) 100%
  );
  -webkit-mask-image: linear-gradient(
    to bottom,
    rgb(0 0 0 / 1) 0%,
    rgb(0 0 0 / 1) 75%,
    rgb(0 0 0 / calc(1 - 0.32 * var(--immersive-feather))) 84%,
    rgb(0 0 0 / calc(1 - 0.72 * var(--immersive-feather))) 93%,
    rgb(0 0 0 / calc(1 - var(--immersive-feather))) 100%
  );
}

.landscape-root {
  --apple-stack-top: max(
    56px,
    calc(56px + (100vh - 120px - var(--apple-col-w) - 3.2vh - var(--apple-controls-h)) / 2)
  );
  --apple-solo-shift: calc(50vw - var(--apple-col-w) / 2 - var(--apple-left-inset));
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

/* 横屏沉浸封面紧贴左缘 x:0% 全出血，宽 53% × 高 68% 兼顾 1:1 静态与 3:4 动态封面，完整留住左右两侧彩窗 */
.landscape-cover-stage[data-immersive="true"] {
  top: 0;
  left: 0;
  width: 53%;
  height: 68%;
  border-radius: 0px;
  box-shadow: 0 0 0 rgba(0, 0, 0, 0);
  transform: translateX(0) scale(1);
}

/* 保留左右彩窗与顶部拱顶呼吸空间（略微下移取景 50% 18%），避免 1:1 封面左右过度裁切 */
.landscape-cover-stage[data-immersive="true"] :deep(.player-cover-still img),
.landscape-cover-stage[data-immersive="true"] :deep(.player-cover-motion) {
  object-position: 50% 18%;
  transform: scale(1);
  transform-origin: 50% 50%;
  transition: transform 620ms cubic-bezier(0.22, 1, 0.36, 1);
}

/* 底层双向延展漫射光层遮罩（容器宽 76vw）：左 0..46vw 全亮承载底部柔焦，46..56vw 形成贴窗反射高光峰值，随后向右衰减至 75vw 完全融入暗背景 */
.landscape-ambient-glow {
  mask-image: linear-gradient(
    to right,
    rgb(0 0 0 / 1) 0%,
    rgb(0 0 0 / 1) 60%,
    rgb(0 0 0 / 0.84) 70%,
    rgb(0 0 0 / 0.56) 80%,
    rgb(0 0 0 / 0.26) 90%,
    rgb(0 0 0 / 0.08) 96%,
    transparent 100%
  );
  -webkit-mask-image: linear-gradient(
    to right,
    rgb(0 0 0 / 1) 0%,
    rgb(0 0 0 / 1) 60%,
    rgb(0 0 0 / 0.84) 70%,
    rgb(0 0 0 / 0.56) 80%,
    rgb(0 0 0 / 0.26) 90%,
    rgb(0 0 0 / 0.08) 96%,
    transparent 100%
  );
}

.landscape-cover-mask {
  --immersive-feather: 0;
  isolation: isolate;
  transform: translateZ(0);
  transition: --immersive-feather 620ms cubic-bezier(0.22, 1, 0.36, 1);
}

.landscape-cover-mask[data-immersive="true"] {
  --immersive-feather: 1;
}

/* 左边缘 0% 完全实边零淡出，右侧推迟至 x≈43.5%–53% 多段平缓渐隐接入漫射光层，底部从 y≈51%（歌名上方）平滑散入强模糊层 */
.landscape-cover-mask--active {
  mask-image:
    linear-gradient(
      to right,
      rgb(0 0 0 / 1) 0%,
      rgb(0 0 0 / 1) 82%,
      rgb(0 0 0 / calc(1 - 0.18 * var(--immersive-feather))) 87%,
      rgb(0 0 0 / calc(1 - 0.5 * var(--immersive-feather))) 92%,
      rgb(0 0 0 / calc(1 - 0.82 * var(--immersive-feather))) 96.5%,
      rgb(0 0 0 / calc(1 - var(--immersive-feather))) 100%
    ),
    linear-gradient(
      to bottom,
      rgb(0 0 0 / 1) 0%,
      rgb(0 0 0 / 1) 74%,
      rgb(0 0 0 / calc(1 - 0.26 * var(--immersive-feather))) 81%,
      rgb(0 0 0 / calc(1 - 0.62 * var(--immersive-feather))) 89%,
      rgb(0 0 0 / calc(1 - 0.9 * var(--immersive-feather))) 95.5%,
      rgb(0 0 0 / calc(1 - var(--immersive-feather))) 100%
    );
  -webkit-mask-composite: source-in;
  mask-composite: intersect;
}

/* 不使用 isolation/transform/z-index，让内部滑条与音质铭牌的 mix-blend-mode: plus-lighter 直接叠加到底层动态背景上 */
.landscape-controls-stage {
  position: absolute;
  top: calc(var(--apple-stack-top) + var(--apple-col-w) + 3.2vh);
  left: var(--apple-left-inset);
  width: var(--apple-col-w);
  transition:
    top 620ms cubic-bezier(0.22, 1, 0.36, 1),
    left 620ms cubic-bezier(0.22, 1, 0.36, 1),
    width 620ms cubic-bezier(0.22, 1, 0.36, 1);
}

.landscape-controls-stage[data-solo="true"] {
  left: calc(50vw - var(--apple-col-w) / 2);
}

.landscape-controls-stage[data-immersive="true"] {
  top: calc(100vh - clamp(76px, 12.6vh, 134px) - var(--apple-controls-h));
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
