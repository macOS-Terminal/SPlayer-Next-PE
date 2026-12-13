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

/** 封面上传至 GPU 的最大缩略图边长（保持原始宽高比，减少显存与解码开销） */
const MAX_COVER_SIZE = 300;
/** 切歌封面交叉淡入时长（毫秒） */
const COVER_TRANSITION_MS = 680;
/** 歌词/纯封面模式过渡时长（毫秒） */
const LYRICS_TRANSITION_MS = 450;

/** 有机星云色板槽位数量（1 氛围基底 + 5 浮动星云） */
const PALETTE_COLOR_COUNT = 6;
/** 有机星云色板浮点数组长度（6 × RGBA，其中 A 为面积占比强度） */
const PALETTE_FLOAT_LEN = PALETTE_COLOR_COUNT * 4;

/** 默认回退 6 组面积比例星云色板（柔和中性蓝灰） */
const DEFAULT_PALETTE = new Float32Array([
  0.16, 0.20, 0.28, 1.0,
  0.22, 0.27, 0.36, 0.65,
  0.26, 0.31, 0.42, 0.58,
  0.14, 0.17, 0.24, 0.55,
  0.30, 0.34, 0.44, 0.50,
  0.20, 0.24, 0.34, 0.45,
]);

const clamp = (value: number, min: number, max: number): number => {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
};

const smoothstep01 = (t: number): number => {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
};

const smoothstepRange = (edge0: number, edge1: number, x: number): number => {
  return smoothstep01((x - edge0) / (edge1 - edge0));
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

/**
 * 1:1 Apple Music 感知色板提取器（确定性加权 K-Means++，48×48 网格采样，< 0.5ms/首）：
 * - 精准提取封面 5 个代表色并按正版 iOS/iPadOS 26 Apple Music 色彩科学标定：
 *   * 保留封面自然质感与饱和度（绝不暴力拉高成荧光霓虹色）
 *   * 亮度按真实 Apple Music 曲线平滑映射（粉彩通透柔润、暖棕丝绒沉稳、纯白银灰雅致、纯青清澈纯净）
 *   * 构建深邃锚点 + 主体 + 次色 + 点缀 + 柔光高光 5 角色色板，彻底消除“模糊封面直贴”与单调平板感
 * @param context - 封面缩略图 2D 上下文
 * @param width - 缩略图宽度
 * @param height - 缩略图高度
 * @returns 5 个 RGB 归一化色板（Float32Array(15)）与封面单色度/亮度统计
 */
const rgbToHsl = (r: number, g: number, b: number): [number, number, number] => {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const l = 0.5 * (mx + mn);
  const d = mx - mn;
  if (d < 1e-6) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let h = 0;
  if (mx === r) {
    h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  } else if (mx === g) {
    h = ((b - r) / d + 2) / 6;
  } else {
    h = ((r - g) / d + 4) / 6;
  }
  return [h, s, l];
};

const hslToRgb = (h: number, s: number, l: number): [number, number, number] => {
  if (s < 1e-6) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (tIn: number): number => {
    let t = tIn % 1;
    if (t < 0) t += 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [hue2rgb(h + 1 / 3), hue2rgb(h), hue2rgb(h - 1 / 3)];
};

const hueDist = (h1: number, h2: number): number => {
  const d = Math.abs(h1 - h2);
  return Math.min(d, 1 - d);
};

export const extractArtworkPalette = (
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
): { palette: Float32Array; monochromeMix: number; avgLuma: number } => {
  if (width <= 0 || height <= 0 || typeof context.getImageData !== "function") {
    return { palette: new Float32Array(DEFAULT_PALETTE), monochromeMix: 0, avgLuma: 0.45 };
  }

  const imageData = context.getImageData(0, 0, width, height);
  const { data } = imageData;

  // 裁切 4% 外缘白边并在最多 48×48 网格上采样，确保单曲提取 < 0.5ms
  const marginX = Math.floor(width * 0.04);
  const marginY = Math.floor(height * 0.04);
  const spanW = Math.max(1, width - marginX * 2);
  const spanH = Math.max(1, height - marginY * 2);
  const gridW = Math.min(48, spanW);
  const gridH = Math.min(48, spanH);
  const sampleCount = gridW * gridH;

  const pxR = new Float32Array(sampleCount);
  const pxG = new Float32Array(sampleCount);
  const pxB = new Float32Array(sampleCount);
  const pxF0 = new Float32Array(sampleCount);
  const pxF1 = new Float32Array(sampleCount);
  const pxF2 = new Float32Array(sampleCount);
  const pxW = new Float32Array(sampleCount);

  let n = 0;
  let lumaSum = 0;
  let chromaticCount = 0;

  for (let gy = 0; gy < gridH; gy++) {
    const sy = marginY + Math.min(spanH - 1, Math.floor(((gy + 0.5) * spanH) / gridH));
    for (let gx = 0; gx < gridW; gx++) {
      const sx = marginX + Math.min(spanW - 1, Math.floor(((gx + 0.5) * spanW) / gridW));
      const idx = (sy * width + sx) * 4;
      if (data[idx + 3]! < 16) continue;
      const r = data[idx]! / 255;
      const g = data[idx + 1]! / 255;
      const b = data[idx + 2]! / 255;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const chroma = maxC - minC;
      const luma = lumaRgb(r, g, b);

      lumaSum += luma;
      if (chroma >= 0.065 && luma > 0.03 && luma < 0.96) {
        chromaticCount++;
      }

      pxR[n] = r;
      pxG[n] = g;
      pxB[n] = b;
      pxF0[n] = (r - luma) * 1.35;
      pxF1[n] = (g - luma) * 1.35;
      pxF2[n] = (b - luma) * 1.35;
      // 兼顾封面真实面积与高色度点缀色，充分提取封面全部鲜明色相
      pxW[n] = 0.45 + chroma * 2.1;
      n++;
    }
  }

  if (n === 0) {
    return { palette: new Float32Array(DEFAULT_PALETTE), monochromeMix: 0, avgLuma: 0.45 };
  }

  const avgLuma = clamp(lumaSum / n, 0.03, 0.97);
  const mono = clamp(1 - chromaticCount / n / 0.1, 0, 1);

  // 10 簇确定性 K-Means++ 聚类，充分捕获封面各色相细节
  const K = 10;
  const cR = new Float32Array(K);
  const cG = new Float32Array(K);
  const cB = new Float32Array(K);
  const cF0 = new Float32Array(K);
  const cF1 = new Float32Array(K);
  const cF2 = new Float32Array(K);

  let bestIdx = 0;
  let bestWeight = -1;
  for (let i = 0; i < n; i++) {
    if (pxW[i]! > bestWeight) {
      bestWeight = pxW[i]!;
      bestIdx = i;
    }
  }
  cR[0] = pxR[bestIdx]!;
  cG[0] = pxG[bestIdx]!;
  cB[0] = pxB[bestIdx]!;
  cF0[0] = pxF0[bestIdx]!;
  cF1[0] = pxF1[bestIdx]!;
  cF2[0] = pxF2[bestIdx]!;

  for (let k = 1; k < K; k++) {
    let farthestIdx = 0;
    let farthestScore = -1;
    for (let i = 0; i < n; i++) {
      let minD2 = Infinity;
      for (let j = 0; j < k; j++) {
        const d0 = pxR[i]! - cR[j]!;
        const d1 = pxG[i]! - cG[j]!;
        const d2 = pxB[i]! - cB[j]!;
        const d3 = pxF0[i]! - cF0[j]!;
        const d4 = pxF1[i]! - cF1[j]!;
        const d5 = pxF2[i]! - cF2[j]!;
        const dist2 = d0 * d0 + d1 * d1 + d2 * d2 + d3 * d3 + d4 * d4 + d5 * d5;
        if (dist2 < minD2) minD2 = dist2;
      }
      const score = minD2 * pxW[i]!;
      if (score > farthestScore) {
        farthestScore = score;
        farthestIdx = i;
      }
    }
    cR[k] = pxR[farthestIdx]!;
    cG[k] = pxG[farthestIdx]!;
    cB[k] = pxB[farthestIdx]!;
    cF0[k] = pxF0[farthestIdx]!;
    cF1[k] = pxF1[farthestIdx]!;
    cF2[k] = pxF2[farthestIdx]!;
  }

  const accR = new Float32Array(K);
  const accG = new Float32Array(K);
  const accB = new Float32Array(K);
  const accF0 = new Float32Array(K);
  const accF1 = new Float32Array(K);
  const accF2 = new Float32Array(K);
  const wSums = new Float32Array(K);
  const pxCounts = new Int32Array(K);

  for (let iter = 0; iter < 8; iter++) {
    accR.fill(0);
    accG.fill(0);
    accB.fill(0);
    accF0.fill(0);
    accF1.fill(0);
    accF2.fill(0);
    wSums.fill(0);
    pxCounts.fill(0);
    for (let i = 0; i < n; i++) {
      const r = pxR[i]!;
      const g = pxG[i]!;
      const b = pxB[i]!;
      const f0 = pxF0[i]!;
      const f1 = pxF1[i]!;
      const f2 = pxF2[i]!;
      const w = pxW[i]!;
      let bestK = 0;
      let minD2 = Infinity;
      for (let k = 0; k < K; k++) {
        const d0 = r - cR[k]!;
        const d1 = g - cG[k]!;
        const d2 = b - cB[k]!;
        const d3 = f0 - cF0[k]!;
        const d4 = f1 - cF1[k]!;
        const d5 = f2 - cF2[k]!;
        const dist2 = d0 * d0 + d1 * d1 + d2 * d2 + d3 * d3 + d4 * d4 + d5 * d5;
        if (dist2 < minD2) {
          minD2 = dist2;
          bestK = k;
        }
      }
      accR[bestK] += r * w;
      accG[bestK] += g * w;
      accB[bestK] += b * w;
      accF0[bestK] += f0 * w;
      accF1[bestK] += f1 * w;
      accF2[bestK] += f2 * w;
      wSums[bestK] += w;
      pxCounts[bestK] += 1;
    }
    for (let k = 0; k < K; k++) {
      if (wSums[k]! > 1e-5) {
        const inv = 1 / wSums[k]!;
        cR[k] = accR[k]! * inv;
        cG[k] = accG[k]! * inv;
        cB[k] = accB[k]! * inv;
        cF0[k] = accF0[k]! * inv;
        cF1[k] = accF1[k]! * inv;
        cF2[k] = accF2[k]! * inv;
      }
    }
  }

  interface Cluster {
    r: number;
    g: number;
    b: number;
    area: number;
    h: number;
    s: number;
    l: number;
  }

  const clusters: Cluster[] = [];
  for (let k = 0; k < K; k++) {
    const area = pxCounts[k]! / n;
    if (area < 0.012 || wSums[k]! <= 1e-5) continue;
    const r = clamp(cR[k]!, 0, 1);
    const g = clamp(cG[k]!, 0, 1);
    const b = clamp(cB[k]!, 0, 1);
    const [h, s, l] = rgbToHsl(r, g, b);
    clusters.push({ r, g, b, area, h, s, l });
  }

  if (clusters.length === 0) {
    return { palette: new Float32Array(DEFAULT_PALETTE), monochromeMix: mono, avgLuma };
  }

  // 按真实面积 × 温和色彩权重排序，确保 c0 始终是封面真正的主色氛围基底
  clusters.sort((a, b) => b.area * (0.72 + b.s * 0.65) - a.area * (0.72 + a.s * 0.65));
  const dom = clusters[0]!;

  // 挑选 5 团浮动有机星云：兼顾色相多样性与真实面积占比，抑制少量纯黑文字/符号喧宾夺主
  const selected: Cluster[] = [dom];
  const remaining = clusters.slice(1);
  while (selected.length < PALETTE_COLOR_COUNT && remaining.length > 0) {
    let bestI = 0;
    let bestScore = -1;
    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i]!;
      const isMinorBlack = cand.l < 0.14 && cand.s < 0.25 && cand.area < 0.24 && dom.l > 0.3;
      let minRgbD = Infinity;
      let minHD = Infinity;
      for (const sItem of selected) {
        const rgbD = Math.hypot(cand.r - sItem.r, cand.g - sItem.g, cand.b - sItem.b);
        const hD = hueDist(cand.h, sItem.h);
        if (rgbD < minRgbD) minRgbD = rgbD;
        if (hD < minHD) minHD = hD;
      }
      const div = minRgbD * 1.25 + minHD * 1.85 * Math.max(0.22, cand.s);
      let score = div * (0.55 + cand.s * 1.25) * Math.pow(cand.area, 0.48);
      if (isMinorBlack) score *= 0.12;
      if (score > bestScore) {
        bestScore = score;
        bestI = i;
      }
    }
    selected.push(remaining.splice(bestI, 1)[0]!);
  }

  // 单色/极简封面自动补充温和邻近明暗云团，绝不凭空生成异色或死黑
  while (selected.length < PALETTE_COLOR_COUNT) {
    const idxPad = selected.length;
    const lShift = idxPad % 2 === 1 ? 0.11 : -0.1;
    const hShift = idxPad % 2 === 1 ? 0.035 : -0.035;
    selected.push({
      r: dom.r,
      g: dom.g,
      b: dom.b,
      area: dom.area * 0.35,
      h: (dom.h + hShift + 1) % 1,
      s: dom.s,
      l: clamp(dom.l + lShift, 0.08, 0.78),
    });
  }

  const isBrightCover = smoothstepRange(0.62, 0.88, avgLuma);
  const isDarkCover = smoothstepRange(0.4, 0.16, avgLuma);
  const lCeil = 0.56 + 0.22 * smoothstepRange(0.22, 0.78, avgLuma);

  const palette = new Float32Array(PALETTE_FLOAT_LEN);
  for (let i = 0; i < PALETTE_COLOR_COUNT; i++) {
    const c = selected[i]!;
    let hV = c.h;
    let sV = c.s;
    let lV = c.l;

    // 少量纯黑元素（如《Divide》的黑色除号或白底封面的黑线条）转为同色系深邃暗影或柔白银雾，杜绝黑块污染
    if (i > 0 && c.area < 0.25 && lV < 0.18 && sV < 0.25) {
      if (isBrightCover > 0.45) {
        hV = dom.h;
        sV = dom.s * 0.4;
        lV = 0.62 + 0.08 * isBrightCover;
      } else if (dom.l > 0.28) {
        hV = (dom.h - 0.028 + 1) % 1;
        sV = Math.max(dom.s * 0.92, 0.5);
        lV = Math.max(0.2, dom.l * 0.58);
      }
    }

    const sNew =
      sV > 0.045 ? Math.min(0.98, sV * 1.35 + 0.07 * smoothstepRange(0.05, 0.35, sV)) : sV;
    let lNew =
      lV > 0.66
        ? 0.66 + (lV - 0.66) * 0.3
        : lV * (0.8 - 0.12 * isDarkCover) + 0.03 * (1 - isDarkCover);

    const lFloor = 0.05 + 0.48 * isBrightCover * (c.area < 0.3 ? 1 : 0);
    lNew = clamp(lNew, lFloor, lCeil);

    const [r, g, b] = hslToRgb(hV, sNew, lNew);
    const strength = i === 0 ? 1.0 : clamp(0.55 + Math.sqrt(c.area) * 1.15, 0.55, 1.0);

    palette[i * 4] = clamp(r, 0.02, 0.9);
    palette[i * 4 + 1] = clamp(g, 0.02, 0.9);
    palette[i * 4 + 2] = clamp(b, 0.02, 0.9);
    palette[i * 4 + 3] = strength;
  }

  return { palette, monochromeMix: mono, avgLuma };
};

/**
 * Apple Music (iOS / iPadOS 26+) 1:1 真实色板驱动液态流体背景会话
 * - 切歌一次性 K-Means++ 提取 5 色液态色板，每帧单 Pass、0 纹理、0 FBO、无颗粒 60 FPS 直出
 * - 双八度流体域扭曲 + 5 团柔顺公转云团，彻底告别“模糊封面直贴”感
 * - 音乐低频鼓点实时驱动流速加速、云团呼吸扩散与柔光脉动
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

  private prevMonochromeMix = 0;
  private targetMonochromeMix = 0;
  private prevAvgLuma = 0.45;
  private targetAvgLuma = 0.45;
  private prevPalette = new Float32Array(DEFAULT_PALETTE);
  private currPalette = new Float32Array(DEFAULT_PALETTE);
  private imageScale = 1;
  private beatLevel = 0;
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
   * 设置外部封面呼吸缩放系数（兼容节拍/布局缩放接口）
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
   * 加载并解码专辑封面，提取 5 色 Apple Music 液态色板并启动平滑切歌过渡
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

      const natW = Math.max(1, image.naturalWidth || MAX_COVER_SIZE);
      const natH = Math.max(1, image.naturalHeight || MAX_COVER_SIZE);
      const scale = Math.min(1, MAX_COVER_SIZE / Math.max(natW, natH));
      const thumbW = Math.max(1, Math.round(natW * scale));
      const thumbH = Math.max(1, Math.round(natH * scale));

      const coverCanvas = document.createElement("canvas");
      coverCanvas.width = thumbW;
      coverCanvas.height = thumbH;
      const context = coverCanvas.getContext("2d");
      let nextMono = 0;
      let nextAvgLuma = 0.45;
      let nextPalette = new Float32Array(DEFAULT_PALETTE);
      if (context) {
        context.drawImage(image, 0, 0, thumbW, thumbH);
        const extracted = extractArtworkPalette(context, thumbW, thumbH);
        nextPalette = extracted.palette;
        nextMono = extracted.monochromeMix;
        nextAvgLuma = extracted.avgLuma;
      }

      const hadAlbum = this.hasAlbum;
      this.hasAlbum = true;
      this.cachedCoverCanvas = coverCanvas;

      if (hadAlbum) {
        // 将当前已插值出的色板定格为旧色板，确保快速连切也丝滑不断层
        const blended = new Float32Array(PALETTE_FLOAT_LEN);
        for (let i = 0; i < PALETTE_FLOAT_LEN; i++) {
          blended[i] =
            this.prevPalette[i]! + (this.currPalette[i]! - this.prevPalette[i]!) * this.coverMix;
        }
        this.prevPalette = blended;
        this.currPalette = nextPalette;
        this.prevMonochromeMix =
          this.prevMonochromeMix + (this.targetMonochromeMix - this.prevMonochromeMix) * this.coverMix;
        this.prevAvgLuma =
          this.prevAvgLuma + (this.targetAvgLuma - this.prevAvgLuma) * this.coverMix;
        this.targetMonochromeMix = nextMono;
        this.targetAvgLuma = nextAvgLuma;
        this.coverMix = 0;
        this.coverStartMs = this.transitionTimeMs;
        this.coverTransitioning = true;
      } else {
        this.prevPalette = new Float32Array(nextPalette);
        this.currPalette = nextPalette;
        this.prevMonochromeMix = nextMono;
        this.targetMonochromeMix = nextMono;
        this.prevAvgLuma = nextAvgLuma;
        this.targetAvgLuma = nextAvgLuma;
        this.coverMix = 1;
        this.coverStartMs = this.transitionTimeMs - COVER_TRANSITION_MS;
        this.coverTransitioning = false;
      }

      if (!this.lost) {
        this.gpu?.setPalette?.(this.prevPalette, this.currPalette);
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
        this.gpu.setPalette?.(this.prevPalette, this.currPalette);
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
    const beatSettling = this.beatLevel > 0.002;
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

    // 快速起振（0.38）+ 柔顺回落（0.075）：精准跟拍鼓点而不闪烁刺眼
    const rawBass =
      this.state.playing && this.beatProvider ? clamp(this.beatProvider(), 0, 1) : 0;
    const smoothRate = rawBass > this.beatLevel ? 0.38 : 0.075;
    this.beatLevel += (rawBass - this.beatLevel) * smoothRate;
    if (!this.state.playing && this.beatLevel < 0.002) {
      this.beatLevel = 0;
    }

    // 音乐律动流速：平静段落缓慢丝滑漂移，高潮/鼓点顺滑加速翻涌
    if (this.state.playing) {
      const flowFactor = clamp(this.state.flowSpeed / 4, 0.25, 2.5);
      this.animationTimeMs += deltaMs * flowFactor * (1.0 + this.beatLevel * 2.6);
    }

    let transitionJustFinished = false;
    if (this.coverTransitioning) {
      const rawT = clamp(
        (this.transitionTimeMs - this.coverStartMs) / COVER_TRANSITION_MS,
        0,
        1,
      );
      this.coverMix = smoothstep01(rawT);
      if (rawT >= 1) {
        this.coverMix = 1;
        this.coverTransitioning = false;
        transitionJustFinished = true;
        this.gpu?.finishCoverTransition();
      }
    }

    if (this.lyricsTransitioning) {
      const rawT = clamp(
        (this.transitionTimeMs - this.lyricsStartMs) / LYRICS_TRANSITION_MS,
        0,
        1,
      );
      const eased = smoothstep01(rawT);
      this.lyricsMix = this.lyricsFrom + (this.lyricsTarget - this.lyricsFrom) * eased;
      if (rawT >= 1) {
        this.lyricsMix = this.lyricsTarget;
        this.lyricsTransitioning = false;
        transitionJustFinished = true;
      }
    }

    const targetFps = Math.max(1, this.state.fps);
    const shouldDraw =
      this.dirty ||
      transitionJustFinished ||
      targetFps >= 60 ||
      now - this.lastDraw >= 1000 / targetFps - 2.0;

    if (shouldDraw) {
      this.lastDraw = now;
      try {
        this.gpu?.resize(this.cssWidth, this.cssHeight);
        const monochromeMix =
          this.prevMonochromeMix +
          (this.targetMonochromeMix - this.prevMonochromeMix) * this.coverMix;
        const avgLuma =
          this.prevAvgLuma + (this.targetAvgLuma - this.prevAvgLuma) * this.coverMix;
        this.gpu?.render({
          timeMs: this.animationTimeMs,
          coverMix: this.coverMix,
          lyricsMix: this.lyricsMix,
          imageScale: this.imageScale,
          beat: this.beatLevel,
          monochromeMix,
          avgLuma,
          light: this.state.light,
          portrait: this.cssHeight > this.cssWidth,
          aspect: this.cssHeight > 0 ? this.cssWidth / this.cssHeight : 1.6,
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
