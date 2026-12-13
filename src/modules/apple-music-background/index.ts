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

const clamp = (value: number, min: number, max: number): number => {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
};

const smoothstep01 = (t: number): number => {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
};

/**
 * 换歌时对封面缩略图执行一次性像素级色彩谐和（运行于 CPU，仅 ~300px 缩略图，耗时 < 2ms）：
 * 1. 统计封面加权主色中心、整体单色程度（monochromeMix）与平均亮度（avgLuma）
 * 2. 温和收敛边缘跳脱极值色点，消除局部杂色斑块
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

  // Pass 1：统计主导色中心、整体彩色占比与平均亮度
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3]! < 16) continue;
    const r = data[i]!;
    const g = data[i + 1]!;
    const b = data[i + 2]!;
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const chroma = (maxC - minC) / 255;
    const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

    validCount++;
    lumaSum += luma;
    if (chroma >= 0.085 && luma > 0.05 && luma < 0.94) {
      chromaticCount++;
    }

    const midWeight = 1.0 - Math.abs(luma - 0.5) * 0.65;
    const w = (0.55 + chroma * 0.45) * Math.max(0.2, midWeight);
    sumR += r * w;
    sumG += g * w;
    sumB += b * w;
    weightSum += w;
  }

  const domR = weightSum > 0 ? sumR / weightSum : 96;
  const domG = weightSum > 0 ? sumG / weightSum : 96;
  const domB = weightSum > 0 ? sumB / weightSum : 96;
  const chromaticRatio = validCount > 0 ? chromaticCount / validCount : 0;
  const monochromeMix = clamp(1 - chromaticRatio / 0.14, 0, 1);
  const avgLuma = validCount > 0 ? clamp(lumaSum / validCount, 0.05, 0.95) : 0.45;

  // Pass 2：温和收敛跳脱异色噪点 + 柔限过暗与过曝亮度
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3]! < 16) continue;
    let r = data[i]!;
    let g = data[i + 1]!;
    let b = data[i + 2]!;

    const dr = (r - domR) / 255;
    const dg = (g - domG) / 255;
    const db = (b - domB) / 255;
    const dist = Math.sqrt(dr * dr + dg * dg + db * db);
    if (dist > 0.34) {
      const pull = clamp((dist - 0.34) * 0.72, 0, 0.5);
      r += (domR - r) * pull;
      g += (domG - g) * pull;
      b += (domB - b) * pull;
    }

    const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);

    if (luma < 0.12) {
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
    } else if (luma > 0.84) {
      const targetLuma = 0.84 + (luma - 0.84) * 0.35;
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
 * Apple Music (iOS / iPadOS 26+) 1:1 真实封面流体背景会话
 * - 切歌一次性预模糊 + 每帧单 Pass 128px Catmull-Clark 流体网格直出
 * - 自适应封面亮度深邃调色，彻底避免浅色/白底封面泛白遮挡歌词
 * - 单一 RAF 所有权，隐藏/暂停收敛后自动彻底休眠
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
   * 加载并解码专辑封面，缩放至最长边 <= 300px 后执行色彩谐和并上传 GPU 预模糊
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
      if (context) {
        context.drawImage(image, 0, 0, thumbW, thumbH);
        const stats = harmonizeArtworkCanvas(context, thumbW, thumbH);
        nextMono = stats.monochromeMix;
        nextAvgLuma = stats.avgLuma;
      }

      const hadAlbum = this.hasAlbum;
      this.hasAlbum = true;
      this.cachedCoverCanvas = coverCanvas;

      if (hadAlbum) {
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
        this.prevMonochromeMix = nextMono;
        this.targetMonochromeMix = nextMono;
        this.prevAvgLuma = nextAvgLuma;
        this.targetAvgLuma = nextAvgLuma;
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

    const rawBass =
      this.state.playing && this.beatProvider ? clamp(this.beatProvider(), 0, 1) : 0;
    const smoothRate = rawBass > this.beatLevel ? 0.34 : 0.085;
    this.beatLevel += (rawBass - this.beatLevel) * smoothRate;
    if (!this.state.playing && this.beatLevel < 0.002) {
      this.beatLevel = 0;
    }

    if (this.state.playing) {
      const flowFactor = clamp(this.state.flowSpeed / 4, 0.25, 2.5);
      this.animationTimeMs += deltaMs * flowFactor * (1.0 + this.beatLevel * 1.8);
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
