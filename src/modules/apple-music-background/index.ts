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

const MIN_LUMA_BOUND = 255 * 0.11;
const MAX_LUMA_BOUND = 255 * 0.84;
const MAX_RGB_DIST = Math.hypot(255, 255, 255);

/**
 * 保留暗部色彩比例地柔限抬亮单个像素，避免近暗彩色封面向中性灰漂移
 * @param r - 红色通道
 * @param g - 绿色通道
 * @param b - 蓝色通道
 * @param targetLuma - 目标相对亮度
 * @param currentLuma - 当前像素相对亮度
 * @returns 抬亮后的 RGB 三元组
 */
const liftPixelPreservingHue = (
  r: number,
  g: number,
  b: number,
  targetLuma: number,
  currentLuma: number,
): [number, number, number] => {
  if (currentLuma > 8) {
    const scale = Math.min(2.2, targetLuma / currentLuma);
    let nextR = r * scale;
    let nextG = g * scale;
    let nextB = b * scale;
    const scaledLuma = 0.2126 * nextR + 0.7152 * nextG + 0.0722 * nextB;
    if (scaledLuma < targetLuma) {
      const add = targetLuma - scaledLuma;
      nextR += add;
      nextG += add;
      nextB += add;
    }
    return [Math.min(255, nextR), Math.min(255, nextG), Math.min(255, nextB)];
  }
  const lift = targetLuma - currentLuma;
  return [Math.min(255, r + lift), Math.min(255, g + lift), Math.min(255, b + lift)];
};

/**
 * 在写入 GPU 纹理前对封面像素做主色谐和与极值亮度柔限，
 * 避免边缘异色区块引发突兀色差或整体过暗/过亮
 * @param context - 缩略图 2D 上下文
 * @param width - 画布宽度
 * @param height - 画布高度
 */
export const harmonizeArtworkCanvas = (
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
): void => {
  if (
    width <= 0 ||
    height <= 0 ||
    typeof context.getImageData !== "function" ||
    typeof context.putImageData !== "function"
  ) {
    return;
  }
  const imageData = context.getImageData(0, 0, width, height);
  const data = imageData.data;
  const cx = (width - 1) * 0.5;
  const cy = (height - 1) * 0.5;
  const maxRadius = Math.max(1, Math.hypot(cx, cy));

  let weightSum = 0;
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const a = data[idx + 3]!;
      if (a < 16) continue;
      const r = data[idx]!;
      const g = data[idx + 1]!;
      const b = data[idx + 2]!;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
      const centerW = 1 - Math.hypot(x - cx, y - cy) / maxRadius;
      const w = (0.25 + sat) * (0.5 + 0.5 * centerW) * (a / 255);
      weightSum += w;
      rSum += r * w;
      gSum += g * w;
      bSum += b * w;
    }
  }
  if (weightSum <= 0) return;

  let domR = rSum / weightSum;
  let domG = gSum / weightSum;
  let domB = bSum / weightSum;
  const domLuma = 0.2126 * domR + 0.7152 * domG + 0.0722 * domB;
  if (domLuma < MIN_LUMA_BOUND) {
    [domR, domG, domB] = liftPixelPreservingHue(domR, domG, domB, MIN_LUMA_BOUND, domLuma);
  } else if (domLuma > MAX_LUMA_BOUND) {
    const scale = MAX_LUMA_BOUND / Math.max(1, domLuma);
    domR *= scale;
    domG *= scale;
    domB *= scale;
  }

  for (let idx = 0; idx < data.length; idx += 4) {
    if (data[idx + 3]! < 16) continue;
    let r = data[idx]!;
    let g = data[idx + 1]!;
    let b = data[idx + 2]!;
    const distNorm = Math.hypot(r - domR, g - domG, b - domB) / MAX_RGB_DIST;
    if (distNorm > 0.22) {
      const pull = Math.min(0.58, (distNorm - 0.22) * 1.25);
      r += (domR - r) * pull;
      g += (domG - g) * pull;
      b += (domB - b) * pull;
    }
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (luma < MIN_LUMA_BOUND) {
      const targetLuma = luma + (MIN_LUMA_BOUND - luma) * 0.75;
      [r, g, b] = liftPixelPreservingHue(r, g, b, targetLuma, luma);
    } else if (luma > MAX_LUMA_BOUND) {
      const ratio = 1 - (1 - MAX_LUMA_BOUND / Math.max(1, luma)) * 0.6;
      r *= ratio;
      g *= ratio;
      b *= ratio;
    }
    data[idx] = Math.round(Math.max(0, Math.min(255, r)));
    data[idx + 1] = Math.round(Math.max(0, Math.min(255, g)));
    data[idx + 2] = Math.round(Math.max(0, Math.min(255, b)));
  }

  context.putImageData(imageData, 0, 0);
};

/**
 * 独立背景会话：只在可见且需要动画/过渡时请求帧，封面和 GPU 对象均有明确所有者。
 * 500ms 封面过渡和 250ms 歌词模式过渡参考 Lyricify-Backgrounds bdd31b5（Apache-2.0）。
 */
export class AppleMusicBackground {
  readonly canvas = document.createElement("canvas");
  private gpu: BackgroundGpu | undefined;
  private disposed = false;
  private lost = false;
  private failed = false;
  private raf = 0;
  private previousTime = 0;
  private lastDraw = -Infinity;
  private motionTime = 0;
  private transitionTime = 0;
  private coverStart = -500;
  private coverPending = false;
  private modeStart = -250;
  private modeFrom = 1;
  private modeTo = 1;
  private modeMix = 1;
  private dirty = true;
  private imageScale = 1;
  private beatProvider: (() => number) | null = null;
  private image: HTMLImageElement | undefined;
  private artwork: HTMLCanvasElement | undefined;
  private album = "";
  private loadToken = 0;
  private cssWidth = 1;
  private cssHeight = 1;
  private readonly observer: ResizeObserver;
  private state: BackgroundState = {
    visible: true,
    playing: true,
    hasLyrics: true,
    fps: 30,
    flowSpeed: 4,
    renderScale: 0.5,
    light: false,
  };

  constructor(
    container: HTMLElement,
    private readonly variant: BackgroundVariant,
    private readonly onError: (error: Error) => void,
  ) {
    this.canvas.style.cssText = "display:block;width:100%;height:100%;pointer-events:none";
    container.appendChild(this.canvas);
    this.canvas.addEventListener("webglcontextlost", this.contextLost);
    this.canvas.addEventListener("webglcontextrestored", this.contextRestored);
    document.addEventListener("visibilitychange", this.visibilityChanged);
    this.observer = new ResizeObserver(([entry]) => {
      this.cssWidth = entry.contentRect.width;
      this.cssHeight = entry.contentRect.height;
      this.dirty = true;
      this.schedule();
    });
    this.observer.observe(container);
    try {
      this.gpu = new BackgroundGpu(this.canvas, variant);
      const rect = container.getBoundingClientRect();
      this.cssWidth = rect.width;
      this.cssHeight = rect.height;
    } catch (error) {
      this.fail(error);
    }
  }

  /**
   * 同步宿主设置；暂停只冻结运动，已开始的封面/模式过渡仍会结束。
   * @param state - 当前可见性、运动与画质设置
   */
  update(state: BackgroundState): void {
    if (this.disposed) return;
    if (state.hasLyrics !== this.state.hasLyrics) {
      this.modeFrom = this.modeMix;
      this.modeTo = Number(state.hasLyrics);
      this.modeStart = this.transitionTime;
    }
    this.state = { ...state };
    this.dirty = true;
    this.stop();
    this.schedule();
  }

  /**
   * 更新共享锚点缩放（新版与经典版均支持低频节拍响应）
   * @param scale - 宿主频谱分析得出的图像倍率
   */
  setImageScale(scale: number): void {
    if (this.imageScale === scale) return;
    this.imageScale = scale;
    this.dirty = true;
    this.schedule();
  }

  /**
   * 注入单帧节拍倍率采样回调，避免宿主额外开启第二个 RAF 循环
   * @param provider - 每帧返回目标缩放倍率的回调；传 null 解除
   */
  setBeatProvider(provider: (() => number) | null): void {
    this.beatProvider = provider;
    if (!provider && this.imageScale !== 1) {
      this.imageScale = 1;
      this.dirty = true;
      this.schedule();
    }
  }

  /**
   * 解码封面并缩小到 300px；远程链接优先经主进程 fetchRemoteBytes 规避 CORS 污染
   * @param url - 缩略图地址，不应传入 coverOriginal
   */
  async setAlbum(url: string): Promise<void> {
    if (this.disposed || url === this.album) return;
    this.album = url;
    const token = ++this.loadToken;
    if (this.image) this.image.src = "";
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
            // 回退至直接图片解码
          }
        }
      }
      if (this.disposed || token !== this.loadToken) return;
      if (!objectUrl) image.crossOrigin = "anonymous";
      image.decoding = "async";
      image.src = resolvedUrl;
      await image.decode();
      if (this.disposed || token !== this.loadToken) return;
      const artwork = document.createElement("canvas");
      const scale = Math.min(1, 300 / Math.max(image.naturalWidth, image.naturalHeight));
      artwork.width = Math.max(1, Math.round(image.naturalWidth * scale));
      artwork.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const context = artwork.getContext("2d")!;
      context.drawImage(image, 0, 0, artwork.width, artwork.height);
      harmonizeArtworkCanvas(context, artwork.width, artwork.height);
      const hadArtwork = Boolean(this.artwork);
      if (!this.lost) this.gpu?.setCover(artwork);
      // CPU 只保留当前缩略图供上下文恢复；上一张封面仅保留在 GPU，过渡结束即释放。
      this.artwork = artwork;
      this.coverStart = this.transitionTime - (hadArtwork ? 0 : 500);
      this.coverPending = hadArtwork;
      this.dirty = true;
      this.schedule();
    } catch (error) {
      if (!this.disposed && token === this.loadToken)
        this.onError(error instanceof Error ? error : new Error(String(error)));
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
      if (this.artwork) this.gpu.setCover(this.artwork);
      this.coverStart = this.transitionTime - 500;
      this.coverPending = false;
      this.lost = false;
      this.failed = false;
      this.canvas.style.visibility = "";
      this.dirty = true;
      this.schedule();
    } catch (error) {
      this.fail(error);
    }
  };

  /** 停止后清除时间锚点，恢复时不补算隐藏期间的运动。 */
  private stop(): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.previousTime = 0;
    this.lastDraw = -Infinity;
  }

  /** 单一 RAF 所有权，隐藏或无待处理帧时不继续循环。 */
  private schedule(): void {
    if (
      this.raf ||
      this.disposed ||
      this.lost ||
      this.failed ||
      !this.artwork ||
      !this.state.visible ||
      document.hidden ||
      this.cssWidth <= 0 ||
      this.cssHeight <= 0
    )
      return;
    const transitioning = this.coverPending || this.modeMix !== this.modeTo;
    if (this.dirty || this.state.playing || transitioning)
      this.raf = requestAnimationFrame(this.tick);
  }

  private readonly tick = (now: number): void => {
    this.raf = 0;
    const delta = this.previousTime ? now - this.previousTime : 0;
    this.previousTime = now;
    this.transitionTime += delta;
    if (this.state.playing) this.motionTime += delta;
    const interval = 1000 / this.state.fps;
    if (now - this.lastDraw >= interval) {
      // 保留节拍余量，避免 60Hz 浮点时间误差把 30fps 设置降成约 20fps。
      this.lastDraw = Number.isFinite(this.lastDraw)
        ? now - ((now - this.lastDraw) % interval)
        : now;
      try {
        const scale = Math.min(
          this.state.renderScale,
          Math.sqrt(368_640 / Math.max(1, this.cssWidth * this.cssHeight)),
        );
        const width = Math.max(1, Math.round(this.cssWidth * scale));
        const height = Math.max(1, Math.round(this.cssHeight * scale));
        this.gpu?.resize(width, height);
        const currentImageScale = this.beatProvider ? this.beatProvider() : this.imageScale;
        const progress = Math.min(1, (this.transitionTime - this.modeStart) / 250);
        // 对齐参考实现 CSS ease-in-out(.42,0,.58,1)，不是直接对时间做 smoothstep。
        let low = 0,
          high = 1,
          parameter = progress;
        for (let i = 0; i < 12 && progress > 0 && progress < 1; i++) {
          parameter = (low + high) / 2;
          const inverse = 1 - parameter;
          const x =
            3 * inverse * inverse * parameter * 0.42 +
            3 * inverse * parameter * parameter * 0.58 +
            parameter ** 3;
          if (x < progress) low = parameter;
          else high = parameter;
        }
        const eased = parameter * parameter * (3 - 2 * parameter);
        this.modeMix = this.modeFrom + (this.modeTo - this.modeFrom) * eased;
        const coverMix = Math.min(1, (this.transitionTime - this.coverStart) / 500);
        this.gpu?.render({
          timeMs: this.motionTime,
          coverMix,
          lyricsMix: this.modeMix,
          rotationScale: this.state.flowSpeed / 4,
          imageScale: currentImageScale,
          light: this.state.light,
          renderScale: scale,
        });
        if (coverMix === 1) {
          this.gpu?.finishCoverTransition();
          this.coverPending = false;
        }
        this.dirty = false;
      } catch (error) {
        this.fail(error);
      }
    }
    this.schedule();
    // 静止后切换封面应从零开始过渡，不把空闲时间计入首帧。
    if (!this.raf) this.previousTime = 0;
  };

  /**
   * 停止失败管线，交由宿主显示已有纯色底层，不循环重试分配 GPU。
   * @param error - 初始化或帧渲染错误
   */
  private fail(error: unknown): void {
    this.failed = true;
    this.stop();
    this.gpu?.dispose();
    this.gpu = undefined;
    this.canvas.style.visibility = "hidden";
    this.onError(error instanceof Error ? error : new Error(String(error)));
  }

  /** 停止异步工作并释放监听、解码图、GPU 与独立上下文。 */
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
    this.artwork = undefined;
    this.gpu?.dispose();
    this.gpu = undefined;
    this.canvas.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
    this.canvas.remove();
  }
}
