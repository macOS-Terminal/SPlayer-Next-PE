import { BackgroundGpu } from "./gpu";
import type { BackgroundVariant } from "./mesh";

export type { BackgroundVariant } from "./mesh";

export interface BackgroundState {
  visible: boolean;
  playing: boolean;
  hasLyrics: boolean;
  fps: number;
  flowSpeed: number;
  renderScale: number;
  light: boolean;
}

/** modern 封面上传至 GPU 的最大缩略图边长（保持原始宽高比，减少显存与解码开销） */
const MAX_COVER_SIZE = 512;
/** 逆向版与网页版封面缩略图最大边长（与 apple-music-bg 的 MAX_ARTWORK_DIMENSION 保持一致） */
const MAX_REVERSE_COVER_SIZE = 300;
/** Apple Music（modern）切歌封面交叉淡入时长（毫秒） */
const COVER_TRANSITION_MS = 680;
/** 逆向版与网页版切歌封面交叉淡入时长（毫秒） */
const REVERSE_COVER_TRANSITION_MS = 500;
/** modern 歌词/纯封面模式过渡时长（毫秒） */
const LYRICS_TRANSITION_MS = 450;
/** 逆向版歌词/普通模式过渡时长（毫秒） */
const REVERSE_LYRICS_TRANSITION_MS = 250;
/** AMLL 外部跳动脉冲的指数衰减时间常数（秒） */
const EXTERNAL_PULSE_DECAY_SEC = 0.35;
/** 节拍脉冲对图层缩放的强度系数（1 + 0.33 * p^2） */
const IMAGE_PULSE_INTENSITY = 0.33;

/** Apple Music 经典版（classic）旧版参数（100% 保留自 SPlayer-Next-PE-source.zip） */
const CLASSIC_PALETTE_COUNT = 4;
const CLASSIC_PALETTE_TRANSITION_MS = 800;
const CLASSIC_SAMPLE_SIZE = 64;
const CLASSIC_HUE_BUCKETS = 18;
const CLASSIC_LUM_TIERS = 3;

const clamp = (value: number, min: number, max: number): number => {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
};

const smoothstep01 = (t: number): number => {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
};

const lumaRgb = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/**
 * 换歌时对封面缩略图执行一次性像素级色彩谐和（运行于 CPU，仅 <=300px 缩略图，耗时 < 2ms）：
 * 1. 统计封面主导色中心、整体单色程度（monochromeMix）与平均亮度（avgLuma）
 * 2. 温和收敛极端跳脱的边缘异色噪点，同时保留正常多色层次
 * 3. 柔限过暗纯黑（保留暗彩色相比例不发灰）与过曝纯白
 * @param context - 缩略图 2D 上下文
 * @param width - 缩略图宽度
 * @param height - 缩略图高度
 * @returns 封面单色程度（0~1）与平均亮度（0~1）
 */
export const harmonizeArtworkCanvas = (
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
): { monochromeMix: number; avgLuma: number } => {
  if (
    width <= 0 ||
    height <= 0 ||
    typeof context.getImageData !== "function" ||
    typeof context.putImageData !== "function"
  ) {
    return { monochromeMix: 0, avgLuma: 0.45 };
  }

  const imageData = context.getImageData(0, 0, width, height);
  const { data } = imageData;
  const totalPixels = Math.floor(data.length / 4);
  if (totalPixels === 0) return { monochromeMix: 0, avgLuma: 0.45 };

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let weightSum = 0;
  let lumaSum = 0;
  let chromaticCount = 0;
  let validCount = 0;

  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3]! < 16) continue;
    const r = data[i]!;
    const g = data[i + 1]!;
    const b = data[i + 2]!;
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const chroma = (maxC - minC) / 255;
    const luma = lumaRgb(r, g, b) / 255;

    validCount++;
    lumaSum += luma;
    if (chroma >= 0.075 && luma > 0.04 && luma < 0.95) {
      chromaticCount++;
    }

    const midWeight = Math.max(0.2, 1.0 - Math.abs(luma - 0.5) * 0.65);
    const w = (0.55 + chroma * 0.45) * midWeight;
    sumR += r * w;
    sumG += g * w;
    sumB += b * w;
    weightSum += w;
  }

  const domR = weightSum > 0 ? sumR / weightSum : 96;
  const domG = weightSum > 0 ? sumG / weightSum : 96;
  const domB = weightSum > 0 ? sumB / weightSum : 96;
  const chromaticRatio = validCount > 0 ? chromaticCount / validCount : 0;
  const monochromeMix = clamp(1 - chromaticRatio / 0.12, 0, 1);
  const avgLuma = validCount > 0 ? clamp(lumaSum / validCount, 0.05, 0.95) : 0.45;

  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3]! < 16) continue;
    let r = data[i]!;
    let g = data[i + 1]!;
    let b = data[i + 2]!;

    const dr = (r - domR) / 255;
    const dg = (g - domG) / 255;
    const db = (b - domB) / 255;
    const dist = Math.sqrt(dr * dr + dg * dg + db * db);
    if (dist > 0.56) {
      const pull = clamp((dist - 0.56) * 1.15, 0, 0.55);
      r += (domR - r) * pull;
      g += (domG - g) * pull;
      b += (domB - b) * pull;
    }

    const luma = lumaRgb(r, g, b) / 255;
    if (luma < 0.12) {
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const targetLuma = 0.105 + luma * 0.25;
      if (maxC - minC < 6 || luma < 0.015) {
        const lift = targetLuma * 255;
        r = Math.max(r, lift);
        g = Math.max(g, lift);
        b = Math.max(b, lift);
      } else {
        const gain = targetLuma / luma;
        r = Math.min(255, r * gain);
        g = Math.min(255, g * gain);
        b = Math.min(255, b * gain);
      }
    } else if (luma > 0.88) {
      const targetLuma = 0.88 + (luma - 0.88) * 0.4;
      const gain = targetLuma / luma;
      r *= gain;
      g *= gain;
      b *= gain;
    }

    data[i] = Math.round(clamp(r, 0, 255));
    data[i + 1] = Math.round(clamp(g, 0, 255));
    data[i + 2] = Math.round(clamp(b, 0, 255));
  }

  context.putImageData(imageData, 0, 0);
  return { monochromeMix, avgLuma };
};

// ============================================================================
// Apple Music 经典版（classic）原始 4 色提取器（100% 完整保留旧版源码实现）
// ============================================================================

const rgbBytesToHslDeg = (r: number, g: number, b: number): [number, number, number] => {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) * 0.5;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [(h * 60) % 360, s, l];
};

const hslDegToRgbUnit = (hDeg: number, s: number, l: number): [number, number, number] => {
  const hn = (((hDeg % 360) + 360) % 360) / 360;
  const sn = clamp(s, 0, 1);
  const ln = clamp(l, 0, 1);
  if (sn <= 1e-6) return [ln, ln, ln];
  const q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn;
  const p = 2 * ln - q;
  const hue2rgb = (t: number): number => {
    let tn = t;
    if (tn < 0) tn += 1;
    if (tn > 1) tn -= 1;
    if (tn < 1 / 6) return p + (q - p) * 6 * tn;
    if (tn < 1 / 2) return q;
    if (tn < 2 / 3) return p + (q - p) * (2 / 3 - tn) * 6;
    return p;
  };
  return [
    clamp(hue2rgb(hn + 1 / 3), 0, 1),
    clamp(hue2rgb(hn), 0, 1),
    clamp(hue2rgb(hn - 1 / 3), 0, 1),
  ];
};

const hueRingDistance = (h1: number, h2: number): number => {
  const diff = Math.abs(h1 - h2) % 360;
  return diff > 180 ? 360 - diff : diff;
};

const buildMonochromePalette = (tintHueDeg: number, tintSat: number): Float32Array => {
  const palette = new Float32Array(CLASSIC_PALETTE_COUNT * 3);
  const safeSat = clamp(tintSat, 0, 0.05);
  const luminances = [0.15, 0.25, 0.38, 0.5];
  for (let i = 0; i < CLASSIC_PALETTE_COUNT; i++) {
    const [r, g, b] = hslDegToRgbUnit(tintHueDeg, safeSat, luminances[i]!);
    palette[i * 3] = r;
    palette[i * 3 + 1] = g;
    palette[i * 3 + 2] = b;
  }
  return palette;
};

interface ColorBucket {
  count: number;
  sinH: number;
  cosH: number;
  sumS: number;
  sumL: number;
  weight: number;
}

interface ScoredColor {
  h: number;
  s: number;
  l: number;
  score: number;
}

/**
 * Apple Music 经典版（classic）原始 4 色防撞色调色板提取器（完整保留旧版源码算法）
 * @param context - 64×64 缩略图 2D 上下文
 * @param width - 画布宽度
 * @param height - 画布高度
 * @returns 长度 12 的合法 `[0, 1]` sRGB 浮点数组
 */
export const extractSafePalette = (
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
): Float32Array => {
  if (width <= 0 || height <= 0 || typeof context.getImageData !== "function") {
    return buildMonochromePalette(220, 0.03);
  }
  const { data } = context.getImageData(0, 0, width, height);
  const buckets: ColorBucket[] = Array.from(
    { length: CLASSIC_HUE_BUCKETS * CLASSIC_LUM_TIERS },
    () => ({
      count: 0,
      sinH: 0,
      cosH: 0,
      sumS: 0,
      sumL: 0,
      weight: 0,
    }),
  );

  let validCount = 0;
  let chromaticCount = 0;
  let totalSat = 0;
  let tintSin = 0;
  let tintCos = 0;
  let tintWeight = 0;

  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3]!;
    if (a < 16) continue;
    const [hDeg, s, l] = rgbBytesToHslDeg(data[i]!, data[i + 1]!, data[i + 2]!);

    // 过滤纯白底与纯黑边干扰
    if (l > 0.9 || l < 0.06) continue;

    validCount++;
    totalSat += s;
    if (s > 0.015) {
      const rad = (hDeg * Math.PI) / 180;
      tintSin += Math.sin(rad) * s;
      tintCos += Math.cos(rad) * s;
      tintWeight += s;
    }

    if (s >= 0.12) {
      chromaticCount++;
    }

    const hBin = Math.min(CLASSIC_HUE_BUCKETS - 1, Math.floor(hDeg / 20));
    const lBin = l < 0.36 ? 0 : l < 0.68 ? 1 : 2;
    const bucket = buckets[hBin * CLASSIC_LUM_TIERS + lBin]!;
    const rad = (hDeg * Math.PI) / 180;
    const w = 0.25 + s * 1.5;
    bucket.count++;
    bucket.sinH += Math.sin(rad) * w;
    bucket.cosH += Math.cos(rad) * w;
    bucket.sumS += s * w;
    bucket.sumL += l * w;
    bucket.weight += w;
  }

  const avgSat = validCount > 0 ? totalSat / validCount : 0;
  const chromaticRatio = validCount > 0 ? chromaticCount / validCount : 0;
  const tintHueDeg =
    tintWeight > 1e-4 ? ((Math.atan2(tintSin, tintCos) * 180) / Math.PI + 360) % 360 : 220;

  // 纯黑白/极低饱和封面分支：彩色像素占比 < 5% 时输出 4 档中性灰
  if (validCount === 0 || chromaticRatio < 0.05) {
    return buildMonochromePalette(tintHueDeg, Math.min(avgSat * 0.4, 0.05));
  }

  // 计算每个非空桶的视觉显著性得分
  const scored: ScoredColor[] = [];
  for (const b of buckets) {
    if (b.count === 0 || b.weight <= 1e-4) continue;
    const avgH = ((Math.atan2(b.sinH, b.cosH) * 180) / Math.PI + 360) % 360;
    const avgS = b.sumS / b.weight;
    const avgL = b.sumL / b.weight;
    const score =
      Math.sqrt(b.count) * (0.35 + avgS * 1.4) * (1.0 - Math.abs(avgL - 0.5) * 0.8);
    scored.push({ h: avgH, s: avgS, l: avgL, score });
  }

  if (scored.length === 0) {
    return buildMonochromePalette(tintHueDeg, Math.min(avgSat * 0.4, 0.05));
  }

  scored.sort((a, b) => b.score - a.score);

  // 贪心选出 4 个满足色相距 ΔH >= 35° 或明度差 |ΔL| >= 0.18 的代表色
  const selected: Array<[number, number, number]> = [[scored[0]!.h, scored[0]!.s, scored[0]!.l]];
  for (let i = 1; i < scored.length && selected.length < CLASSIC_PALETTE_COUNT; i++) {
    const cand = scored[i]!;
    const distinct = selected.every(
      ([sh, , sl]) => hueRingDistance(cand.h, sh) >= 35 || Math.abs(cand.l - sl) >= 0.18,
    );
    if (distinct) {
      selected.push([cand.h, cand.s, cand.l]);
    }
  }

  // 单色系封面不足 4 色时，基于主色衍生深暗/明亮邻近色补全层次
  const [baseH, baseS, baseL] = selected[0]!;
  const fallbacks: Array<[number, number, number]> = [
    [(baseH - 15 + 360) % 360, baseS, baseL * 0.55],
    [(baseH + 18) % 360, baseS, Math.min(baseL * 1.35, 0.56)],
    [(baseH + 34) % 360, baseS, clamp(baseL * 0.88, 0.24, 0.44)],
  ];
  for (const fb of fallbacks) {
    if (selected.length >= CLASSIC_PALETTE_COUNT) break;
    selected.push(fb);
  }

  // 按原亮度从暗到亮排序并映射到 4 档安全明度与饱和度区间
  selected.sort((a, b) => a[2] - b[2]);
  const tierBounds: Array<[number, number]> = [
    [0.16, 0.24],
    [0.28, 0.4],
    [0.36, 0.48],
    [0.46, 0.56],
  ];

  const palette = new Float32Array(CLASSIC_PALETTE_COUNT * 3);
  for (let i = 0; i < CLASSIC_PALETTE_COUNT; i++) {
    const [h, rawS, rawL] = selected[i]!;
    const [minL, maxL] = tierBounds[i]!;
    const safeS = clamp(rawS * 1.2 + 0.08, 0.28, 0.85);
    const safeL = clamp(rawL, minL, maxL);
    const [r, g, b] = hslDegToRgbUnit(h, safeS, safeL);
    palette[i * 3] = r;
    palette[i * 3 + 1] = g;
    palette[i * 3 + 2] = b;
  }
  return palette;
};

/**
 * Apple Music 动态背景会话（双模式完全隔离）：
 * - `modern`（Apple Music 新版）：4 层独立旋转 64×64 预模糊封面多流线引擎（色彩随时间演变、零颗粒、60/120 FPS）
 * - `classic`（Apple Music 经典版）：100% 恢复旧版 4 色防撞色调色板 + 256×256 单 Pass 域扭曲流体
 */
export class AppleMusicBackground {
  readonly canvas: HTMLCanvasElement;
  private gpu: BackgroundGpu | undefined;
  private state: BackgroundState = {
    visible: false,
    playing: false,
    hasLyrics: true,
    fps: 60,
    flowSpeed: 4,
    renderScale: 0.5,
    light: false,
  };
  private readonly observer: ResizeObserver;
  private cssWidth = 0;
  private cssHeight = 0;
  private raf = 0;
  private previousTime = 0;
  private lastDraw = -Infinity;
  private animationTimeMs = 0;
  private transitionTimeMs = 0;

  private coverMix = 1;
  private coverStartMs = -COVER_TRANSITION_MS;
  private coverTransitioning = false;

  private lyricsMix = 1;
  private lyricsFrom = 1;
  private lyricsTarget = 1;
  private lyricsStartMs = -LYRICS_TRANSITION_MS;
  private lyricsTransitioning = false;

  // Classic 专用 4 色调色板平滑插值状态（与旧版 800ms 过渡一致）
  private readonly classicPrevPalette = buildMonochromePalette(220, 0.03);
  private readonly classicTargetPalette = buildMonochromePalette(220, 0.03);
  private readonly classicBlendedPalette = buildMonochromePalette(220, 0.03);

  private imageScale = 1;
  private beatLevel = 0;
  private externalPulse = 0;
  private beatProvider: (() => number) | null = null;

  private hasAlbum = false;
  private cachedCoverCanvas: HTMLCanvasElement | undefined;
  private dirty = true;
  private lost = false;
  private failed = false;
  private disposed = false;
  private loadToken = 0;
  private image: HTMLImageElement | undefined;
  private albumUrl = "";

  constructor(
    container: HTMLElement,
    private readonly variant: BackgroundVariant,
    private readonly onError: (error: Error) => void,
  ) {
    const canvas = document.createElement("canvas");
    canvas.style.cssText =
      "display:block;width:100%;height:100%;pointer-events:none;image-rendering:auto;transform:translateZ(0);";
    container.appendChild(canvas);
    this.canvas = canvas;
    canvas.addEventListener("webglcontextlost", this.contextLost);
    canvas.addEventListener("webglcontextrestored", this.contextRestored);
    document.addEventListener("visibilitychange", this.visibilityChanged);
    this.observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (!box) return;
      this.cssWidth = box.width;
      this.cssHeight = box.height;
      this.dirty = true;
      this.schedule();
    });
    this.observer.observe(container);
    const box = container.getBoundingClientRect();
    this.cssWidth = box.width;
    this.cssHeight = box.height;
    try {
      this.gpu = new BackgroundGpu(canvas, variant);
    } catch (error) {
      this.fail(error);
    }
  }

  /**
   * 同步宿主播放、可见性、歌词态与帧率配置
   * @param next - 最新状态快照
   */
  update(next: BackgroundState): void {
    const wasVisible = this.state.visible;
    const wasPlaying = this.state.playing;
    const prevHasLyrics = this.state.hasLyrics;
    this.state = { ...next };

    if (next.hasLyrics !== prevHasLyrics) {
      this.lyricsFrom = this.lyricsMix;
      this.lyricsTarget = next.hasLyrics ? 1 : 0;
      this.lyricsStartMs = this.transitionTimeMs;
      this.lyricsTransitioning = true;
      this.dirty = true;
    }

    if (!next.visible) {
      this.stop();
      return;
    }
    if (!wasVisible || next.playing !== wasPlaying) {
      this.dirty = true;
    }
    this.schedule();
  }

  /**
   * 设置外部封面呼吸缩放系数
   * @param scale - 目标缩放系数
   */
  setImageScale(scale: number): void {
    const safeScale = clamp(scale, 0.5, 2.0);
    if (Math.abs(safeScale - this.imageScale) > 1e-4) {
      this.imageScale = safeScale;
      this.dirty = true;
      this.schedule();
    }
  }

  /**
   * 注册或清除每帧读取归一化低频能量（0~1）的回调
   * @param provider - 低频能量采样函数或 null
   */
  setBeatProvider(provider: (() => number) | null): void {
    this.beatProvider = provider;
  }

  /**
   * 触发一次 AMLL 歌词行高亮切换脉冲（按 350ms 指数衰减并按 1 + 0.33·p² 驱动图层跳动）
   * @param strength - 脉冲强度（0~1），默认 1
   */
  pulse(strength = 1): void {
    const safeStrength = clamp(strength, 0, 1);
    if (safeStrength <= 0) return;
    this.externalPulse = Math.max(this.externalPulse, safeStrength);
    this.dirty = true;
    this.schedule();
  }

  /**
   * 加载并解码专辑封面，按当前变体分别更新 modern 预模糊封面纹理或 classic 4 色调色板
   * @param url - 封面地址
   */
  async setAlbum(url: string): Promise<void> {
    if (this.disposed || this.failed || !url || url === this.albumUrl) return;
    this.albumUrl = url;
    const token = ++this.loadToken;
    const image = new Image();
    this.image = image;
    let objectUrl: string | undefined;
    try {
      let resolvedUrl = url;
      if (/^https?:\/\//i.test(url) && typeof window !== "undefined") {
        const fetchRemote = window.api?.system?.fetchRemoteBytes;
        if (fetchRemote) {
          try {
            const res = await fetchRemote(url);
            if (res.success && res.data && res.data.byteLength > 0) {
              objectUrl = URL.createObjectURL(new Blob([new Uint8Array(res.data)]));
              resolvedUrl = objectUrl;
            }
          } catch {
            // 回退至浏览器原生解码
          }
        }
      }
      if (this.disposed || token !== this.loadToken) return;
      if (!objectUrl) image.crossOrigin = "anonymous";
      image.decoding = "async";
      image.src = resolvedUrl;
      await image.decode();
      if (this.disposed || token !== this.loadToken) return;

      const maxDim =
        this.variant === "device-modern" || this.variant === "reverse" || this.variant === "web"
          ? MAX_REVERSE_COVER_SIZE
          : MAX_COVER_SIZE;
      const natW = Math.max(1, image.naturalWidth || maxDim);
      const natH = Math.max(1, image.naturalHeight || maxDim);
      const scale = Math.min(1, maxDim / Math.max(natW, natH));
      const thumbW = Math.max(1, Math.round(natW * scale));
      const thumbH = Math.max(1, Math.round(natH * scale));

      const coverCanvas = document.createElement("canvas");
      coverCanvas.width = thumbW;
      coverCanvas.height = thumbH;
      const context = coverCanvas.getContext("2d");
      if (context) {
        context.drawImage(image, 0, 0, thumbW, thumbH);
      }

      const hadAlbum = this.hasAlbum;
      this.hasAlbum = true;
      this.cachedCoverCanvas = coverCanvas;

      if (this.variant === "classic") {
        const sampleCanvas = document.createElement("canvas");
        sampleCanvas.width = CLASSIC_SAMPLE_SIZE;
        sampleCanvas.height = CLASSIC_SAMPLE_SIZE;
        const sampleCtx = sampleCanvas.getContext("2d");
        const nextClassic = sampleCtx
          ? (sampleCtx.drawImage(image, 0, 0, CLASSIC_SAMPLE_SIZE, CLASSIC_SAMPLE_SIZE),
            extractSafePalette(sampleCtx, CLASSIC_SAMPLE_SIZE, CLASSIC_SAMPLE_SIZE))
          : buildMonochromePalette(220, 0.03);

        if (hadAlbum) {
          this.classicPrevPalette.set(this.classicBlendedPalette);
          this.classicTargetPalette.set(nextClassic);
          this.coverMix = 0;
          this.coverStartMs = this.transitionTimeMs;
          this.coverTransitioning = true;
        } else {
          this.classicPrevPalette.set(nextClassic);
          this.classicTargetPalette.set(nextClassic);
          this.classicBlendedPalette.set(nextClassic);
          this.coverMix = 1;
          this.coverStartMs = this.transitionTimeMs - CLASSIC_PALETTE_TRANSITION_MS;
          this.coverTransitioning = false;
        }
      } else if (hadAlbum) {
        this.coverMix = 0;
        this.coverStartMs = this.transitionTimeMs;
        this.coverTransitioning = true;
      } else {
        this.coverMix = 1;
        this.coverStartMs = this.transitionTimeMs - COVER_TRANSITION_MS;
        this.coverTransitioning = false;
      }

      if (!this.lost) {
        this.gpu?.setCover(coverCanvas);
      }
      this.dirty = true;
      this.schedule();
    } catch (error) {
      if (!this.disposed && token === this.loadToken) {
        this.onError(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (token === this.loadToken) {
        this.image = undefined;
        image.src = "";
      }
    }
  }

  private readonly visibilityChanged = (): void => {
    this.stop();
    this.dirty = true;
    this.schedule();
  };

  private readonly contextLost = (event: Event): void => {
    event.preventDefault();
    this.lost = true;
    this.stop();
    this.gpu?.dispose();
    this.gpu = undefined;
  };

  private readonly contextRestored = (): void => {
    if (this.disposed) return;
    try {
      this.gpu = new BackgroundGpu(this.canvas, this.variant);
      this.lost = false;
      this.failed = false;
      this.canvas.style.visibility = "";
      if (this.cachedCoverCanvas) {
        this.gpu.setCover(this.cachedCoverCanvas);
      }
      this.dirty = true;
      this.schedule();
    } catch (error) {
      this.fail(error);
    }
  };

  /** 停止 RAF 并重置时间锚点，恢复后不补算隐藏期间流逝的时间 */
  private stop(): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.previousTime = 0;
    this.lastDraw = -Infinity;
  }

  /** 单一 RAF 所有权：仅在可见、有封面且处于播放/过渡/节拍回落或脏帧状态时调度 */
  private schedule(): void {
    if (
      this.raf ||
      this.disposed ||
      this.lost ||
      this.failed ||
      !this.hasAlbum ||
      !this.state.visible ||
      document.hidden ||
      this.cssWidth <= 0 ||
      this.cssHeight <= 0
    ) {
      return;
    }
    const beatSettling = this.beatLevel > 0.002 || this.externalPulse > 0.002;
    if (
      this.dirty ||
      this.state.playing ||
      this.coverTransitioning ||
      this.lyricsTransitioning ||
      beatSettling
    ) {
      this.raf = requestAnimationFrame(this.tick);
    }
  }

  private readonly tick = (now: number): void => {
    this.raf = 0;
    const deltaMs = this.previousTime ? Math.min(100, Math.max(0, now - this.previousTime)) : 0;
    this.previousTime = now;
    this.transitionTimeMs += deltaMs;

    const isClassic = this.variant === "classic";
    const isShaderSpeedVariant = this.variant === "reverse" || this.variant === "web";
    const isOptimized = this.variant === "device-modern" || isShaderSpeedVariant;
    const rawBass =
      this.state.playing && this.beatProvider ? clamp(this.beatProvider(), 0, 1) : 0;
    const smoothRate = isClassic
      ? rawBass > this.beatLevel
        ? 0.35
        : 0.08
      : rawBass > this.beatLevel
        ? 0.38
        : 0.075;
    this.beatLevel += (rawBass - this.beatLevel) * smoothRate;
    if (!this.state.playing && this.beatLevel < 0.002) {
      this.beatLevel = 0;
    }

    if (this.externalPulse > 0) {
      this.externalPulse *= Math.exp(-(deltaMs * 0.001) / EXTERNAL_PULSE_DECAY_SEC);
      if (this.externalPulse < 1e-4) this.externalPulse = 0;
    }

    // Hybrid 节拍合成：取内置 FFT 低频能量与 AMLL 外部脉冲的较大值
    const effectiveBeat = Math.max(this.beatLevel, this.externalPulse);
    const flowFactor = clamp(this.state.flowSpeed / 4, 0.25, 2.5);

    if (this.state.playing) {
      if (isShaderSpeedVariant) {
        // 逆向版与网页版由着色器 u_rotationScale 控制旋转速度，确保逆向版 5s 网格周期独立
        this.animationTimeMs += deltaMs;
      } else {
        const beatBoost = isClassic ? 2.2 : 2.6;
        this.animationTimeMs += deltaMs * flowFactor * (1.0 + effectiveBeat * beatBoost);
      }
    }

    let transitionJustFinished = false;
    if (this.coverTransitioning) {
      const durationMs = isClassic
        ? CLASSIC_PALETTE_TRANSITION_MS
        : isOptimized
          ? REVERSE_COVER_TRANSITION_MS
          : COVER_TRANSITION_MS;
      const rawT = clamp((this.transitionTimeMs - this.coverStartMs) / durationMs, 0, 1);
      this.coverMix = isOptimized ? rawT : smoothstep01(rawT);
      if (isClassic) {
        for (let i = 0; i < this.classicBlendedPalette.length; i++) {
          this.classicBlendedPalette[i] =
            this.classicPrevPalette[i]! +
            (this.classicTargetPalette[i]! - this.classicPrevPalette[i]!) * this.coverMix;
        }
      }
      if (rawT >= 1) {
        this.coverMix = 1;
        this.coverTransitioning = false;
        transitionJustFinished = true;
        this.gpu?.finishCoverTransition();
      }
    }

    if (this.lyricsTransitioning) {
      const lyricsDuration = isOptimized ? REVERSE_LYRICS_TRANSITION_MS : LYRICS_TRANSITION_MS;
      const rawT = clamp((this.transitionTimeMs - this.lyricsStartMs) / lyricsDuration, 0, 1);
      const eased = smoothstep01(rawT);
      this.lyricsMix = this.lyricsFrom + (this.lyricsTarget - this.lyricsFrom) * eased;
      if (rawT >= 1) {
        this.lyricsMix = this.lyricsTarget;
        this.lyricsTransitioning = false;
        transitionJustFinished = true;
      }
    }

    const targetFps = Math.max(1, this.state.fps);
    // 逆向版与网页版在默认 <=60fps 配置下采用核显性能档 30fps，把 GPU/CPU 预算留给 60fps AMLL 歌词动画
    const effectiveFps = isOptimized && targetFps <= 60 ? Math.min(targetFps, 30) : targetFps;
    const shouldDraw =
      this.dirty ||
      transitionJustFinished ||
      effectiveFps >= 60 ||
      now - this.lastDraw >= 1000 / effectiveFps - 2.0;

    if (shouldDraw) {
      this.lastDraw = now;
      try {
        this.gpu?.resize(this.cssWidth, this.cssHeight, this.state.renderScale);
        const frameImageScale = isOptimized
          ? this.imageScale * (1 + IMAGE_PULSE_INTENSITY * effectiveBeat * effectiveBeat)
          : this.imageScale;
        this.gpu?.render({
          timeMs: this.animationTimeMs,
          coverMix: this.coverMix,
          lyricsMix: this.lyricsMix,
          imageScale: frameImageScale,
          beat: effectiveBeat,
          monochromeMix: 0,
          avgLuma: 0.45,
          light: this.state.light,
          portrait: this.cssHeight > this.cssWidth,
          aspect: this.cssHeight > 0 ? this.cssWidth / this.cssHeight : 1.6,
          logicalWidth: this.cssWidth,
          logicalHeight: this.cssHeight,
          rotationScale: flowFactor,
          classicColors: isClassic ? this.classicBlendedPalette : undefined,
        });
        this.dirty = false;
      } catch (error) {
        this.fail(error);
      }
    }

    this.schedule();
    if (!this.raf) this.previousTime = 0;
  };

  private fail(error: unknown): void {
    this.failed = true;
    this.stop();
    this.gpu?.dispose();
    this.gpu = undefined;
    this.canvas.style.visibility = "hidden";
    this.onError(error instanceof Error ? error : new Error(String(error)));
  }

  /** 释放监听、缓存画布与 WebGL 上下文 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.beatProvider = null;
    this.loadToken++;
    this.stop();
    this.observer.disconnect();
    document.removeEventListener("visibilitychange", this.visibilityChanged);
    this.canvas.removeEventListener("webglcontextlost", this.contextLost);
    this.canvas.removeEventListener("webglcontextrestored", this.contextRestored);
    if (this.image) this.image.src = "";
    this.image = undefined;
    this.cachedCoverCanvas = undefined;
    this.gpu?.dispose();
    this.gpu = undefined;
    this.canvas.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
    this.canvas.remove();
  }
}
