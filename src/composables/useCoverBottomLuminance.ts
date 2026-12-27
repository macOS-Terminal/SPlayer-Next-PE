import type { MaybeRefOrGetter } from "vue";

/** 有界亮度采样缓存上限，防止模块级 Map 随切歌无限增长 */
const MAX_LUMINANCE_CACHE = 32;
/** 底部控制区亮度采样画布尺寸（仅 24px 离屏复用，切歌一次性计算） */
const SAMPLE_SIZE = 24;
/** 默认回退亮度（常规暗/中饱和度封面） */
const DEFAULT_LUMINANCE = 0.3;

const luminanceCache = new Map<string, number>();
let sampleCanvas: HTMLCanvasElement | null = null;
let sampleCtx: CanvasRenderingContext2D | null = null;

/**
 * 写入有界 LRU 亮度缓存
 * @param src - 封面地址
 * @param luminance - 底部控制区平均感知亮度（0~1）
 */
const cacheLuminance = (src: string, luminance: number): void => {
  if (luminanceCache.has(src)) luminanceCache.delete(src);
  luminanceCache.set(src, luminance);
  if (luminanceCache.size > MAX_LUMINANCE_CACHE) {
    const oldest = luminanceCache.keys().next().value;
    if (oldest) luminanceCache.delete(oldest);
  }
};

/**
 * 从已加载封面图底部 42% 区域计算平均 WCAG 相对感知亮度
 * @param image - 已解码的封面图像元素
 * @returns 平均感知亮度（0~1），跨域画布受限时返回默认暗场亮度
 */
const measureBottomLuminance = (image: HTMLImageElement): number => {
  if (!sampleCanvas) {
    sampleCanvas = document.createElement("canvas");
    sampleCanvas.width = SAMPLE_SIZE;
    sampleCanvas.height = SAMPLE_SIZE;
    sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true });
  }
  if (!sampleCtx) return DEFAULT_LUMINANCE;
  try {
    sampleCtx.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    sampleCtx.drawImage(image, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    const startY = Math.floor(SAMPLE_SIZE * 0.58);
    const rows = SAMPLE_SIZE - startY;
    const { data } = sampleCtx.getImageData(0, startY, SAMPLE_SIZE, rows);
    let total = 0;
    const pixels = SAMPLE_SIZE * rows;
    for (let i = 0; i < data.length; i += 4) {
      total += (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
    }
    return pixels > 0 ? total / pixels : DEFAULT_LUMINANCE;
  } catch {
    return DEFAULT_LUMINANCE;
  }
};

/**
 * 采样当前曲目 300px 封面缩略图底区感知亮度，供进度条/音量条在浅白/奶油色封面上平滑自适应
 * @param coverSrc - 封面缩略图地址（响应式引用或 getter）
 * @returns 底部感知亮度及浅色封面自适应系数（L <= 0.56 为 0，L >= 0.84 饱和至 1）
 */
export const useCoverBottomLuminance = (coverSrc: MaybeRefOrGetter<string>) => {
  const luminance = ref(DEFAULT_LUMINANCE);
  let requestToken = 0;

  watch(
    () => toValue(coverSrc),
    (src) => {
      const token = ++requestToken;
      if (!src) {
        luminance.value = DEFAULT_LUMINANCE;
        return;
      }
      const cached = luminanceCache.get(src);
      if (cached !== undefined) {
        luminanceCache.delete(src);
        luminanceCache.set(src, cached);
        luminance.value = cached;
        return;
      }
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.decoding = "async";
      img.onload = () => {
        if (token !== requestToken) return;
        const measured = measureBottomLuminance(img);
        cacheLuminance(src, measured);
        luminance.value = measured;
      };
      img.onerror = () => {
        if (token !== requestToken) return;
        luminance.value = DEFAULT_LUMINANCE;
      };
      img.src = src;
    },
    { immediate: true },
  );

  /** 浅亮/奶油色封面兜底强度（0~1），L >= 0.58 起平滑介入防 plus-lighter 过曝消失 */
  const brightCoverFactor = computed(() =>
    Math.max(0, Math.min(1, (luminance.value - 0.56) / 0.28)),
  );

  return { luminance, brightCoverFactor };
};
