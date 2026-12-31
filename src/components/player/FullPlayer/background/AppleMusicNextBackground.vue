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
 * 固件逆向真值：原生管线仅 0.5 黑 scrim + 0.1 白 scrim + 32³ 固件 LUT，已保留封面固有明暗层次
 * 实机同封面同场景标定：前景封面亮度与原生一致（119.9 vs 120.4），差异全部来自宿主 UI 可读性暗化
 * 横屏沉浸的唯一入口在本组件：二维纯 CSS 渐变（水平护右侧歌词 + 垂直护底部控件），零额外 GL pass
 *
 * 按封面平均亮度平缓自适应（实机暗封面右半 ~34、浅白封面右半 ~84）：
 * - 深暗/中暗封面（L<=95）：满浓度 k=1.0
 * - 浅白封面（L>=210）：k=0.45，避免浅色封面过亮发白
 * - 跨域取色与代理均失败时取折中 k=0.72，避免浅色封面失去护字暗化
 */
const MAX_LUMINANCE_CACHE = 64;
const COVER_LUMINANCE_CACHE = new Map<string, number>();
const coverLuminance = ref<number | null>(null);

/**
 * 写入有界封面亮度缓存，超出容量时按 FIFO 淘汰最早条目
 * @param src - 封面地址
 * @param lum - 采样得到的感知平均亮度（0~255）
 */
const cacheCoverLuminance = (src: string, lum: number): void => {
  COVER_LUMINANCE_CACHE.set(src, lum);
  if (COVER_LUMINANCE_CACHE.size > MAX_LUMINANCE_CACHE) {
    const oldest = COVER_LUMINANCE_CACHE.keys().next().value;
    if (oldest !== undefined) COVER_LUMINANCE_CACHE.delete(oldest);
  }
};

/**
 * 通过 32×32 离屏画布采样当前封面的平均感知亮度（ITU-R BT.709）
 * @param src - 封面缩略图地址
 * @returns 平均亮度（0~255），跨域或加载失败时返回 null
 */
const readCoverLuminance = (src: string): Promise<number | null> => {
  if (typeof Image === "undefined" || typeof document === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    let img: HTMLImageElement;
    try {
      img = new Image();
    } catch {
      return resolve(null);
    }
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 32;
        canvas.height = 32;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) return resolve(null);
        ctx.drawImage(img, 0, 0, 32, 32);
        const data = ctx.getImageData(0, 0, 32, 32).data;
        let sum = 0;
        let count = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 16) continue;
          sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
          count++;
        }
        canvas.width = 0;
        canvas.height = 0;
        resolve(count > 0 ? sum / count : null);
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
};

/** 已通过主进程代理取字节的封面地址，避免重复请求 */
let proxiedCoverUrl = "";

/**
 * 渲染层 fetch(mode:"cors") 与 crossOrigin 图片对无 CORS 响应头的封面源会失败，
 * 导致 WebGL 背景一直停在 0x8e8e93 灰占位符，而前景 PlayerCover 正常显示封面，形成左亮右暗灰
 * 此时由主进程无 CORS 限制地读取封面字节并转成同源 data URL，再交给 WebGL 与亮度采样
 * @param error - 渲染器抛出的错误对象
 */
const resolveCoverViaHost = async (error?: Error): Promise<void> => {
  const src = props.album;
  if (!src || src === proxiedCoverUrl || src.startsWith("data:") || src.startsWith("blob:")) return;
  if (error && !/封面/.test(error.message)) return;
  const fetchDataUrl = window.api?.albumCovers?.fetchDataUrl;
  if (!fetchDataUrl) return;
  proxiedCoverUrl = src;
  const dataUrl = await fetchDataUrl(src);
  if (!dataUrl || props.album !== src || !renderer) return;
  renderer.setCover(dataUrl, true);
  const lum = await readCoverLuminance(dataUrl);
  if (lum !== null && props.album === src) {
    cacheCoverLuminance(src, lum);
    coverLuminance.value = lum;
  }
};

watch(
  () => props.album,
  async (src) => {
    proxiedCoverUrl = "";
    if (!src) {
      coverLuminance.value = null;
      return;
    }
    let lum = COVER_LUMINANCE_CACHE.get(src);
    if (lum === undefined) {
      lum = (await readCoverLuminance(src)) ?? undefined;
      if (lum !== undefined) cacheCoverLuminance(src, lum);
    }
    if (props.album === src) coverLuminance.value = lum ?? null;
    // 若 crossOrigin 取色失败，尝试主进程代理后再采样一次，保证亮度自适应准确
    if (lum === undefined && props.album === src) {
      const dataUrl = await window.api?.albumCovers?.fetchDataUrl?.(src);
      if (dataUrl && props.album === src) {
        const proxiedLum = await readCoverLuminance(dataUrl);
        if (proxiedLum !== null) {
          cacheCoverLuminance(src, proxiedLum);
          coverLuminance.value = proxiedLum;
        }
      }
    }
  },
  { immediate: true },
);

const immersiveScrimFactor = computed(() => {
  const lum = coverLuminance.value;
  if (lum === null) return 0.72;
  const t = Math.min(1, Math.max(0, (lum - 95) / 115));
  return Math.max(0.45, 1 - 0.55 * t);
});

const artworkScrimStyle = computed(() => {
  const scene = currentScene.value;
  const opacity = Math.min(1, Math.max(0, props.scrimStrength));
  let background = "";
  if (scene === "landscapeLyrics") {
    if (!props.immersive) return null;
    // 横屏沉浸封面+歌词：唯一一层二维可读性暗化（水平护歌词 + 垂直护底部控件），按封面亮度自适应
    const k = immersiveScrimFactor.value;
    background = `linear-gradient(90deg, rgba(10, 10, 14, ${(0.02 * k).toFixed(4)}) 0%, rgba(10, 10, 14, ${(0.48 * k).toFixed(4)}) 100%), linear-gradient(180deg, rgba(10, 10, 14, 0) 15%, rgba(10, 10, 14, ${(0.62 * k).toFixed(4)}) 100%)`;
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
    proxiedCoverUrl = "";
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
    onError: (error) => {
      void resolveCoverViaHost(error);
    },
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
