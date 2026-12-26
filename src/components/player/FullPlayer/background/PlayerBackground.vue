<script setup lang="ts">
import type { TitaniumRendererOptions } from "@applemusic-like-lyrics/core";
import type { BackgroundVariant } from "@/modules/apple-music-background";
import { useSettingsStore } from "@/stores/settings";
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import DEFAULT_COVER from "@/assets/images/song.jpg";

/** 流体渲染器与 Apple Music 背景按需加载 */
const BackgroundRender = defineAsyncComponent(() => import("./BackgroundRender.vue"));
const AppleMusicBackground = defineAsyncComponent(() => import("./AppleMusicBackground.vue"));

const props = defineProps<{
  /** 保持背景到面板退出动画结束 */
  visible: boolean;
  /** 允许初始化流体渲染器 */
  active: boolean;
}>();

const media = useMediaStore();
const settings = useSettingsStore();
const status = useStatusStore();

const bgType = computed(() => settings.player.playerBgType as string);

/** Titanium 渲染器选项，由设置面板驱动 */
const titaniumOptions = computed<Partial<TitaniumRendererOptions>>(() => ({
  paletteAlgorithm: settings.player.playerBgTitaniumPaletteAlgorithm,
  grain: settings.player.playerBgTitaniumGrain,
  sparkle: settings.player.playerBgTitaniumSparkle,
  sheen: settings.player.playerBgTitaniumSheen,
  metalness: settings.player.playerBgTitaniumMetalness,
  crestShiftMs: settings.player.playerBgTitaniumCrestShiftMs,
  dithering: settings.player.playerBgTitaniumDithering,
}));
const isAppleBg = computed(
  () =>
    bgType.value === "apple-music-classic" ||
    bgType.value === "apple-music-modern" ||
    bgType.value === "apple-music-reverse" ||
    bgType.value === "apple-music-web",
);

/** 将播放器背景类型映射为 AppleMusicBackground 渲染变体 */
const appleBgVariant = computed<BackgroundVariant>(() => {
  if (bgType.value === "apple-music-classic") return "classic";
  return "device-modern";
});

/** 判断横屏是否处于沉浸封面形态（匹配 iPhone Duo 色调档） */
const isImmersiveLandscape = computed(
  () =>
    settings.player.layout === "fullCover" ||
    (settings.player.layout === "apple" &&
      (settings.player.landscapeImmersiveCover === "always" || !status.showLyric)),
);

/** 当前自动混音/交叉淡入对应的背景切歌时长（毫秒） */
const coverTransitionMs = computed(() =>
  status.transitioning && status.transitionMode !== "gapless" ? 2600 : 0,
);

const fluidReady = ref(false);
const showBlurPreview = ref(true);

let previewHideTimer: ReturnType<typeof setTimeout> | undefined;

watch([() => props.active, bgType, () => settings.player.playerBgRenderer], () => {
  clearTimeout(previewHideTimer);
  fluidReady.value = false;
  showBlurPreview.value = true;
});

watch(fluidReady, (ready) => {
  clearTimeout(previewHideTimer);
  if (!ready) return;
  previewHideTimer = setTimeout(() => {
    if (fluidReady.value) showBlurPreview.value = false;
  }, 360);
});

/** 淡入结束后隐藏预览，避免长期叠加两套背景合成层 */
const onFluidTransitionEnd = (event: TransitionEvent): void => {
  if (
    event.target === event.currentTarget &&
    event.propertyName === "opacity" &&
    fluidReady.value
  ) {
    showBlurPreview.value = false;
  }
};

// 流体背景播放态
const bgPlaying = computed(() => {
  if (!status.isPlayerExpanded) return false;
  if (!status.isPlaying && settings.player.playerBgFreezeOnPause) return false;
  return true;
});

// 模糊模式：双缓冲层，切歌时交叉淡入淡出
const initialCover = media.track?.cover || DEFAULT_COVER;
const blurLayers = reactive([
  { src: initialCover, active: true },
  { src: "", active: false },
]);
let currentLayerIndex = 0;
let preloadImg: HTMLImageElement | null = null;
let switchToken = 0;

watch(
  [() => media.track?.cover, () => status.isPlayerExpanded, bgType],
  ([newCover, expanded, currentBgType]) => {
    if (currentBgType !== "blur" && currentBgType !== "animation") return;
    const targetCover = newCover || DEFAULT_COVER;
    // 相同不切换
    if (blurLayers[currentLayerIndex].src === targetCover) return;
    const token = ++switchToken;

    if (preloadImg) {
      preloadImg.src = "";
      preloadImg = null;
    }
    const nextIndex = currentLayerIndex === 0 ? 1 : 0;
    const switchLayer = (src: string) => {
      if (token !== switchToken) return;
      preloadImg = null;
      // 收起时直接替换当前图层，避免下次展开残留旧封面
      if (!expanded) {
        blurLayers[currentLayerIndex].src = src;
        return;
      }
      blurLayers[nextIndex].src = src;
      nextTick(() => {
        if (token !== switchToken) return;
        requestAnimationFrame(() => {
          if (token !== switchToken) return;
          blurLayers[nextIndex].active = true;
          blurLayers[currentLayerIndex].active = false;
          currentLayerIndex = nextIndex;
        });
      });
    };
    const img = new Image();
    preloadImg = img;
    img.src = targetCover;
    img
      .decode()
      .then(() => switchLayer(targetCover))
      .catch(() => switchLayer(DEFAULT_COVER));
  },
);

onBeforeUnmount(() => {
  clearTimeout(previewHideTimer);
  switchToken++;
  if (preloadImg) {
    preloadImg.src = "";
    preloadImg = null;
  }
  blurLayers[0].src = "";
  blurLayers[1].src = "";
});
</script>

<template>
  <!-- 底层不透明封面基色托底（所有背景模式常驻 -z-20，避免 Windows 展开/收起过渡期间动态画布未挂载时背景完全透明闪烁） -->
  <div class="absolute inset-0 overflow-hidden -z-20 bg-solid-wrap">
    <div class="color bg-cover-base" />
  </div>
  <!-- 模糊模式或流体渲染就绪前用缩略图铺底（Apple Music 模式直出 Canvas，不用模糊遮挡） -->
  <div
    v-if="(bgType === 'blur' || bgType === 'animation') && props.visible"
    v-show="bgType === 'blur' || showBlurPreview"
    class="absolute inset-0 overflow-hidden -z-1 bg-blur-wrap"
  >
    <img
      v-for="(layer, index) in blurLayers"
      :key="index"
      :src="layer.src"
      :class="['bg-img', { active: layer.active }]"
      decoding="async"
      alt=""
    />
  </div>
  <!-- Apple Music / 经典动态背景：直接渲染 WebGL2 画布并支持双向呼吸跳动 -->
  <Transition name="bg-fade">
    <div
      v-if="isAppleBg && props.active"
      class="bg-apple-wrap pointer-events-none absolute inset-0 overflow-hidden -z-10"
    >
      <AppleMusicBackground
        :key="appleBgVariant"
        :variant="appleBgVariant"
        :album="media.track?.cover || DEFAULT_COVER"
        :visible="status.isPlayerExpanded && props.visible"
        :playing="bgPlaying"
        :audio-playing="status.isPlaying"
        :fps="settings.player.playerBgFps"
        :flow-speed="settings.player.playerBgFlowSpeed"
        :render-scale="settings.player.playerBgRenderScale"
        :has-lyric="status.showLyric && media.parsedLyric.length > 0"
        :lyric-index="media.lyricIndex"
        :enable-beat="settings.player.playerBgBeat"
        :immersive="isImmersiveLandscape"
        :vibration-frequency="settings.player.playerBgVibrationFrequency"
        :blur-strength="settings.player.playerBgBlurStrength"
        :color-extraction="settings.player.playerBgColorExtraction"
        :saturation-scale="settings.player.playerBgSaturationScale"
        :transition-duration-ms="coverTransitionMs"
      />
    </div>
  </Transition>
  <!-- 流体背景 -->
  <div
    v-if="bgType === 'animation' && props.active"
    class="absolute inset-0 overflow-hidden -z-1 bg-fluid-wrap"
    :class="{ ready: fluidReady }"
    @transitionend="onFluidTransitionEnd"
  >
    <BackgroundRender
      :album="media.track?.cover || DEFAULT_COVER"
      :playing="bgPlaying"
      :fps="settings.player.playerBgFps"
      :flow-speed="settings.player.playerBgFlowSpeed"
      :render-scale="settings.player.playerBgRenderScale"
      :has-lyric="media.parsedLyric.length > 0"
      :enable-beat="settings.player.playerBgBeat"
      :render-engine="settings.player.playerBgRenderer"
      :titanium-options="titaniumOptions"
      @ready="fluidReady = true"
    />
  </div>
</template>

<style scoped>
/* 纯色模式 */
.bg-solid-wrap {
  z-index: -20;
  background-color: rgb(20, 20, 28);
}

.bg-solid-wrap .color {
  width: 100%;
  height: 100%;
  transition: background-color 0.5s ease;
}

.bg-solid-wrap::after {
  content: "";
  position: absolute;
  inset: 0;
  background-color: rgba(0, 0, 0, 0.5);
}

/* 模糊模式 */
.bg-blur-wrap {
  display: flex;
  align-items: center;
  justify-content: center;
}

.bg-blur-wrap::after {
  content: "";
  position: absolute;
  inset: 0;
  background-color: rgba(0, 0, 0, 0.5);
  z-index: 1;
}

.bg-blur-wrap .bg-img {
  position: absolute;
  width: 100%;
  height: 100%;
  object-fit: cover;
  transform: scale(1.5);
  filter: blur(45px) saturate(1.2);
  opacity: 0;
  transition: opacity 0.5s ease-in-out;
}

.bg-blur-wrap .bg-img.active {
  opacity: 1;
}

/* 纹理就绪后再显露流体画面 */
.bg-fluid-wrap {
  opacity: 0;
  transition: opacity 0.3s ease;
}

.bg-fluid-wrap.ready {
  opacity: 1;
}

/* 仅真实外围帧已绘制时退出图片层，暂停保留，失效自动回退。 */
:global(.player-panel:has(.full-cover [data-motion-cover-ambient-ready]) .bg-blur-wrap),
:global(.player-panel:has(.full-cover [data-motion-cover-ambient-ready]) .bg-fluid-wrap) {
  visibility: hidden;
}
</style>
