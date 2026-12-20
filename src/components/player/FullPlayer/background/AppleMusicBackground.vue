<script setup lang="ts">
import { AppleMusicBackground, type BackgroundVariant } from "@/modules/apple-music-background";
import { getFftFrame } from "@/services/playback";
import { acquireFft, releaseFft } from "@/services/fftCapture";
import { getBassPulse } from "@/services/audioFeatures";

const props = defineProps<{
  album: string;
  variant: BackgroundVariant;
  visible: boolean;
  playing: boolean;
  audioPlaying: boolean;
  hasLyric: boolean;
  /** 当前激活歌词行索引，切换时触发 AMLL 背景跳动脉冲 */
  lyricIndex?: number;
  fps: number;
  flowSpeed: number;
  renderScale: number;
  enableBeat: boolean;
  /** 是否处于横屏沉浸封面形态 */
  immersive?: boolean;
  /** 色调档位显式指定（auto 时歌词态用竖屏档、沉浸或纯封面用沉浸档） */
  tonePreset?: "auto" | "portrait" | "landscape" | "immersive";
  /** 节拍振动频率倍率 */
  vibrationFrequency?: number;
  /** 模糊强度倍率 */
  blurStrength?: number;
  /** 封面 3D ArtworkLUT 取色强度 */
  colorExtraction?: number;
  /** 饱和度外插倍率 */
  saturationScale?: number;
  /** 自动混音或交叉淡入过渡时长（毫秒，0 表示使用默认 800ms） */
  transitionDurationMs?: number;
}>();
const wrapper = ref<HTMLDivElement>();
const pageVisible = useDocumentVisibility();
const renderFailed = ref(false);
let renderer: AppleMusicBackground | undefined;
let fftAcquired = false;
let previousFft: ReturnType<typeof getFftFrame> | undefined;
let latestBass = 0;

/**
 * 在背景渲染的单次 RAF 周期内按需采样 FFT 低频能量（20Hz–180Hz 归一化能量 0~1），零额外定时器与响应式写入
 * @returns 当前低频鼓点能量（0~1）
 */
const sampleRawBass = (): number => {
  const fft = getFftFrame();
  if (fft && fft !== previousFft) {
    previousFft = fft;
    latestBass = getBassPulse(fft);
  }
  return latestBass;
};

/** 同步可见性与 FFT 所有权，仅在开启节拍响应且播放可见时持有 FFT 采集 */
function syncState(): void {
  const visible = props.visible && pageVisible.value === "visible";
  const needsFft =
    Boolean(renderer) &&
    !renderFailed.value &&
    props.enableBeat &&
    visible &&
    props.playing &&
    props.audioPlaying;
  if (needsFft) {
    if (!fftAcquired) {
      acquireFft();
      fftAcquired = true;
    }
    renderer?.setBeatProvider(sampleRawBass);
  } else {
    renderer?.setBeatProvider(null);
    if (fftAcquired) {
      releaseFft();
      fftAcquired = false;
    }
    latestBass = 0;
    previousFft = undefined;
  }
  renderer?.update({
    visible,
    playing: props.playing,
    hasLyrics: props.hasLyric,
    fps: props.fps > 0 ? props.fps : 60,
    flowSpeed: props.flowSpeed,
    renderScale: props.renderScale,
    immersive: props.immersive,
    tonePreset: props.tonePreset,
    vibrationFrequency: props.vibrationFrequency,
    blurStrength: props.blurStrength,
    colorExtraction: props.colorExtraction,
    saturationScale: props.saturationScale,
    // 全屏播放器使用白色歌词与暗色材质，不跟随设置页面的明暗主题
    light: false,
  });
}

onMounted(() => {
  if (!wrapper.value) return;
  renderer = new AppleMusicBackground(wrapper.value, props.variant, (error) => {
    renderFailed.value = true;
    console.warn("[AppleMusicBackground]", error);
  });
  syncState();
  void renderer.setAlbum(props.album);
});
watch(
  () => props.album,
  (album) => {
    if (props.transitionDurationMs && props.transitionDurationMs > 0) {
      renderer?.startCoverTransition(props.transitionDurationMs);
    }
    void renderer?.setAlbum(album);
  },
);
watch(
  () => props.lyricIndex,
  (nextIndex, prevIndex) => {
    if (
      nextIndex === undefined ||
      nextIndex < 0 ||
      nextIndex === prevIndex ||
      !props.enableBeat ||
      !props.playing ||
      !props.audioPlaying ||
      !props.visible ||
      pageVisible.value !== "visible"
    ) {
      return;
    }
    renderer?.pulse(0.68);
  },
);
watch(
  () => [
    props.visible,
    props.playing,
    props.audioPlaying,
    props.hasLyric,
    props.fps,
    props.flowSpeed,
    props.renderScale,
    props.enableBeat,
    props.immersive,
    props.tonePreset,
    props.vibrationFrequency,
    props.blurStrength,
    props.colorExtraction,
    props.saturationScale,
    pageVisible.value,
    renderFailed.value,
  ],
  syncState,
);
onBeforeUnmount(() => {
  renderer?.setBeatProvider(null);
  if (fftAcquired) releaseFft();
  fftAcquired = false;
  renderer?.dispose();
  renderer = undefined;
});
</script>

<template>
  <div
    ref="wrapper"
    class="absolute inset-0 overflow-hidden pointer-events-none"
    style="contain: strict; will-change: transform; transform: translateZ(0)"
    aria-hidden="true"
  />
</template>
