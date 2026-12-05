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
  fps: number;
  flowSpeed: number;
  renderScale: number;
  enableBeat: boolean;
}>();
const wrapper = ref<HTMLDivElement>();
const pageVisible = useDocumentVisibility();
const renderFailed = ref(false);
let renderer: AppleMusicBackground | undefined;
let fftAcquired = false;
let pulse = 0;
let previousFft: ReturnType<typeof getFftFrame> | undefined;

/**
 * 在背景渲染的单次 RAF 周期内按需采样 FFT 低频能量，零额外定时器开销
 * @returns 当前低频呼吸缩放倍率
 */
const sampleBeatScale = (): number => {
  const fft = getFftFrame();
  if (fft && fft !== previousFft) {
    previousFft = fft;
    const next = getBassPulse(fft);
    pulse += (next - pulse) * (next > pulse ? 0.45 : 0.14);
  }
  return 1 + 0.36 * pulse * pulse;
};

/** 同步可见性与 FFT 所有权，冻结/隐藏不保留额外高频循环 */
function syncState(): void {
  const visible = props.visible && pageVisible.value === "visible";
  const needsFft =
    Boolean(renderer) &&
    !renderFailed.value &&
    visible &&
    props.playing &&
    props.audioPlaying &&
    props.enableBeat;
  if (needsFft) {
    if (!fftAcquired) {
      acquireFft();
      fftAcquired = true;
    }
    renderer?.setBeatProvider(sampleBeatScale);
  } else {
    renderer?.setBeatProvider(null);
    if (fftAcquired) {
      releaseFft();
      fftAcquired = false;
    }
    pulse = 0;
    previousFft = undefined;
  }
  renderer?.update({
    visible,
    playing: props.playing,
    hasLyrics: props.hasLyric,
    fps: props.fps,
    flowSpeed: props.flowSpeed,
    renderScale: props.renderScale,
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
    void renderer?.setAlbum(album);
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
    aria-hidden="true"
  />
</template>
