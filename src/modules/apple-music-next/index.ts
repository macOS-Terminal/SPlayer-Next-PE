import {
  DEFAULT_PARAMS,
  getDefaultPresetIndices,
  getSceneIntensity,
  inferDeviceProfileId,
} from "./config";
import { AppleMusicNextGpuPipeline } from "./renderer";
import { BackdropStateModel, type ComputedUniforms } from "./transition";
import type {
  AppleMusicNextAudioFrame,
  AppleMusicNextAudioSource,
  AppleMusicNextInstance,
  AppleMusicNextOptions,
  AppleMusicNextParams,
  AppleMusicNextScene,
  AppleMusicNextStats,
} from "./types";

const NATIVE_THUMBNAIL_MAX = 128;
const COVER_DECODE_MAX = 300;
const COVER_CACHE_LIMIT = 8;
const NATIVE_STEP_SECONDS = 1 / 60;
const REDUCED_STEP_SECONDS = 1 / 600;
const MAX_SIM_STEPS_PER_FRAME = 8;
const AUDIO_STALE_SECONDS = 0.2;

/**
 * 将任意封面源绘制成原生 128px 上限纹理画布
 * 尺寸规则对应原生 sub_1cf357d84：w = min(nw, 128)，h = min(nh, 128)
 */
const drawNativeThumbnail = (
  source: HTMLImageElement | HTMLCanvasElement | ImageBitmap,
): HTMLCanvasElement => {
  const naturalW =
    source instanceof HTMLImageElement ? source.naturalWidth || source.width : source.width;
  const naturalH =
    source instanceof HTMLImageElement ? source.naturalHeight || source.height : source.height;
  const w = Math.max(1, Math.min(NATIVE_THUMBNAIL_MAX, naturalW || NATIVE_THUMBNAIL_MAX));
  const h = Math.max(1, Math.min(NATIVE_THUMBNAIL_MAX, naturalH || NATIVE_THUMBNAIL_MAX));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.drawImage(source, 0, 0, w, h);
  }
  return canvas;
};

const decodeBitmapFromBlob = async (blob: Blob): Promise<ImageBitmap> => {
  try {
    return await createImageBitmap(blob, {
      resizeWidth: COVER_DECODE_MAX,
      resizeHeight: COVER_DECODE_MAX,
      resizeQuality: "medium",
    });
  } catch {
    return createImageBitmap(blob);
  }
};

const loadImageElement = (url: string): Promise<HTMLImageElement> =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("封面图片加载失败"));
    img.src = url;
  });

/**
 * Apple Music Next 动态背景实例
 * 复刻 iOS 27.3 24C69 MediaCoreUI CompositeRenderer 三 Pass 管线与 CPU 过渡状态机
 * 提供 init、setCover、setScene、updateParams、setPlaying、resize、renderNow、getStats、dispose 接口
 */
export class AppleMusicNext implements AppleMusicNextInstance {
  private readonly container: HTMLElement;
  private readonly options: AppleMusicNextOptions;
  private params: AppleMusicNextParams;
  private readonly state = new BackdropStateModel(getSceneIntensity(DEFAULT_PARAMS.scene));

  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private pipeline: AppleMusicNextGpuPipeline | null = null;
  private fallbackEl: HTMLDivElement | null = null;
  private fallbackActiveIndex = 0;

  private rafId = 0;
  private lastTickMs = 0;
  private simAccumulator = 0;
  private lastRenderMs = 0;
  private readonly fpsWindow: number[] = [];
  private readonly cpuWindow: number[] = [];
  private frameCount = 0;

  private initialized = false;
  private disposed = false;
  private contextLost = false;
  private contextLossCount = 0;
  private playing = true;
  private audioPlaying = true;
  private dirty = true;

  private coverToken = 0;
  private currentCoverUrl = "";
  private readonly coverCache = new Map<string, HTMLCanvasElement>();
  private readonly lastUploadedCanvas: { current: HTMLCanvasElement | null } = {
    current: null,
  };

  private lastAudioSeq = 0;
  private lastAudioPushSeconds = 0;
  private unsubscribeAudio: (() => void) | null = null;

  private compactPreset = 0;
  private widePreset = 0;

  private stats: AppleMusicNextStats;

  constructor(container: HTMLElement, options: AppleMusicNextOptions = {}) {
    this.container = container;
    this.options = options;
    this.params = { ...DEFAULT_PARAMS, ...options.params };
    this.stats = {
      fps: 0,
      cpuFrameMs: 0,
      frameCount: 0,
      drawableWidth: 0,
      drawableHeight: 0,
      blurTargetWidth: 0,
      blurTargetHeight: 0,
      estimatedGpuMemoryMb: 0,
      contextLossCount: 0,
      fallback: false,
      activeDeviceId: "iPhone19,7",
    };
    const presets = this.resolvePresets(this.params.presetSeed);
    this.compactPreset = presets.compact;
    this.widePreset = presets.wide;

    this.init();
  }

  /** 初始化 DOM、WebGL2 管线、事件监听并启动渲染 */
  init(): void {
    if (this.initialized || this.disposed) return;
    this.initialized = true;

    if (getComputedStyle(this.container).position === "static") {
      this.container.style.position = "relative";
    }

    this.canvas = document.createElement("canvas");
    this.canvas.style.cssText =
      "position:absolute;left:0;top:0;width:100%;height:100%;display:block;pointer-events:none;";
    this.canvas.addEventListener("webglcontextlost", this.handleContextLost, false);
    this.canvas.addEventListener("webglcontextrestored", this.handleContextRestored, false);
    this.container.appendChild(this.canvas);

    document.addEventListener("visibilitychange", this.handleVisibilityChange, false);
    window.addEventListener("resize", this.handleWindowResize, { passive: true });

    this.initPipeline();
    if (this.options.subscribeAudio) {
      this.unsubscribeAudio = this.options.subscribeAudio(() => {
        this.dirty = true;
      });
    }
    this.resize();
    this.updateStateParams();
    this.lastUniforms = this.state.advance(
      0,
      this.params.darkMode,
      this.stats.drawableWidth || 1,
      this.stats.drawableHeight || 1,
      this.params,
    );
    this.requestTick();
  }

  private initPipeline(): void {
    if (!this.canvas) return;
    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = this.canvas.getContext("webgl2", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: this.options.preserveDrawingBuffer === true,
        powerPreference: "low-power",
      });
    } catch (error) {
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
    }

    if (!gl) {
      this.pipeline = null;
      this.gl = null;
      this.stats.fallback = true;
      this.ensureFallbackDom();
      return;
    }

    try {
      const floatExt = gl.getExtension("EXT_color_buffer_float");
      if (!floatExt) {
        throw new Error("当前设备不支持 EXT_color_buffer_float 离屏半精度渲染");
      }
      this.pipeline?.dispose();
      this.pipeline = new AppleMusicNextGpuPipeline(gl, floatExt);
      this.gl = gl;
      this.stats.fallback = false;
      if (this.fallbackEl) {
        this.fallbackEl.style.display = "none";
      }
      if (this.lastUploadedCanvas.current) {
        this.pipeline.uploadCoverCanvas(this.lastUploadedCanvas.current);
      } else {
        this.pipeline.uploadPlaceholderCover();
      }
      this.pipeline.resizeOffscreen(
        Math.max(1, this.canvas.width),
        Math.max(1, this.canvas.height),
        this.params.detailLevel,
      );
      this.dirty = true;
    } catch (error) {
      this.pipeline?.dispose();
      this.pipeline = null;
      this.gl = null;
      this.stats.fallback = true;
      this.ensureFallbackDom();
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private ensureFallbackDom(): void {
    if (this.fallbackEl || this.disposed) return;
    if (this.canvas) this.canvas.style.opacity = "0";
    const root = document.createElement("div");
    root.style.cssText =
      "position:absolute;inset:0;overflow:hidden;pointer-events:none;background:#14141c;";
    for (let i = 0; i < 2; i++) {
      const layer = document.createElement("div");
      layer.style.cssText =
        "position:absolute;inset:-15%;background-size:cover;background-position:center;" +
        `filter:blur(90px) saturate(1.8);opacity:${i === 0 ? 1 : 0};transition:opacity 0.8s ease;`;
      root.appendChild(layer);
    }
    this.container.appendChild(root);
    this.fallbackEl = root;
    this.fallbackActiveIndex = 0;
    if (this.currentCoverUrl) {
      this.setFallbackCover(this.currentCoverUrl);
    }
  }

  private setFallbackCover(url: string): void {
    if (!this.fallbackEl || this.fallbackEl.style.display === "none") return;
    const layers = this.fallbackEl.children;
    if (layers.length < 2) return;
    const next = this.fallbackActiveIndex === 0 ? 1 : 0;
    const nextEl = layers[next] as HTMLDivElement;
    const prevEl = layers[this.fallbackActiveIndex] as HTMLDivElement;
    nextEl.style.backgroundImage = url ? `url("${url.replace(/"/g, "%22")}")` : "none";
    nextEl.style.backgroundColor = url ? "transparent" : "#8e8e93";
    nextEl.style.opacity = "1";
    prevEl.style.opacity = "0";
    this.fallbackActiveIndex = next;
  }

  /**
   * 更新封面，支持 URL、图片元素、画布与 ImageBitmap
   * @param source - 封面来源
   * @param animated - 是否使用原生 0.8s 交叉淡化，默认 true
   */
  setCover(
    source: string | HTMLImageElement | HTMLCanvasElement | ImageBitmap | null,
    animated = true,
  ): void {
    if (this.disposed) return;
    const token = ++this.coverToken;

    if (!source) {
      this.currentCoverUrl = "";
      this.lastUploadedCanvas.current = null;
      if (this.pipeline) {
        this.pipeline.uploadPlaceholderCover();
        this.state.beginImageTransition(false);
      }
      this.setFallbackCover("");
      this.dirty = true;
      this.requestTick();
      return;
    }

    if (typeof source === "string") {
      this.currentCoverUrl = source;
      this.setFallbackCover(source);
      const cached = this.coverCache.get(source);
      if (cached) {
        this.coverCache.delete(source);
        this.coverCache.set(source, cached);
        this.applyThumbnail(cached, animated);
        return;
      }
      void this.loadUrlThumbnail(source)
        .then((canvas) => {
          if (this.disposed || token !== this.coverToken) return;
          this.cacheThumbnail(source, canvas);
          this.applyThumbnail(canvas, animated);
        })
        .catch((error: unknown) => {
          if (this.disposed || token !== this.coverToken) return;
          this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
        });
      return;
    }

    this.applyThumbnail(drawNativeThumbnail(source), animated);
  }

  private async loadUrlThumbnail(url: string): Promise<HTMLCanvasElement> {
    if (url.startsWith("data:") || url.startsWith("blob:")) {
      try {
        const res = await fetch(url);
        const bitmap = await decodeBitmapFromBlob(await res.blob());
        const canvas = drawNativeThumbnail(bitmap);
        bitmap.close();
        return canvas;
      } catch {
        return drawNativeThumbnail(await loadImageElement(url));
      }
    }
    try {
      const res = await fetch(url, { mode: "cors" });
      if (!res.ok) throw new Error(`封面请求失败 ${res.status}`);
      const bitmap = await decodeBitmapFromBlob(await res.blob());
      const canvas = drawNativeThumbnail(bitmap);
      bitmap.close();
      return canvas;
    } catch {
      const img = await loadImageElement(url);
      return drawNativeThumbnail(img);
    }
  }

  private cacheThumbnail(url: string, canvas: HTMLCanvasElement): void {
    this.coverCache.set(url, canvas);
    while (this.coverCache.size > COVER_CACHE_LIMIT) {
      const oldest = this.coverCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.coverCache.delete(oldest);
    }
  }

  private applyThumbnail(canvas: HTMLCanvasElement, animated: boolean): void {
    this.lastUploadedCanvas.current = canvas;
    if (this.pipeline) {
      this.pipeline.uploadCoverCanvas(canvas);
      this.state.beginImageTransition(animated);
    }
    this.dirty = true;
    this.requestTick();
  }

  /** 切换四状态场景 */
  setScene(scene: AppleMusicNextScene): void {
    if (this.params.scene === scene) return;
    this.params.scene = scene;
    this.updateStateParams();
    this.dirty = true;
    this.requestTick();
  }

  /** 热更新任意参数 */
  updateParams(partial: Partial<AppleMusicNextParams>): void {
    if (this.disposed) return;
    const prevDetail = this.params.detailLevel;
    const prevScene = this.params.scene;
    const prevStyle = this.params.style;
    const prevSeed = this.params.presetSeed;
    for (const [key, value] of Object.entries(partial)) {
      if (value !== undefined) {
        (this.params as unknown as Record<string, unknown>)[key] = value;
      }
    }

    if (prevSeed !== this.params.presetSeed || partial.deviceProfile !== undefined) {
      const presets = this.resolvePresets(this.params.presetSeed);
      this.compactPreset = presets.compact;
      this.widePreset = presets.wide;
    }
    if (prevScene !== this.params.scene || prevStyle !== this.params.style) {
      this.updateStateParams();
    }
    if (prevDetail !== this.params.detailLevel || partial.renderScale !== undefined) {
      this.resize();
    }
    if (this.state.crossfadeDuration !== this.params.crossfadeDuration) {
      this.state.setCrossfadeDuration(this.params.crossfadeDuration);
    }
    this.dirty = true;
    this.requestTick();
  }

  /** 更新播放状态：暂停时冻结仿真，音频停止时让节拍平滑衰减归零 */
  setPlaying(playing: boolean, audioPlaying = playing): void {
    this.playing = playing;
    this.audioPlaying = audioPlaying;
    if (!playing) {
      this.state.spectrum.pushSilenceReport();
    }
    this.dirty = true;
    this.requestTick();
  }

  private resolvePresets(seed: number): { compact: number; wide: number } {
    const deviceId =
      this.params.deviceProfile === "auto"
        ? inferDeviceProfileId(
            (this.stats.drawableWidth || 1) / (this.stats.drawableHeight || 1),
            false,
          )
        : this.params.deviceProfile;
    return getDefaultPresetIndices(deviceId, seed);
  }

  private updateStateParams(): void {
    const { drawableW, drawableH } = this.getDrawableSize();
    this.state.setIntensity(getSceneIntensity(this.params.scene));
    this.state.setStyle(this.params.style, drawableW, drawableH);
    this.state.setCrossfadeDuration(this.params.crossfadeDuration);
  }

  private cachedSize = { cssW: 1, cssH: 1, drawableW: 1, drawableH: 1 };

  /** 读取缓存的容器尺寸（避免每帧读取 clientWidth/clientHeight 触发布局同步） */
  private getDrawableSize(): { cssW: number; cssH: number; drawableW: number; drawableH: number } {
    return this.cachedSize;
  }

  /** 仅在 resize / 初始化 / 参数变更时实测 DOM 尺寸并更新缓存 */
  private measureDrawableSize(): {
    cssW: number;
    cssH: number;
    drawableW: number;
    drawableH: number;
  } {
    const cssW = Math.max(1, this.container.clientWidth || window.innerWidth || 1);
    const cssH = Math.max(1, this.container.clientHeight || window.innerHeight || 1);
    const rawDpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    // 大半径模糊流体背景（blur 85–200pt）无高频纹理，将输出画布长边收敛在 960px 内，
    // 在核显上降低 4×–6× Pass 3（3D LUT 三线性查找）像素填充与合成器拷帧带宽，视觉观感与全分辨率完全一致
    const dpr = Math.min(1.0, rawDpr);
    const scaleFactor = this.params.renderScale;
    let drawableW = Math.max(1, Math.round(cssW * dpr * scaleFactor));
    let drawableH = Math.max(1, Math.round(cssH * dpr * scaleFactor));
    const maxEdge = Math.round(960 * Math.max(0.5, scaleFactor));
    const curMax = Math.max(drawableW, drawableH);
    if (curMax > maxEdge) {
      const k = maxEdge / curMax;
      drawableW = Math.max(1, Math.round(drawableW * k));
      drawableH = Math.max(1, Math.round(drawableH * k));
    }
    this.cachedSize = { cssW, cssH, drawableW, drawableH };
    return this.cachedSize;
  }

  /** 重算画布 drawable 尺寸与离屏模糊目标 */
  resize(): void {
    if (this.disposed) return;
    const { drawableW, drawableH } = this.measureDrawableSize();
    this.stats.drawableWidth = drawableW;
    this.stats.drawableHeight = drawableH;
    this.stats.activeDeviceId =
      this.params.deviceProfile === "auto"
        ? inferDeviceProfileId(drawableW / drawableH, false)
        : this.params.deviceProfile;
    if (this.canvas) {
      if (this.canvas.width !== drawableW || this.canvas.height !== drawableH) {
        this.canvas.width = drawableW;
        this.canvas.height = drawableH;
      }
    }
    if (this.pipeline) {
      this.pipeline.resizeOffscreen(drawableW, drawableH, this.params.detailLevel);
      const off = this.pipeline.getOffscreenSize();
      this.stats.blurTargetWidth = off.w;
      this.stats.blurTargetHeight = off.h;
      this.stats.estimatedGpuMemoryMb = this.pipeline.getEstimatedGpuMemoryMb();
    }
    this.dirty = true;
    this.requestTick();
  }

  /**
   * 手动渲染一帧（确定性同步推进指定仿真步数后绘制一次，不依赖 RAF）
   * @param advanceFrames - 绘制前推进的基准仿真步数（默认 0）
   */
  renderNow(advanceFrames = 0): void {
    if (this.disposed) return;
    const steps = Math.max(0, Math.min(600, Math.floor(advanceFrames)));
    const stepDt = this.params.reducedMotion ? REDUCED_STEP_SECONDS : NATIVE_STEP_SECONDS;
    for (let i = 0; i < steps; i++) {
      if (!this.params.paused) {
        this.consumeAudio(this.simClockSeconds + i * stepDt);
      }
      this.simClockSeconds += stepDt;
      this.lastUniforms = this.state.advance(
        stepDt,
        this.params.darkMode ||
          (typeof document !== "undefined" && document.documentElement.classList.contains("dark")),
        this.stats.drawableWidth || 1,
        this.stats.drawableHeight || 1,
        this.params,
      );
    }
    this.dirty = false;
    this.drawFrame();
  }

  private simClockSeconds = 0;

  private drawFrame(): void {
    if (!this.pipeline || this.contextLost || this.stats.fallback) {
      return;
    }
    const { cssW, cssH, drawableW, drawableH } = this.getDrawableSize();
    if (!this.lastUniforms) return;
    const shouldBlit = this.state.consumeBlitToDest();
    this.pipeline.renderFrame(
      this.lastUniforms,
      drawableW,
      drawableH,
      cssW,
      cssH,
      this.compactPreset,
      this.widePreset,
      this.params.warpStrength,
      this.params.colorGradingStrength,
      this.params.blurStrength,
      shouldBlit,
    );
    this.frameCount++;
    this.stats.frameCount = this.frameCount;
  }

  private lastUniforms: ComputedUniforms | null = null;

  private requestTick(): void {
    if (this.disposed || this.rafId !== 0) return;
    if (!this.params.visible || this.contextLost) return;
    if (typeof document !== "undefined" && document.hidden) return;
    this.rafId = requestAnimationFrame(this.tick);
  }

  private tick = (nowMs: number): void => {
    this.rafId = 0;
    if (this.disposed || !this.params.visible || this.contextLost) return;
    if (typeof document !== "undefined" && document.hidden) return;

    const frozen = this.params.paused || !this.playing;
    const rawDelta = this.lastTickMs > 0 ? (nowMs - this.lastTickMs) / 1000 : NATIVE_STEP_SECONDS;
    this.lastTickMs = nowMs;

    const cpuStart = performance.now();
    const stepDt = this.params.reducedMotion ? REDUCED_STEP_SECONDS : NATIVE_STEP_SECONDS;
    if (!frozen) {
      this.consumeAudio(nowMs / 1000);
      this.simAccumulator = Math.min(
        this.simAccumulator + rawDelta,
        stepDt * MAX_SIM_STEPS_PER_FRAME,
      );
      const isDark =
        this.params.darkMode ||
        (typeof document !== "undefined" && document.documentElement.classList.contains("dark"));
      while (this.simAccumulator >= stepDt - 1e-6) {
        this.lastUniforms = this.state.advance(
          stepDt,
          isDark,
          this.stats.drawableWidth || 1,
          this.stats.drawableHeight || 1,
          this.params,
        );
        this.simAccumulator -= stepDt;
      }
    } else {
      this.simAccumulator = 0;
      this.state.spectrum.stepFrame();
      // 冻结画面时仍推进封面交叉淡化并按真实帧间隔收敛，避免 rawTexMix 永远 < 1 卡死在半过渡态并空转 RAF
      if (this.state.rawTexMix < 1) {
        this.state.stepCoverTransition(Math.min(Math.max(rawDelta, 0), 0.1));
      }
    }

    const shouldDraw = !frozen || this.dirty || this.state.rawTexMix < 1;
    if (shouldDraw) {
      this.dirty = false;
      this.drawFrame();
      const frameDelta = this.lastRenderMs > 0 ? nowMs - this.lastRenderMs : 0;
      this.lastRenderMs = nowMs;
      if (frameDelta > 0) {
        this.fpsWindow.push(frameDelta);
        if (this.fpsWindow.length > 30) this.fpsWindow.shift();
      }
      const cpuCost = performance.now() - cpuStart;
      this.cpuWindow.push(cpuCost);
      if (this.cpuWindow.length > 30) this.cpuWindow.shift();
      if (this.fpsWindow.length > 0) {
        const avgDelta = this.fpsWindow.reduce((sum, v) => sum + v, 0) / this.fpsWindow.length;
        this.stats.fps = avgDelta > 0 ? 1000 / avgDelta : 0;
      }
      if (this.cpuWindow.length > 0) {
        this.stats.cpuFrameMs =
          this.cpuWindow.reduce((sum, v) => sum + v, 0) / this.cpuWindow.length;
      }
    }

    if (!frozen || this.dirty || this.state.rawTexMix < 1) {
      this.requestTick();
    } else {
      this.lastTickMs = 0;
    }
  };

  private consumeAudio(nowSeconds: number): void {
    if (!this.options.audioSource) return;
    if (!this.params.beatEnabled || !this.audioPlaying) {
      if (nowSeconds - this.lastAudioPushSeconds > AUDIO_STALE_SECONDS) {
        this.state.spectrum.pushSilenceReport();
        this.lastAudioPushSeconds = nowSeconds;
      }
      return;
    }
    let frame: AppleMusicNextAudioFrame | null = null;
    try {
      frame = this.options.audioSource();
    } catch {
      frame = null;
    }
    if (!frame) return;
    if (frame.sequence !== this.lastAudioSeq) {
      this.lastAudioSeq = frame.sequence;
      this.lastAudioPushSeconds = nowSeconds;
      this.state.spectrum.pushBandReport(
        frame.bands,
        frame.powerLevel,
        this.params.beatSensitivity,
      );
    } else if (nowSeconds - this.lastAudioPushSeconds > AUDIO_STALE_SECONDS) {
      this.state.spectrum.pushSilenceReport();
      this.lastAudioPushSeconds = nowSeconds;
    }
  }

  private handleContextLost = (event: Event): void => {
    event.preventDefault();
    this.contextLost = true;
    this.contextLossCount++;
    this.stats.contextLossCount = this.contextLossCount;
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    if (this.fallbackEl) this.fallbackEl.style.display = "block";
    this.setFallbackCover(this.currentCoverUrl);
    if (this.canvas) this.canvas.style.opacity = "0";
  };

  private handleContextRestored = (): void => {
    this.contextLost = false;
    if (this.canvas) this.canvas.style.opacity = "1";
    this.initPipeline();
    if (this.pipeline && this.lastUploadedCanvas.current) {
      this.pipeline.uploadCoverCanvas(this.lastUploadedCanvas.current);
      this.state.beginImageTransition(false);
    }
    this.resize();
    this.dirty = true;
    this.lastTickMs = 0;
    this.requestTick();
  };

  private handleVisibilityChange = (): void => {
    if (document.hidden) {
      if (this.rafId !== 0) {
        cancelAnimationFrame(this.rafId);
        this.rafId = 0;
      }
      this.state.spectrum.reset();
      this.lastTickMs = 0;
    } else {
      this.dirty = true;
      this.requestTick();
    }
  };

  private handleWindowResize = (): void => {
    this.resize();
  };

  /** 获取性能与运行状态快照 */
  getStats(): AppleMusicNextStats {
    return { ...this.stats };
  }

  /** 释放全部资源（幂等） */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.coverToken++;
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    document.removeEventListener("visibilitychange", this.handleVisibilityChange, false);
    window.removeEventListener("resize", this.handleWindowResize);

    if (this.unsubscribeAudio) {
      this.unsubscribeAudio();
      this.unsubscribeAudio = null;
    }

    if (this.canvas) {
      this.canvas.removeEventListener("webglcontextlost", this.handleContextLost, false);
      this.canvas.removeEventListener("webglcontextrestored", this.handleContextRestored, false);
    }
    if (this.pipeline) {
      this.pipeline.dispose();
      this.pipeline = null;
    }
    if (this.gl) {
      // 不主动调用 WEBGL_lose_context.loseContext()：组件切换/重挂载时强制丢失上下文会触发浏览器 GPU 通道重置，
      // 可能波及其他仍在运行的 WebGL 画布并引发偶发全黑；GL 对象已在上方逐一删除，上下文随 canvas 回收
      this.gl = null;
    }
    if (this.canvas) {
      this.canvas.remove();
      this.canvas = null;
    }
    if (this.fallbackEl) {
      this.fallbackEl.remove();
      this.fallbackEl = null;
    }
    this.coverCache.clear();
    this.lastUploadedCanvas.current = null;
    this.state.spectrum.reset();
  }
}

/**
 * 创建 Apple Music Next 背景实例（工厂函数）
 * @param container - 挂载容器元素
 * @param options - 初始化参数、音频源与错误回调
 * @returns 实现 AppleMusicNextInstance 的渲染实例
 */
export const createAppleMusicNext = (
  container: HTMLElement,
  options?: AppleMusicNextOptions,
): AppleMusicNextInstance => new AppleMusicNext(container, options);

export type { AppleMusicNextAudioSource };
export * from "./types";
export {
  DEFAULT_PARAMS,
  DEVICE_PROFILES,
  DEVICE_PROFILE_IDS,
  computeNativeEnv,
  getDeviceSceneConfig,
  resolveAppleMusicNextScene,
} from "./config";
