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
const getLandscapeVideo = (): HTMLVideoElement | undefined =>
  landscapePlayerCoverRef.value?.getActiveVideo();
const getLandscapeCoverStage = (): HTMLElement | null => landscapeCoverStageRef.value;

/** 沉浸封面渐进模糊层所用的 300px 缩略图 */
const blurCoverSrc = computed(() => (media.track ?? status.currentTrack)?.cover ?? "");

const landscapeVars = computed(() => ({
  "--apple-left-inset": landscapeImmersive.value
    ? "clamp(26px, 4.3vw, 64px)"
    : "clamp(32px, 4.8vw, 72px)",
  "--apple-right-inset": "clamp(16px, 2.5vw, 34px)",
  "--apple-col-w": landscapeImmersive.value
    ? "min(39.2vw, 64vh)"
    : "min(46vh, 36vw, max(160px, calc(100vh - var(--apple-controls-h) - 140px)))",
  "--apple-controls-h": `${landscapeControlsHeight.value > 0 ? Math.round(landscapeControlsHeight.value) : 210}px`,
}));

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
          class="pointer-events-none absolute inset-x-[8.5vw] bottom-[clamp(12px,2.0vh,24px)] z-20 transition-[opacity,transform] duration-300"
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

    <!-- 竖屏封面播放页：保持挂载，开关歌词或队列时动态封面视频不断流；封面底部直接柔和羽化融入实时动态流体背景（非镜像反射） -->
    <div v-show="!status.fullQueueOpen && !lyricVisible" class="absolute inset-0">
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
          :class="{ 'portrait-cover-mask--active': portraitCover }"
          :data-immersive="portraitCover ? 'true' : 'false'"
          :data-reduced-motion="settings.reducedMotion ? 'true' : 'false'"
        >
          <PlayerCover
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

  <!-- ================= 横屏（控件布局对齐 iPadOS 26，居中沉浸封面 + 歌名重叠渐进模糊 + 透底动态流体反射） ================= -->
  <template v-else>
    <div class="landscape-root absolute inset-0" :style="landscapeVars">
      <!-- 底层半透同源反射光层（x: 0% → 76% 无硬裁剪，opacity: 0.56 让全屏实时 WebGL 流体背景自然透出）：向底漫射暖金余光、向右 44%→74% 漫射彩窗光晕 -->
      <div
        v-if="landscapeMaskActive"
        class="landscape-deep-glow pointer-events-none absolute top-0 left-0 h-full w-[76%] transition-opacity duration-600"
        :class="landscapeImmersive ? 'opacity-[0.56]' : 'opacity-0'"
        aria-hidden="true"
      >
        <CoverEdgeBlurCanvas
          :cover-src="blurCoverSrc"
          :motion-ready="landscapeMotionReady"
          :get-video="getLandscapeVideo"
          :get-cover-element="getLandscapeCoverStage"
          :active="landscapeImmersive && status.isPlayerExpanded"
          :playing="status.isPlaying"
          :object-pos-x="0.5"
          :object-pos-y="0.04"
          :blur-px="5.2"
          :cover-width-ratio="0.56"
          :cover-height-ratio="0.69"
          landscape-extend
          landscape-tier="deep"
        />
      </div>

      <!-- 中层渐进柔焦重叠层（y: 53% → 70% 穿过歌名与歌手行、x: 41% → 58% 平缓融入右侧）：等效 16–22px 柔焦让封面光影柔和透在文字背后 -->
      <div
        v-if="landscapeMaskActive"
        class="landscape-mid-blur pointer-events-none absolute top-0 left-0 h-[74%] w-[62%] transition-opacity duration-600"
        :class="landscapeImmersive ? 'opacity-100' : 'opacity-0'"
        aria-hidden="true"
      >
        <CoverEdgeBlurCanvas
          :cover-src="blurCoverSrc"
          :motion-ready="landscapeMotionReady"
          :get-video="getLandscapeVideo"
          :get-cover-element="getLandscapeCoverStage"
          :active="landscapeImmersive && status.isPlayerExpanded"
          :playing="status.isPlaying"
          :object-pos-x="0.5"
          :object-pos-y="0.04"
          :blur-px="2.2"
          :cover-width-ratio="0.69"
          :cover-height-ratio="0.93"
          landscape-extend
          landscape-tier="mid"
        />
      </div>

      <!-- 顶层清晰封面舞台（缩小居中锚定于左栏中轴，保住顶部拱顶与花体字呼吸空间，使用纯标准 rgba 双前缀 mask-image 平滑四周羽化） -->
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
            class="size-full [&_img]:!object-cover [&_video]:!object-cover"
            @motion-ready="landscapeMotionReady = $event"
          />
        </div>
      </div>

      <!-- 左边缘 0%→8.5% 暗琥珀柔化晕影，柔和收敛左侧彩窗高光而不露白雾或硬切线 -->
      <div
        v-if="landscapeImmersive"
        class="pointer-events-none absolute top-0 left-0 h-[72%] w-[9%]"
        style="
          background: linear-gradient(
            to right,
            rgba(18, 10, 5, 0.36) 0%,
            rgba(18, 10, 5, 0.16) 46%,
            transparent 100%
          );
        "
        aria-hidden="true"
      />

      <!-- 仅作用于歌名与歌手重叠带（y: 52%→74%）的轻暖暗棕高光压制，下方 74%→100% 完全透出动态流体背景与暖金反射 -->
      <div
        v-if="landscapeImmersive"
        class="pointer-events-none absolute inset-x-0 top-[52%] h-[22%]"
        style="
          background: linear-gradient(
            to bottom,
            transparent 0%,
            rgba(20, 11, 6, 0.24) 44%,
            rgba(18, 10, 6, 0.15) 76%,
            transparent 100%
          );
        "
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
        <AppleControls />
      </div>

      <!-- 右侧工具、歌词与队列 -->
      <div class="pointer-events-none absolute top-14 inset-x-0 bottom-[clamp(56px,9.4vh,90px)]">
        <!-- 右上竖排工具：与底栏待播列表按钮共享 --apple-right-inset 实现右缘严格对齐 -->
        <div
          class="pointer-events-auto absolute top-[clamp(2px,1.2vh,14px)] right-[var(--apple-right-inset)] z-20"
        >
          <AppleLyricTools />
        </div>

        <!-- 右侧歌词（沉浸封面下左起点对齐 iPadOS 26 顶部横条附近 ~49%，右侧预留悬浮工具区留白） -->
        <div
          class="group absolute inset-y-0 right-0 flex flex-col transition-[opacity,width,padding] duration-500 ease-[cubic-bezier(0.5,0,0.5,1)]"
          :class="[
            landscapeImmersive
              ? 'w-[51%] pl-[clamp(10px,1.2vw,20px)] pr-[calc(var(--apple-right-inset)+52px)]'
              : 'w-[55%] pl-6 pr-[calc(var(--apple-right-inset)+52px)]',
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

      <!-- 底栏：紧贴音量条下方对齐正版 iPadOS（cy ≈ 91.7%），左下隔空投送与音量条间距匀称，右下队列与右上 K 歌/翻译右缘对齐 -->
      <div
        class="pointer-events-none absolute bottom-[clamp(22px,6.0vh,56px)] left-[calc(var(--apple-left-inset)-4px)] right-[var(--apple-right-inset)] h-[clamp(32px,4.6vh,44px)] flex items-center"
      >
        <AppleBarIcons class="pointer-events-auto" mode="landscape" />
      </div>
    </div>
  </template>
</template>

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

/* 竖屏仅保留约 47%–65% 视口高度直接羽化融入实时动态流体背景，使用纯标准 rgba 双前缀遮罩，上/左/右三边 100% 满屏出血无羽化 */
.portrait-cover-mask--active {
  -webkit-mask-image: linear-gradient(
    to bottom,
    rgba(0, 0, 0, 1) 0%,
    rgba(0, 0, 0, 1) 70%,
    rgba(0, 0, 0, 0.78) 79%,
    rgba(0, 0, 0, 0.42) 88%,
    rgba(0, 0, 0, 0.14) 95%,
    rgba(0, 0, 0, 0) 100%
  );
  mask-image: linear-gradient(
    to bottom,
    rgba(0, 0, 0, 1) 0%,
    rgba(0, 0, 0, 1) 70%,
    rgba(0, 0, 0, 0.78) 79%,
    rgba(0, 0, 0, 0.42) 88%,
    rgba(0, 0, 0, 0.14) 95%,
    rgba(0, 0, 0, 0) 100%
  );
}

.landscape-root {
  --apple-stack-top: max(
    56px,
    calc(56px + (100vh - 120px - var(--apple-col-w) - 3.2vh - var(--apple-controls-h)) / 2)
  );
  --apple-solo-shift: calc(50vw - var(--apple-col-w) / 2 - var(--apple-left-inset));
  --apple-col-cx: calc(var(--apple-left-inset) + var(--apple-col-w) / 2);
  --apple-imm-w: min(42.5vw, calc(var(--apple-col-w) * 1.09));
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

/* 横屏沉浸封面等比缩小并水平居中锚定在左侧播控栏中轴，高度延展至 69% 以与歌名/歌手行真正重叠 */
.landscape-cover-stage[data-immersive="true"] {
  top: 0;
  left: max(0px, calc(var(--apple-col-cx) - var(--apple-imm-w) / 2));
  width: var(--apple-imm-w);
  height: 69%;
  border-radius: 0px;
  box-shadow: 0 0 0 rgba(0, 0, 0, 0);
  contain: none;
  transform: translateX(0) scale(1);
}

/* 顶部取景仅裁剪 4% 完整保留拱顶与花体字标题，不再顶死屏幕上缘 */
.landscape-cover-stage[data-immersive="true"] :deep(.player-cover-still img),
.landscape-cover-stage[data-immersive="true"] :deep(.player-cover-motion) {
  object-position: 50% 4%;
  transform: scale(1);
  transform-origin: 50% 50%;
  transition: transform 620ms cubic-bezier(0.22, 1, 0.36, 1);
}

/* 底层半透同源反射光层（容器宽 76vw × 高 100vh）：左 0%→9% 平滑入暗场，右 44%→74% 漫射彩窗光晕，底 62%→100% 温和衰减让实时流体背景自然透出 */
.landscape-deep-glow {
  -webkit-mask-image:
    linear-gradient(
      to right,
      rgba(0, 0, 0, 0) 0%,
      rgba(0, 0, 0, 0.56) 6%,
      rgba(0, 0, 0, 0.94) 13%,
      rgba(0, 0, 0, 1) 54%,
      rgba(0, 0, 0, 0.72) 66%,
      rgba(0, 0, 0, 0.36) 79%,
      rgba(0, 0, 0, 0.12) 91%,
      rgba(0, 0, 0, 0) 100%
    ),
    linear-gradient(
      to bottom,
      rgba(0, 0, 0, 0.92) 0%,
      rgba(0, 0, 0, 1) 58%,
      rgba(0, 0, 0, 0.78) 76%,
      rgba(0, 0, 0, 0.52) 90%,
      rgba(0, 0, 0, 0.34) 100%
    );
  mask-image:
    linear-gradient(
      to right,
      rgba(0, 0, 0, 0) 0%,
      rgba(0, 0, 0, 0.56) 6%,
      rgba(0, 0, 0, 0.94) 13%,
      rgba(0, 0, 0, 1) 54%,
      rgba(0, 0, 0, 0.72) 66%,
      rgba(0, 0, 0, 0.36) 79%,
      rgba(0, 0, 0, 0.12) 91%,
      rgba(0, 0, 0, 0) 100%
    ),
    linear-gradient(
      to bottom,
      rgba(0, 0, 0, 0.92) 0%,
      rgba(0, 0, 0, 1) 58%,
      rgba(0, 0, 0, 0.78) 76%,
      rgba(0, 0, 0, 0.52) 90%,
      rgba(0, 0, 0, 0.34) 100%
    );
  -webkit-mask-composite: source-in;
  mask-composite: intersect;
}

/* 中层渐进柔焦重叠层（容器宽 62vw × 高 74vh）：穿过歌名/歌手（y: 53%→68%）提供平滑柔焦光影，并在 x: 41%→58% 宽区间无接缝溶出 */
.landscape-mid-blur {
  -webkit-mask-image:
    linear-gradient(
      to right,
      rgba(0, 0, 0, 0) 0%,
      rgba(0, 0, 0, 0.52) 7%,
      rgba(0, 0, 0, 1) 14%,
      rgba(0, 0, 0, 1) 66%,
      rgba(0, 0, 0, 0.78) 74%,
      rgba(0, 0, 0, 0.46) 82%,
      rgba(0, 0, 0, 0.18) 90%,
      rgba(0, 0, 0, 0.04) 96%,
      rgba(0, 0, 0, 0) 100%
    ),
    linear-gradient(
      to bottom,
      rgba(0, 0, 0, 0.72) 0%,
      rgba(0, 0, 0, 1) 6%,
      rgba(0, 0, 0, 1) 78%,
      rgba(0, 0, 0, 0.74) 86%,
      rgba(0, 0, 0, 0.34) 93%,
      rgba(0, 0, 0, 0) 100%
    );
  mask-image:
    linear-gradient(
      to right,
      rgba(0, 0, 0, 0) 0%,
      rgba(0, 0, 0, 0.52) 7%,
      rgba(0, 0, 0, 1) 14%,
      rgba(0, 0, 0, 1) 66%,
      rgba(0, 0, 0, 0.78) 74%,
      rgba(0, 0, 0, 0.46) 82%,
      rgba(0, 0, 0, 0.18) 90%,
      rgba(0, 0, 0, 0.04) 96%,
      rgba(0, 0, 0, 0) 100%
    ),
    linear-gradient(
      to bottom,
      rgba(0, 0, 0, 0.72) 0%,
      rgba(0, 0, 0, 1) 6%,
      rgba(0, 0, 0, 1) 78%,
      rgba(0, 0, 0, 0.74) 86%,
      rgba(0, 0, 0, 0.34) 93%,
      rgba(0, 0, 0, 0) 100%
    );
  -webkit-mask-composite: source-in;
  mask-composite: intersect;
}

.landscape-cover-mask {
  isolation: isolate;
  transform: translateZ(0);
}

/* 使用 100% 标准 rgba 双前缀复合遮罩（杜绝 calc 色彩表达式在部分 Chromium 引擎失效），四周自然羽化溶入中/深渐进模糊层 */
.landscape-cover-mask--active {
  -webkit-mask-image:
    linear-gradient(
      to right,
      rgba(0, 0, 0, 0) 0%,
      rgba(0, 0, 0, 0.24) 5%,
      rgba(0, 0, 0, 0.64) 11%,
      rgba(0, 0, 0, 0.92) 16%,
      rgba(0, 0, 0, 1) 20%,
      rgba(0, 0, 0, 1) 75%,
      rgba(0, 0, 0, 0.84) 82%,
      rgba(0, 0, 0, 0.5) 89%,
      rgba(0, 0, 0, 0.18) 95%,
      rgba(0, 0, 0, 0) 100%
    ),
    linear-gradient(
      to bottom,
      rgba(0, 0, 0, 0.48) 0%,
      rgba(0, 0, 0, 0.9) 4%,
      rgba(0, 0, 0, 1) 7%,
      rgba(0, 0, 0, 1) 75%,
      rgba(0, 0, 0, 0.72) 82%,
      rgba(0, 0, 0, 0.36) 89%,
      rgba(0, 0, 0, 0.1) 95%,
      rgba(0, 0, 0, 0) 100%
    );
  mask-image:
    linear-gradient(
      to right,
      rgba(0, 0, 0, 0) 0%,
      rgba(0, 0, 0, 0.24) 5%,
      rgba(0, 0, 0, 0.64) 11%,
      rgba(0, 0, 0, 0.92) 16%,
      rgba(0, 0, 0, 1) 20%,
      rgba(0, 0, 0, 1) 75%,
      rgba(0, 0, 0, 0.84) 82%,
      rgba(0, 0, 0, 0.5) 89%,
      rgba(0, 0, 0, 0.18) 95%,
      rgba(0, 0, 0, 0) 100%
    ),
    linear-gradient(
      to bottom,
      rgba(0, 0, 0, 0.48) 0%,
      rgba(0, 0, 0, 0.9) 4%,
      rgba(0, 0, 0, 1) 7%,
      rgba(0, 0, 0, 1) 75%,
      rgba(0, 0, 0, 0.72) 82%,
      rgba(0, 0, 0, 0.36) 89%,
      rgba(0, 0, 0, 0.1) 95%,
      rgba(0, 0, 0, 0) 100%
    );
  -webkit-mask-composite: source-in;
  mask-composite: intersect;
}

/* 不使用 isolation/transform/z-index，让内部滑条、歌手名与音质铭牌的 mix-blend-mode: plus-lighter 直接叠加到底层动态背景上 */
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

/* 上提左栏播控重心（歌名 59%–62%、歌手 62.5%–65%、进度条 68.5%、播控 77%、音量 85.2%），与底栏隔空投送（91.7%）形成紧凑比例 */
.landscape-controls-stage[data-immersive="true"] {
  top: calc(100vh - clamp(84px, 14vh, 144px) - var(--apple-controls-h));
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
