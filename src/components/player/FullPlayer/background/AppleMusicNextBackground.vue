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
const landscape = ref(window.innerWidth > window.innerHeight);

const updateOrientation = (): void => {
  const el = wrapper.value;
  if (el && el.clientWidth > 0 && el.clientHeight > 0) {
    landscape.value = el.clientWidth > el.clientHeight;
  } else {
    landscape.value = window.innerWidth > window.innerHeight;
  }
};

/** 四状态场景映射：沉浸封面在横竖屏均生效，有歌词且非沉浸才进入歌词页 */
const currentScene = computed<AppleMusicNextScene>(() =>
  resolveAppleMusicNextScene(props.hasLyric, props.immersive, landscape.value),
);

/**
 * 渲染器内部保持固件原生链路（0.5/0.35 黑遮罩、0.1 白遮罩、32³ LUT、原生饱和矩阵）不做二次改色；
 * Apple Music App 的 UI 可读性暗化放在宿主纯 CSS 层（零额外 GL pass）：
 * - 竖屏歌词：0.24→0.38 竖向压暗；
 * - 横屏歌词：原生管线亮度已与实机一致，不额外压黑；
 * - 横屏沉浸封面：左清右暗 0.08→0.58，保持紧邻封面暖亮、远右侧渐暗的光影方向；
 * - 竖屏沉浸封面：0.34→0.50 上轻下重；非沉浸横屏封面用轻度 0.04→0.20。
 */
const artworkScrimStyle = computed(() => {
  const scene = currentScene.value;
  const opacity = Math.min(1, Math.max(0, props.scrimStrength));
  if (scene === "landscapeLyrics") return null;
  let background = "";
  if (scene === "portraitLyrics") {
    background = "linear-gradient(180deg, rgba(6, 10, 18, 0.24) 0%, rgba(6, 10, 18, 0.38) 100%)";
  } else if (scene === "portraitArtwork") {
    background = "linear-gradient(180deg, rgba(6, 10, 18, 0.34) 0%, rgba(6, 10, 18, 0.50) 100%)";
  } else if (props.immersive) {
    background = "linear-gradient(90deg, rgba(10, 10, 14, 0.08) 0%, rgba(10, 10, 14, 0.58) 100%)";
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
});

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
