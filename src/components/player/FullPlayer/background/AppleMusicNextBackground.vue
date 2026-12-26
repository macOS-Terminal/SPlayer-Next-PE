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

/** 封面态暗化补偿：横屏沉浸左侧承托亮光晕、右侧及右上远端向深暗平滑收束；横屏非沉浸中等压暗；竖屏沉浸上轻下重 */
const artworkScrimStyle = computed(() => {
  const scene = currentScene.value;
  if (scene === "portraitLyrics" || scene === "landscapeLyrics") return null;
  const opacity = Math.min(1, Math.max(0, props.scrimStrength));
  let background =
    "linear-gradient(90deg, rgba(10, 12, 16, 0.68) 0%, rgba(10, 12, 16, 0.64) 46%, rgba(12, 14, 18, 0.76) 68%, rgba(12, 14, 18, 0.84) 100%)";
  if (scene === "portraitArtwork") {
    background =
      "linear-gradient(180deg, rgba(10, 12, 16, 0.34) 0%, rgba(10, 12, 16, 0.22) 35%, rgba(8, 10, 14, 0.78) 100%)";
  } else if (!props.immersive) {
    background = "linear-gradient(180deg, rgba(12, 14, 18, 0.42) 0%, rgba(12, 14, 18, 0.50) 100%)";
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
