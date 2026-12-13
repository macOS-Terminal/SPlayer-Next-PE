<script setup lang="ts">
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { usePortraitMode } from "@/composables/usePortraitMode";
import { useSwipeGesture } from "@/composables/useSwipeGesture";
import { setPlayerExpanded } from "@/services/playerTransition";
import * as player from "@/core/player";
import { useFullPlayer } from "../../context";
import AppleControls from "./AppleControls.vue";
import AppleLyricTools from "./AppleLyricTools.vue";
import AppleBarIcons from "./AppleBarIcons.vue";

const { t } = useI18n();
const status = useStatusStore();
const media = useMediaStore();
const settings = useSettingsStore();
const { showLyric } = storeToRefs(status);
const { immersive, onBarEnter, onBarLeave } = useFullPlayer();
const { isPortrait } = usePortraitMode();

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

/** 竖屏/横屏动态封面视频当前是否就绪 */
const portraitMotionReady = ref(false);
const landscapeMotionReady = ref(false);

const lyricVisible = computed(() => showLyric.value && hasLyric.value && !status.fullQueueOpen);

/** 点击竖屏歌词/队列顶部缩略封面时退出浮层回到封面页 */
const exitPortraitOverlay = (): void => {
  status.fullQueueOpen = false;
  showLyric.value = false;
};

/** 横屏无歌词且不看队列时，封面与控制列居中 */
const soloInfo = computed(() => !status.fullQueueOpen && !lyricVisible.value);

/** 竖屏沉浸封面：顶部铺满、底部柔化融入背景 */
const portraitCover = computed(() => {
  if (!isPortrait.value) return false;
  const mode = settings.player.portraitImmersiveCover;
  if (mode === "always") return true;
  if (mode === "dynamic") return portraitMotionReady.value;
  return false;
});

/** 横屏沉浸封面：歌词或队列分栏时左上方铺满并向右与向下羽化融入背景 */
const landscapeImmersive = computed(() => {
  if (isPortrait.value || soloInfo.value) return false;
  const mode = settings.player.landscapeImmersiveCover;
  if (mode === "always") return true;
  if (mode === "dynamic") return landscapeMotionReady.value;
  return false;
});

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

/** 静态沉浸封面渐进模糊层所用的 300px 缩略图，零每帧 backdrop-filter 开销 */
const landscapeBlurCoverSrc = computed(() => (media.track ?? status.currentTrack)?.cover ?? "");

const landscapeVars = computed(() => ({
  "--apple-left-inset": landscapeImmersive.value
    ? "clamp(28px, 3.4vw, 60px)"
    : "clamp(38px, 5.4vw, 80px)",
  "--apple-col-w": landscapeImmersive.value ? "min(41.5vw, 74vh)" : "min(48vh, 35.5vw)",
  "--apple-controls-h": `${landscapeControlsHeight.value > 0 ? Math.round(landscapeControlsHeight.value) : 220}px`,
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

  <!-- 收起把手（横屏加宽纤细横条对齐 iPadOS Apple Music 比例） -->
  <div
    ref="collapseHandleRef"
    class="app-no-drag absolute left-1/2 -translate-x-1/2 z-30"
    :class="isPortrait ? 'top-1.5' : 'top-3'"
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
        class="block rounded-full bg-cover/40"
        :class="isPortrait ? 'w-12 h-1' : 'w-[clamp(64px,6.2vw,88px)] h-[4.5px]'"
      />
    </SButton>
  </div>

  <!-- ================= 竖屏（iPhone iOS 26 Apple Music） ================= -->
  <div v-if="isPortrait" class="portrait-root absolute inset-0">
    <!-- 竖屏播放队列 -->
    <div
      v-if="status.fullQueueOpen"
      class="absolute inset-0 z-10 flex flex-col pb-[var(--portrait-footer-h)] bg-black/35 backdrop-blur-2xl"
    >
      <div class="shrink-0 px-[6vw] pt-[clamp(36px,4.8vh,54px)] pb-[clamp(10px,1.4vh,16px)]">
        <AppleControls portrait header-only>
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
                class="size-[clamp(56px,15vw,76px)] shrink-0 rounded-[10px] object-cover shadow-[0_8px_22px_rgba(0,0,0,0.38)]"
              />
            </button>
          </template>
        </AppleControls>
      </div>
      <div class="flex-1 min-h-0 px-3">
        <QueuePanel compact @close="status.fullQueueOpen = false" />
      </div>
      <div class="shrink-0 px-[6.5vw] pt-2 pb-1">
        <AppleControls portrait controls-only />
      </div>
    </div>

    <!-- 竖屏歌词界面 -->
    <div
      v-else-if="lyricVisible"
      class="absolute inset-0 z-10 flex flex-col pb-[var(--portrait-footer-h)]"
    >
      <div class="shrink-0 px-[6vw] pt-[clamp(36px,4.8vh,54px)] pb-[clamp(10px,1.4vh,16px)]">
        <AppleControls portrait header-only>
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
                class="size-[clamp(56px,15vw,76px)] shrink-0 rounded-[10px] object-cover shadow-[0_8px_22px_rgba(0,0,0,0.38)]"
              />
            </button>
          </template>
        </AppleControls>
      </div>

      <!-- 歌词主体与底缘工具（左音译/翻译、右 K歌） -->
      <div class="group relative flex-1 min-h-0 flex flex-col px-[6vw] pt-1 pb-2">
        <PlayerLyric :visible="lyricVisible" :enable-blur="true" portrait />
        <LyricActions />
        <div
          class="pointer-events-none absolute inset-x-[6vw] bottom-2 z-20 transition-[opacity,transform] duration-300"
          :class="isImmersive ? 'opacity-0 translate-y-2 [&_*]:!pointer-events-none' : ''"
        >
          <AppleLyricTools mode="portrait" :hidden="isImmersive" />
        </div>
      </div>

      <!-- 底部播控与音量：沉浸模式下平滑收起，保留共享底栏 -->
      <div
        class="shrink-0 px-[6.5vw] overflow-hidden transition-[max-height,opacity,padding] duration-300"
        :class="
          isImmersive
            ? 'max-h-0 opacity-0 pointer-events-none py-0'
            : 'max-h-[38vh] opacity-100 pt-2 pb-1'
        "
      >
        <AppleControls portrait controls-only show-quality />
      </div>
    </div>

    <!-- 竖屏封面播放页：保持挂载，开关歌词或队列时动态封面视频不断流 -->
    <div v-show="!status.fullQueueOpen && !lyricVisible" class="absolute inset-0 z-0">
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
            :active="!status.fullQueueOpen && !lyricVisible"
            :motion-variant="settings.player.portraitImmersiveCover === 'off' ? 'square' : 'tall'"
            class="size-full [&_img]:!object-cover [&_video]:!object-cover"
            @motion-ready="portraitMotionReady = $event"
          />
          <div
            class="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/20 via-transparent via-40% to-black/45 transition-opacity duration-600"
            :class="portraitCover ? 'opacity-100' : 'opacity-0'"
            aria-hidden="true"
          />
        </div>
      </div>

      <!-- 全屏沉浸封面底部控件微暗保护：仅覆盖底部文字与播控区，避免浅色渐变封面吃字且不影响上方透亮感 -->
      <div
        v-if="portraitCover"
        class="pointer-events-none absolute inset-x-0 bottom-0 z-[5] h-[56%]"
        style="
          background: linear-gradient(
            to top,
            rgba(0, 0, 0, 0.32) 0%,
            rgba(0, 0, 0, 0.12) 28%,
            transparent 52%
          );
        "
        aria-hidden="true"
      />

      <div
        class="pointer-events-none relative z-10 flex h-full flex-col justify-end px-[6.5vw] pt-10 pb-[var(--portrait-footer-h)]"
      >
        <div
          class="pointer-events-auto shrink-0 flex flex-col justify-end gap-[clamp(12px,1.8vh,22px)] pt-2 pb-[clamp(8px,1.4vh,18px)]"
        >
          <AppleControls portrait />
        </div>
      </div>
    </div>

    <!-- 竖屏共享固定底栏：独立于封面/歌词/队列页面之外，开关歌词与队列时按钮位置严格不变 -->
    <div
      class="pointer-events-none absolute inset-x-0 bottom-0 z-25 flex h-[var(--portrait-footer-h)] items-start px-[6.5vw] pt-2 pb-[clamp(20px,3vh,32px)]"
    >
      <AppleBarIcons class="pointer-events-auto" mode="portrait" />
    </div>
  </div>

  <!-- ================= 横屏（iPadOS 26 / 桌面） ================= -->
  <template v-else>
    <div class="landscape-root absolute inset-0" :style="landscapeVars">
      <!-- 左侧可变形封面舞台（普通方形卡片 ↔ 无歌词居中 ↔ 左上角羽化沉浸封面） -->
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
            class="size-full [&_img]:!object-cover [&_video]:!object-cover"
            @motion-ready="landscapeMotionReady = $event"
          />
          <!-- 沉浸封面左、右、下三边两级渐进模糊羽化（左侧克制、右侧紧致、底部贯通至左下角；仅顶部保持自然衔接） -->
          <template v-if="landscapeMaskActive">
            <div
              class="landscape-cover-pblur landscape-cover-pblur--tier1 pointer-events-none absolute inset-0 transition-opacity duration-600"
              :class="[
                landscapeImmersive ? 'opacity-100' : 'opacity-0',
                landscapeMotionReady ? 'landscape-cover-pblur--live' : '',
              ]"
              aria-hidden="true"
            >
              <img
                v-if="!landscapeMotionReady && landscapeBlurCoverSrc"
                :src="landscapeBlurCoverSrc"
                class="landscape-cover-pblur-img landscape-cover-pblur-img--tier1 size-full object-cover"
                decoding="async"
                alt=""
              />
            </div>
            <div
              class="landscape-cover-pblur landscape-cover-pblur--tier2 pointer-events-none absolute inset-0 transition-opacity duration-600"
              :class="[
                landscapeImmersive ? 'opacity-100' : 'opacity-0',
                landscapeMotionReady ? 'landscape-cover-pblur--live' : '',
              ]"
              aria-hidden="true"
            >
              <img
                v-if="!landscapeMotionReady && landscapeBlurCoverSrc"
                :src="landscapeBlurCoverSrc"
                class="landscape-cover-pblur-img landscape-cover-pblur-img--tier2 size-full object-cover"
                decoding="async"
                alt=""
              />
            </div>
          </template>
          <!-- 封面内部上移加深的底部暗色渐变，让纹理在进入歌名与进度条前平滑沉入深暗底色 -->
          <div
            class="landscape-cover-scrim pointer-events-none absolute inset-0 transition-opacity duration-600"
            :class="landscapeImmersive ? 'opacity-100' : 'opacity-0'"
            aria-hidden="true"
          />
        </div>
      </div>

      <!-- 左侧全屏沉浸封面底部控件区暗色遮罩（起点微下移以保留歌名行附近柔化过渡，歌手名下方至进度条沉入深暗底色） -->
      <div
        v-if="landscapeImmersive"
        class="pointer-events-none absolute left-0 bottom-0 z-[5] w-[min(51%,92vh)] h-[50%]"
        style="
          background: linear-gradient(
            to top,
            rgba(0, 0, 0, 0.64) 0%,
            rgba(0, 0, 0, 0.52) 34%,
            rgba(0, 0, 0, 0.28) 62%,
            rgba(0, 0, 0, 0.08) 82%,
            transparent 100%
          );
          mask-image: linear-gradient(to right, #000 0%, #000 82%, transparent 98%);
          -webkit-mask-image: linear-gradient(to right, #000 0%, #000 82%, transparent 98%);
        "
        aria-hidden="true"
      />

      <!-- 左侧播控栏：随沉浸状态在常规堆叠位与底缘锚定位之间平滑滑动 -->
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
      <div class="pointer-events-none absolute top-14 inset-x-0 bottom-16 z-10">
        <!-- 右上竖排工具（参照 Apple Music iPadOS 横屏布局）：上为 K 歌，下为音译/翻译 -->
        <div class="pointer-events-auto absolute top-0 right-3.5 z-20">
          <AppleLyricTools />
        </div>

        <!-- 右侧歌词（沉浸封面下接近 45:55 分栏，文本左起点前移至约 52%–53% 对齐顶部横条右端） -->
        <div
          class="group absolute inset-y-0 right-0 flex flex-col transition-[opacity,width,padding] duration-500 ease-[cubic-bezier(0.5,0,0.5,1)]"
          :class="[
            landscapeImmersive ? 'w-[50%] pl-0 pr-14' : 'w-[55%] pl-6 pr-18',
            lyricVisible ? 'pointer-events-auto opacity-100' : 'opacity-0 pointer-events-none',
          ]"
        >
          <PlayerLyric :visible="lyricVisible" :enable-blur="true" />
          <LyricActions />
        </div>

        <!-- 播放队列 -->
        <div
          class="absolute inset-y-0 right-0 py-6 flex items-center transition-[width,padding] duration-500 ease-[cubic-bezier(0.5,0,0.5,1)]"
          :class="[
            landscapeImmersive ? 'w-[48%] pl-3 pr-6' : 'w-[55%] pl-6',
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

      <!-- 底栏：左下隔空投送（扣除 SVG 左侧透明边距以严格对齐上方封面最左边缘），右下歌词 / 播放列表 -->
      <div
        class="pointer-events-none absolute bottom-5 left-[calc(var(--apple-left-inset)-6px)] right-6 z-10 h-16 flex items-center"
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
  --portrait-footer-h: clamp(68px, 10vh, 84px);
}

.portrait-cover-stage {
  --card-size: min(86vw, 46vh);
  --card-top: max(42px, calc((55vh - clamp(20px, 3vh, 34px) + 40px - var(--card-size)) / 2));
  position: absolute;
  top: var(--card-top);
  left: calc((100% - var(--card-size)) / 2);
  width: var(--card-size);
  height: var(--card-size);
  border-radius: 16px;
  box-shadow: 0 22px 54px rgba(0, 0, 0, 0.45);
  transform: scale(1);
  z-index: 10;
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
  z-index: 0;
}

.portrait-cover-mask {
  --immersive-feather: 0;
  transition: --immersive-feather 620ms cubic-bezier(0.22, 1, 0.36, 1);
}

.portrait-cover-mask[data-immersive="true"] {
  --immersive-feather: 1;
}

.portrait-cover-mask--active {
  mask-image: linear-gradient(
    to bottom,
    rgb(0 0 0 / 1) 0%,
    rgb(0 0 0 / 1) 44%,
    rgb(0 0 0 / calc(1 - 0.24 * var(--immersive-feather))) 66%,
    rgb(0 0 0 / calc(1 - 0.72 * var(--immersive-feather))) 84%,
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
  transform: translateX(0) scale(1);
  z-index: 10;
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

.landscape-cover-stage[data-immersive="true"] {
  top: 0;
  left: 0;
  width: min(49.5%, 89vh);
  height: 76%;
  border-radius: 0px;
  box-shadow: 0 0 0 rgba(0, 0, 0, 0);
  transform: translateX(0) scale(1);
  z-index: 0;
}

/* 回退过度缩放以完整保留左右两扇彩窗与顶部拱顶呼吸空间，并使主体自然下沉衔接歌名上缘 */
.landscape-cover-stage[data-immersive="true"] :deep(.player-cover-still img),
.landscape-cover-stage[data-immersive="true"] :deep(.player-cover-motion),
.landscape-cover-pblur-img {
  object-position: 50% 28%;
  transform: scale(1);
  transform-origin: 50% 50%;
  transition: transform 620ms cubic-bezier(0.22, 1, 0.36, 1);
}

/* 左、右、下三边两级渐进模糊：左侧克制（约 5%–8% vw）、右侧后移收紧（约 42%–49.5% vw）、底部微下移贯通左下角 */
.landscape-cover-pblur--tier1 {
  z-index: 4;
  mask-image:
    linear-gradient(
      to right,
      #000 0%,
      rgb(0 0 0 / 0.82) 5.5%,
      transparent 14.5%,
      transparent 84%,
      rgb(0 0 0 / 0.78) 91%,
      #000 97%
    ),
    linear-gradient(to bottom, transparent 0%, transparent 68%, rgb(0 0 0 / 0.84) 83%, #000 93%);
  mask-composite: add;
  -webkit-mask-image:
    linear-gradient(
      to right,
      #000 0%,
      rgb(0 0 0 / 0.82) 5.5%,
      transparent 14.5%,
      transparent 84%,
      rgb(0 0 0 / 0.78) 91%,
      #000 97%
    ),
    linear-gradient(to bottom, transparent 0%, transparent 68%, rgb(0 0 0 / 0.84) 83%, #000 93%);
  -webkit-mask-composite: source-over;
}

.landscape-cover-pblur--tier2 {
  z-index: 5;
  mask-image:
    linear-gradient(
      to right,
      #000 0%,
      rgb(0 0 0 / 0.86) 3.5%,
      transparent 9%,
      transparent 89%,
      rgb(0 0 0 / 0.9) 95%,
      #000 100%
    ),
    linear-gradient(to bottom, transparent 0%, transparent 77%, rgb(0 0 0 / 0.92) 90%, #000 100%);
  mask-composite: add;
  -webkit-mask-image:
    linear-gradient(
      to right,
      #000 0%,
      rgb(0 0 0 / 0.86) 3.5%,
      transparent 9%,
      transparent 89%,
      rgb(0 0 0 / 0.9) 95%,
      #000 100%
    ),
    linear-gradient(to bottom, transparent 0%, transparent 77%, rgb(0 0 0 / 0.92) 90%, #000 100%);
  -webkit-mask-composite: source-over;
}

.landscape-cover-pblur-img--tier1 {
  filter: blur(8px);
}

.landscape-cover-pblur-img--tier2 {
  filter: blur(20px);
  transform: scale(1.025);
}

/* 动态视频封面在孤立合成层内启用同轮廓渐进 backdrop-filter，避免读取后方动态背景 */
.landscape-cover-pblur--tier1.landscape-cover-pblur--live {
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}

.landscape-cover-pblur--tier2.landscape-cover-pblur--live {
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
}

.landscape-cover-scrim {
  z-index: 6;
  background: linear-gradient(
    to bottom,
    rgba(0, 0, 0, 0.12) 0%,
    transparent 16%,
    transparent 62%,
    rgba(0, 0, 0, 0.24) 76%,
    rgba(0, 0, 0, 0.56) 90%,
    rgba(0, 0, 0, 0.78) 100%
  );
}

.landscape-cover-mask {
  --immersive-feather: 0;
  isolation: isolate;
  transform: translateZ(0);
  will-change: transform;
  transition: --immersive-feather 620ms cubic-bezier(0.22, 1, 0.36, 1);
}

.landscape-cover-mask[data-immersive="true"] {
  --immersive-feather: 1;
}

.landscape-cover-mask--active {
  mask-image:
    linear-gradient(
      to right,
      rgb(0 0 0 / calc(1 - var(--immersive-feather))) 0%,
      rgb(0 0 0 / calc(1 - 0.75 * var(--immersive-feather))) 2.5%,
      rgb(0 0 0 / calc(1 - 0.28 * var(--immersive-feather))) 6.5%,
      rgb(0 0 0 / 1) 12%,
      rgb(0 0 0 / 1) 85%,
      rgb(0 0 0 / calc(1 - 0.22 * var(--immersive-feather))) 90%,
      rgb(0 0 0 / calc(1 - 0.65 * var(--immersive-feather))) 95%,
      rgb(0 0 0 / calc(1 - var(--immersive-feather))) 99.5%,
      rgb(0 0 0 / calc(1 - var(--immersive-feather))) 100%
    ),
    linear-gradient(
      to bottom,
      rgb(0 0 0 / 1) 0%,
      rgb(0 0 0 / 1) 72%,
      rgb(0 0 0 / calc(1 - 0.22 * var(--immersive-feather))) 81%,
      rgb(0 0 0 / calc(1 - 0.64 * var(--immersive-feather))) 89%,
      rgb(0 0 0 / calc(1 - 0.92 * var(--immersive-feather))) 95%,
      rgb(0 0 0 / calc(1 - var(--immersive-feather))) 100%
    );
  -webkit-mask-composite: source-in;
  mask-composite: intersect;
}

.landscape-controls-stage {
  position: absolute;
  top: calc(var(--apple-stack-top) + var(--apple-col-w) + 3.2vh);
  left: var(--apple-left-inset);
  width: var(--apple-col-w);
  isolation: isolate;
  transform: translateX(0) translateZ(0);
  will-change: transform;
  z-index: 10;
  transition:
    top 620ms cubic-bezier(0.22, 1, 0.36, 1),
    left 620ms cubic-bezier(0.22, 1, 0.36, 1),
    width 620ms cubic-bezier(0.22, 1, 0.36, 1),
    transform 500ms cubic-bezier(0.5, 0, 0.5, 1);
}

.landscape-controls-stage[data-solo="true"] {
  transform: translateX(var(--apple-solo-shift));
}

.landscape-controls-stage[data-immersive="true"] {
  top: calc(100vh - clamp(84px, 10.5vh, 112px) - var(--apple-controls-h));
  transform: translateX(0);
}

[data-reduced-motion="true"] {
  transition: none !important;
}

:deep(.s-button) {
  border-radius: 0 !important;
  background: transparent !important;
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
  box-shadow: none !important;
}
</style>
