import type { MaybeRefOrGetter } from "vue";

/** 有界封面底区采样缓存上限，防止模块级 Map 随切歌无限增长 */
const MAX_LUMINANCE_CACHE = 32;
/** 采样离屏画布尺寸（仅 24px 复用，切歌一次性计算） */
const SAMPLE_SIZE = 24;
/** 默认回退底区亮度（常规暗/中饱和度封面） */
const DEFAULT_LUMINANCE = 0.3;
/** 默认回退暗调色相（深暖暗棕） */
const DEFAULT_DARK_TINT_RGB = "18, 12, 10";

interface CoverToneSample {
  luminance: number;
  darkTintRgb: string;
}

const sampleCache = new Map<string, CoverToneSample>();
let sampleCanvas: HTMLCanvasElement | null = null;
let sampleCtx: CanvasRenderingContext2D | null = null;

/**
 * 写入有界 LRU 封面色调采样缓存
 * @param src - 封面地址
 * @param sample - 底区亮度与派生暗调 RGB
 */
const cacheSample = (src: string, sample: CoverToneSample): void => {
  if (sampleCache.has(src)) sampleCache.delete(src);
  sampleCache.set(src, sample);
  if (sampleCache.size > MAX_LUMINANCE_CACHE) {
    const oldest = sampleCache.keys().next().value;
    if (oldest) sampleCache.delete(oldest);
  }
};

/**
 * 将封面平均色相提纯并压暗为深邃通透的暗场基底色（如粉蓝封面派生深玫瑰紫，暖金封面派生深暗咖啡），
 * 避免右半屏与底部托底退化成死灰或脏黑
 * @param avgR - 平均红色通道（0~255）
 * @param avgG - 平均绿色通道（0~255）
 * @param avgB - 平均蓝色通道（0~255）
 * @returns CSS `r, g, b` 字符串
 */
const deriveDarkTintRgb = (avgR: number, avgG: number, avgB: number): string => {
  const mean = (avgR + avgG + avgB) / 3;
  // 温和提纯色相后压至目标深暗明度区间（峰值 ~34），保留原封面氛围不发灰
  const satBoost = 1.35;
  const sr = Math.max(0, mean + (avgR - mean) * satBoost);
  const sg = Math.max(0, mean + (avgG - mean) * satBoost);
  const sb = Math.max(0, mean + (avgB - mean) * satBoost);
  const peak = Math.max(sr, sg, sb, 1);
  const targetPeak = 34;
  const scale = targetPeak / peak;
  const r = Math.min(44, Math.max(8, Math.round(sr * scale)));
  const g = Math.min(44, Math.max(6, Math.round(sg * scale)));
  const b = Math.min(48, Math.max(6, Math.round(sb * scale)));
  return `${r}, ${g}, ${b}`;
};

/**
 * 从已解码封面缩略图一次采样底区 42% 相对感知亮度与全图主暗色相
 * @param image - 已解码的封面图像元素
 * @returns 底区感知亮度与派生暗调 RGB 字符串
 */
const measureCoverTone = (image: HTMLImageElement): CoverToneSample => {
  if (!sampleCanvas) {
    sampleCanvas = document.createElement("canvas");
    sampleCanvas.width = SAMPLE_SIZE;
    sampleCanvas.height = SAMPLE_SIZE;
    sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true });
  }
  if (!sampleCtx) {
    return { luminance: DEFAULT_LUMINANCE, darkTintRgb: DEFAULT_DARK_TINT_RGB };
  }
  try {
    sampleCtx.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    sampleCtx.drawImage(image, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    const { data } = sampleCtx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    const bottomStartRow = Math.floor(SAMPLE_SIZE * 0.58);
    let bottomLumSum = 0;
    let bottomCount = 0;
    let tintRSum = 0;
    let tintGSum = 0;
    let tintBSum = 0;
    let tintWeight = 0;

    for (let y = 0; y < SAMPLE_SIZE; y++) {
      for (let x = 0; x < SAMPLE_SIZE; x++) {
        const idx = (y * SAMPLE_SIZE + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        if (y >= bottomStartRow) {
          bottomLumSum += lum;
          bottomCount++;
        }
        // 给有彩度像素更高权重，避免大面积白底拉灰主暗色相
        const chroma = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
        const w = 0.25 + chroma * 2.2;
        tintRSum += r * w;
        tintGSum += g * w;
        tintBSum += b * w;
        tintWeight += w;
      }
    }

    const luminance = bottomCount > 0 ? bottomLumSum / bottomCount : DEFAULT_LUMINANCE;
    const darkTintRgb =
      tintWeight > 0
        ? deriveDarkTintRgb(tintRSum / tintWeight, tintGSum / tintWeight, tintBSum / tintWeight)
        : DEFAULT_DARK_TINT_RGB;
    return { luminance, darkTintRgb };
  } catch {
    return { luminance: DEFAULT_LUMINANCE, darkTintRgb: DEFAULT_DARK_TINT_RGB };
  }
};

/**
 * 采样当前曲目 300px 封面缩略图的底区感知亮度与派生主暗色相，
 * 供进度/音量条浅色自适应及全屏景深压暗层保持封面色相一致
 * @param coverSrc - 封面缩略图地址（响应式引用或 getter）
 * @returns 底区感知亮度、浅色封面兜底系数（0~1）与派生暗调 RGB 字符串
 */
export const useCoverBottomLuminance = (coverSrc: MaybeRefOrGetter<string>) => {
  const luminance = ref(DEFAULT_LUMINANCE);
  const darkTintRgb = ref(DEFAULT_DARK_TINT_RGB);
  let requestToken = 0;

  watch(
    () => toValue(coverSrc),
    (src) => {
      const token = ++requestToken;
      if (!src) {
        luminance.value = DEFAULT_LUMINANCE;
        darkTintRgb.value = DEFAULT_DARK_TINT_RGB;
        return;
      }
      const cached = sampleCache.get(src);
      if (cached) {
        sampleCache.delete(src);
        sampleCache.set(src, cached);
        luminance.value = cached.luminance;
        darkTintRgb.value = cached.darkTintRgb;
        return;
      }
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.decoding = "async";
      img.onload = () => {
        if (token !== requestToken) return;
        const measured = measureCoverTone(img);
        cacheSample(src, measured);
        luminance.value = measured.luminance;
        darkTintRgb.value = measured.darkTintRgb;
      };
      img.onerror = () => {
        if (token !== requestToken) return;
        luminance.value = DEFAULT_LUMINANCE;
        darkTintRgb.value = DEFAULT_DARK_TINT_RGB;
      };
      img.src = src;
    },
    { immediate: true },
  );

  /** 浅亮/奶油色封面兜底强度（0~1），L >= 0.56 起平滑介入防 plus-lighter 过曝与白底吃字 */
  const brightCoverFactor = computed(() =>
    Math.max(0, Math.min(1, (luminance.value - 0.54) / 0.28)),
  );

  return { luminance, brightCoverFactor, darkTintRgb };
};
