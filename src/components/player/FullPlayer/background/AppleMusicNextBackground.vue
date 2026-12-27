<script setup lang="ts">
import {
  createAppleMusicNext,
  resolveAppleMusicNextScene,
  type AppleMusicNextInstance,
  type AppleMusicNextParams,
  type AppleMusicNextScene,
  type AppleMusicNextStyle,
  type AppleMusicNextDetailLevel,
} from "@/modules/apple-music-next";
import { createHostAudioSource } from "@/modules/apple-music-next/host-audio";
import { acquireFft, releaseFft } from "@/services/fftCapture";

const props = defineProps<{
  album: string;
  visible: boolean;
  playing: boolean;
  audioPlaying: boolean;
  fps: number;
  renderScale: number;
  flowSpeed: number;
  beatEnabled: boolean;
  beatSensitivity: number;
  beatIntensity: number;
  beatSmoothing: number;
  blurStrength: number;
  saturationScale: number;
  scrimStrength: number;
  warpStrength: number;
  colorGradingStrength: number;
  detailLevel: AppleMusicNextDetailLevel;
  styleMode: AppleMusicNextStyle;
  hasLyric: boolean;
  immersive: boolean;
  freezeOnPause: boolean;
  crossfadeDuration: number;
}>();

const wrapper = ref<HTMLDivElement | null>(null);
let renderer: AppleMusicNextInstance | null = null;
let resizeObserver: ResizeObserver | null = null;
let fftAcquired = false;
const landscape = ref(window.innerWidth > window.innerHeight);

/**
 * 按需持有 Rust FFT 推送：Next 背景激活时其余背景组件不挂载，
 * 主动通过引用计数申请 FFT 频谱，确保节拍缩放与色流响应实时生效
 */
const syncFftCapture = (): void => {
  const needsFft =
    Boolean(renderer) && props.beatEnabled && props.visible && props.playing && props.audioPlaying;
  if (needsFft && !fftAcquired) {
    acquireFft();
    fftAcquired = true;
  } else if (!needsFft && fftAcquired) {
    releaseFft();
    fftAcquired = false;
  }
};

const updateOrientation = (): void => {
  const el = wrapper.value;
  if (el && el.clientWidth > 0 && el.clientHeight > 0) {
    landscape.value = el.clientWidth > el.clientHeight;
  } else {
    landscape.value = window.innerWidth > window.innerHeight;
  }
};

/**
 * 四状态场景映射：
 * 横屏“沉浸封面”是左侧动态封面羽化 + 右侧歌词分栏（如 Duo 参考），歌词仍在显示时原生处于
 * isBehindLyrics（landscapeLyrics，sat 2.4 / blur 120），不能因左侧封面沉浸误切到纯封面态；
 * 仅当横屏无歌词（hasLyric=false）时才进入 landscapeArtwork。竖屏保持原映射。
 */
const currentScene = computed<AppleMusicNextScene>(() =>
  resolveAppleMusicNextScene(
    props.hasLyric,
    landscape.value ? false : props.immersive,
    landscape.value,
  ),
);

/**
 * 渲染器内部保持固件原生链路（0.5/0.35 黑遮罩、0.1 白遮罩、32³ LUT、原生饱和矩阵）不做二次改色；
 * Apple Music App 的 UI 可读性暗化属于宿主层，按场景用纯 CSS 渐变叠加（零额外 GL pass）：
 * - 竖屏歌词（Cruel World）：0.24→0.38；竖屏沉浸封面：0.34→0.50；
 * - 普通横屏歌词（Ready Yet）：原生纯管线已接近实机，不额外叠黑；
 * - 横屏沉浸封面+歌词（Cruel Summer / Duo）：左轻右重 0.06→0.24(55%)→0.66，右侧贴近原生深暗且浅色封面不发灰；
 * - 横屏无歌词真沉浸纯封面：0.04→0.28；非沉浸横屏封面：0.04→0.20。
 */
const artworkScrimStyle = computed(() => {
  const scene = currentScene.value;
  const opacity = Math.min(1, Math.max(0, props.scrimStrength));
  let background = "";
  if (scene === "landscapeLyrics") {
    if (!props.immersive) return null;
    // 横屏沉浸封面+歌词：右半屏自 x=42% 起平滑压暗消除 x=44%–75% 独立亮斑与右下半浊雾，
    // 底部与左右底角叠压为醇厚深邃底色（暖色封面呈深咖啡/暗琥珀棕、冷色封面保原色深调），
    // 双层叠加在底角收敛至 ~0.78–0.82，衬托中轴暖金反射光柱且不发死黑
    background = [
      "linear-gradient(180deg, rgba(12, 8, 6, 0.02) 0%, rgba(12, 8, 6, 0.06) 48%, rgba(12, 8, 6, 0.34) 68%, rgba(12, 8, 6, 0.58) 84%, rgba(12, 8, 6, 0.68) 100%)",
      "linear-gradient(90deg, rgba(12, 8, 6, 0.04) 0%, rgba(12, 8, 6, 0.10) 38%, rgba(12, 8, 6, 0.36) 50%, rgba(12, 8, 6, 0.54) 72%, rgba(12, 8, 6, 0.64) 100%)",
    ].join(", ");
  } else if (scene === "portraitLyrics") {
    background = "linear-gradient(180deg, rgba(6, 10, 18, 0.24) 0%, rgba(6, 10, 18, 0.38) 100%)";
  } else if (scene === "portraitArtwork") {
    background = "linear-gradient(180deg, rgba(6, 10, 18, 0.34) 0%, rgba(6, 10, 18, 0.50) 100%)";
  } else if (props.immersive) {
    background = "linear-gradient(90deg, rgba(10, 10, 14, 0.04) 0%, rgba(10, 10, 14, 0.28) 100%)";
  } else {
    background = "linear-gradient(90deg, rgba(10, 8, 14, 0.04) 0%, rgba(10, 8, 14, 0.20) 100%)";
  }
  return { background, opacity: String(opacity) };
});

const buildParams = (): Partial<AppleMusicNextParams> => ({
  scene: currentScene.value,
  style: props.styleMode,
  flowSpeed: props.flowSpeed,
  beatEnabled: props.beatEnabled,
  beatSensitivity: props.beatSensitivity,
  beatIntensity: props.beatIntensity,
  beatSmoothing: props.beatSmoothing,
  blurStrength: props.blurStrength,
  saturationScale: props.saturationScale,
  scrimStrength: props.scrimStrength,
  warpStrength: props.warpStrength,
  colorGradingStrength: props.colorGradingStrength,
  detailLevel: props.detailLevel,
  fps: props.fps,
  renderScale: props.renderScale,
  crossfadeDuration: props.crossfadeDuration,
  paused: !props.playing && props.freezeOnPause,
  visible: props.visible,
  darkMode: true,
  reducedMotion: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
});

watch(currentScene, (scene) => {
  renderer?.setScene(scene);
});

watch(buildParams, () => {
  renderer?.updateParams(buildParams());
  renderer?.setPlaying(props.playing || !props.freezeOnPause, props.audioPlaying);
  syncFftCapture();
});

watch(() => [props.visible, props.playing, props.audioPlaying, props.beatEnabled], syncFftCapture);

watch(
  () => props.album,
  (url) => {
    renderer?.setCover(url, true);
  },
);

watch(
  () => props.playing,
  (playing) => {
    renderer?.setPlaying(playing || !props.freezeOnPause, props.audioPlaying);
  },
);

watch(
  () => props.audioPlaying,
  (audioPlaying) => {
    renderer?.setPlaying(props.playing || !props.freezeOnPause, audioPlaying);
  },
);

onMounted(() => {
  if (!wrapper.value) return;
  updateOrientation();
  renderer = createAppleMusicNext(wrapper.value, {
    params: buildParams(),
    audioSource: createHostAudioSource(),
  });
  renderer.setCover(props.album, false);
  renderer.setPlaying(props.playing || !props.freezeOnPause, props.audioPlaying);
  syncFftCapture();
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      updateOrientation();
      renderer?.resize();
    });
    resizeObserver.observe(wrapper.value);
  }
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (fftAcquired) {
    releaseFft();
    fftAcquired = false;
  }
  renderer?.dispose();
  renderer = null;
});
</script>

<template>
  <div class="pointer-events-none absolute inset-0 overflow-hidden">
    <div ref="wrapper" class="absolute inset-0" />
    <div v-if="artworkScrimStyle" class="absolute inset-0" :style="artworkScrimStyle" />
  </div>
</template>
