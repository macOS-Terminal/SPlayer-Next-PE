import { computeBilinearGaussianKernel, type BilinearGaussianKernel } from "./blur-kernel";
import type { BackgroundVariant } from "./mesh";
import { createMesh } from "./mesh";
import {
  layerFragment,
  layerVertex,
  blurFragment,
  warpFragment,
  warpVertex,
  screenVertex,
  fluidVertex,
  fluidFragment,
  reverseArtworkFillVertex,
  reverseRotationVertex,
  reverseRotationFragment,
  reverseBlurFragment,
  reversePinchVertex,
  reverseMaterialFragment,
  reversePinchFragment,
  webRotationVertex,
  webBlurHFragment,
  webOutputFragment,
  deviceModernBlurFragment,
} from "./shaders";

/** modern 输出画布最长边上限（平衡清晰度与显存） */
const MAX_OUTPUT_SIZE = 1440;
/** 逆向版与网页版输出画布最长边上限（适配核显与 AMLL 共存） */
const MAX_OPTIMIZED_OUTPUT_SIZE = 640;
/** 输出画布最短边下限 */
const MIN_OUTPUT_SIZE = 160;
/** classic 固定 256×256 缓冲区 */
const CLASSIC_BUFFER_SIZE = 256;

/** Apple Music(真机向) 双线性预计算高斯核单侧最大采样对数 */
const MAX_DEVICE_MODERN_BLUR_PAIRS = 48;

/** modern 模糊缓冲的相对分辨率 */
const BLUR_DOWNSAMPLE = 4;
/** 高斯 sigma 相对视口宽度的比例（歌词态） */
const BLUR_RATIO_LYRICS = 0.15;
/** 高斯 sigma 相对视口宽度的比例（纯封面态，比歌词态更糊） */
const BLUR_RATIO_IDLE = 0.22;
/** 采样半径上限（= 3σ 的硬上限，避免极端尺寸下循环过长） */
const MAX_BLUR_RADIUS = 512;

/** 逆向版与网页版共用的基准模糊下采样常量（与 apple-music-bg crate 保持一致） */
const REVERSE_BLUR_SURFACE_DOWNSAMPLE = 4.0;
const REVERSE_GAUSSIAN_KERNEL_SIGMA = 42.5;
const REVERSE_LYRICS_BLUR_SIGMA = 42.5;
const REVERSE_ORDINARY_BLUR_SIGMA = 80.0;
const WEB_BLUR_STRENGTH = 100.0;
const REVERSE_BACKDROP_DOWNSAMPLE =
  REVERSE_BLUR_SURFACE_DOWNSAMPLE * (WEB_BLUR_STRENGTH / REVERSE_GAUSSIAN_KERNEL_SIGMA);
const MIN_REVERSE_BLUR_SIZE = 28;
const REVERSE_DARK_SCRIM_ALPHA = 0.4;
const REVERSE_LIGHT_SCRIM_ALPHA = 1.0 / 3.0;

/** 歌词态饱和度外插倍率（AM exciting 档 2.4） */
const SATURATION_LYRICS = 3.0;
/** 纯封面态饱和度外插倍率（AM subdued 档 2.9） */
const SATURATION_IDLE = 3.4;
/** 底层黑色 scrim（压暗封面，再靠饱和度外插拉回彩度） */
const LAYER_SCRIM = 0.2;
/** 逐层递增的 scrim 步长，让后绘制的层比底层略暗 */
const LAYER_SCRIM_STEP = 0.0075;
/** 逐层不透明度：底层铺满后，上层以半透明方式叠合 */
const LAYER_OPACITY = [1, 0.55, 0.45] as const;

/** 输出亮度（AM 的 brightness 参数） */
const BRIGHTNESS = 0.95;
/** 是否启用 AM 的色相整平（红 / 蓝两段收敛） */
const USE_GRADE = 1;
/** 收尾饱和度倍率（在模糊之后应用） */
const FINAL_SATURATE = 1;
/** 白 scrim：AM 用 10% 白把整体推向奶感 */
const WHITE_SCRIM = 0.05;
/** 浅色模式下额外叠加的白 scrim（保证浅色主题下白字/深字对比度） */
const WHITE_SCRIM_LIGHT = 0.04;

/** 低频节拍对三层封面整体缩放的贡献（AM 用 m² × 0.33） */
const BEAT_SCALE = 0.33;
/** 基础对比度（AM 在图层合成时以 0.5 为轴轻微提对比） */
const BASE_CONTRAST = 1;
/** 低频节拍对对比度的贡献（AM 用 1 + m × 0.076） */
const BEAT_CONTRAST = 0.076;
/** 高频节拍对饱和度的贡献（AM 用 s + m × 0.166） */
const BEAT_SATURATION = 0.166;

/** 网格形变往复周期（毫秒）：缓速正弦往复，避免肉眼可辨的周期感 */
const WARP_PERIOD_MS = 26000;
/** 形变往复的下限：两端都保留明显推挤，不停在「无变形」状态 */
const MESH_PINCH_MIN = 0.45;
/** 形变往复的上限 */
const MESH_PINCH_MAX = 1;
/** 网格放大留边，保证形变收缩时四角不露底 */
const MESH_PADDING = 1.1;

/** 三个封面实例：边长（视口宽度的倍数）、初始偏移（四边形单位）、自旋周期（秒）、父级 */
const LAYERS = [
  { size: 1.4, x: 0, y: 0, period: 120, parent: -1 },
  { size: 0.7, x: -0.25, y: 0.15, period: 70, parent: -1 },
  { size: 0.7, x: 0.7, y: 0.7, period: 90, parent: 0 },
] as const;

const TAU = Math.PI * 2;

/** classic 变体在无封面时的兜底 4 色 */
const DEFAULT_CLASSIC_COLORS = new Float32Array([
  0.09, 0.09, 0.13, 0.42, 0.36, 0.58, 0.16, 0.5, 0.53, 0.72, 0.46, 0.32,
]);

export interface Frame {
  /** 累计动画时间（毫秒） */
  timeMs: number;
  /** 切歌交叉淡入进度（0 = 旧封面，1 = 新封面） */
  coverMix: number;
  /** 歌词/封面模式过渡进度（0 = 纯封面，1 = 歌词态） */
  lyricsMix: number;
  /** 封面呼吸缩放系数（基准 1.0，叠加节拍与外部缩放） */
  imageScale: number;
  /** 平滑后的音频低频节拍能量（0~1） */
  beat: number;
  /** 当前封面单色/低饱和程度（0 = 彩色，1 = 黑白），classic 使用 */
  monochromeMix: number;
  /** 当前封面平均亮度（0~1），classic 使用 */
  avgLuma: number;
  /** 是否浅色模式 */
  light: boolean;
  /** 是否竖屏布局 */
  portrait: boolean;
  /** 视口宽高比 */
  aspect?: number;
  /** 逻辑 CSS 宽度（逆向版与网页版用于分辨率无关的模糊与 Twist 换算） */
  logicalWidth?: number;
  /** 逻辑 CSS 高度（逆向版与网页版用于分辨率无关的模糊与 Twist 换算） */
  logicalHeight?: number;
  /** 图层旋转速度倍率（逆向版与网页版使用） */
  rotationScale?: number;
  /** Apple Music 经典版（classic）4 色安全 sRGB 调色板（12 个 0~1 浮点数） */
  classicColors?: Float32Array;
}

/** 一个离屏渲染目标 */
interface RenderTarget {
  framebuffer: WebGLFramebuffer;
  texture: WebGLTexture;
  width: number;
  height: number;
  isFloat: boolean;
}

/**
 * Apple Music 多模式 WebGL2 渲染器：
 * - `modern`：原有 Apple Music 多层旋转 + 高斯模糊 + 网格扭曲管线
 * - `classic`：原有 256×256 单 Pass 4 色域扭曲流体管线
 * - `reverse`：Apple Music(逆向) 1:1 复刻管线（铺底 + 3 层旋转 + 9.4× 下采样 77 对高斯核 + Catmull-Clark 网格形变 + 材质链）
 * - `web`：Apple Music网页版 1:1 复刻管线（4 层旋转绕转 + Twist 扭曲 + 100px 模糊 + saturation 2.75）
 */
export class BackgroundGpu {
  private readonly gl: WebGL2RenderingContext;
  private readonly variant: BackgroundVariant;

  /** 全屏矩形 VAO / VBO（classic 与通用通道） */
  private readonly vao: WebGLVertexArrayObject;
  private readonly vbo: WebGLBuffer;

  // 各变体按需编译的着色器程序
  private layerProgram: WebGLProgram | undefined;
  private blurProgram: WebGLProgram | undefined;
  private warpProgram: WebGLProgram | undefined;
  private deviceModernBlurProgram: WebGLProgram | undefined;
  private deviceModernFlatProgram: WebGLProgram | undefined;
  private classicProgram: WebGLProgram | undefined;
  private reverseFillProgram: WebGLProgram | undefined;
  private reverseRotationProgram: WebGLProgram | undefined;
  private reverseBlurProgram: WebGLProgram | undefined;
  private reverseMaterialProgram: WebGLProgram | undefined;
  private reversePinchProgram: WebGLProgram | undefined;
  private webRotationProgram: WebGLProgram | undefined;
  private webBlurHProgram: WebGLProgram | undefined;
  private webOutputProgram: WebGLProgram | undefined;

  // 封面双缓冲纹理（切歌交叉淡入时同时在用）
  private readonly artTextures: Array<WebGLTexture | undefined> = [undefined, undefined];
  private frontIndex = 0;
  private hasCover = false;

  // 形变网格（随横竖屏与曲目切换重建）
  private meshVao: WebGLVertexArrayObject | undefined;
  private meshVbo: WebGLBuffer | undefined;
  private meshIbo: WebGLBuffer | undefined;
  private meshIndexCount = 0;
  private meshPortrait: boolean | undefined;
  private meshBuiltSlot = -1;
  private meshSlot = 0;
  private coverSerial = 0;

  // 离屏目标：0 = 旋转图层合成，1 = 水平模糊，2 = 垂直模糊
  private readonly targets: RenderTarget[] = [];
  private useFloatTargets = false;

  private outWidth = 0;
  private outHeight = 0;
  private logicalWidth = MIN_OUTPUT_SIZE;
  private logicalHeight = MIN_OUTPUT_SIZE;

  /** 复用的 modern 3 层仿射矩阵缓冲，避免每帧堆分配 */
  private readonly layerMatrices = new Float32Array(27);
  /** 真机向（device-modern）预计算双线性高斯核缓存 */
  private deviceModernBlurSigma = -1;
  private deviceModernBlurKernel: BilinearGaussianKernel | undefined;

  /** uniform 位置缓存，避免每帧查询 */
  private readonly uniformCache = new WeakMap<
    WebGLProgram,
    Map<string, WebGLUniformLocation | null>
  >();

  constructor(
    private readonly canvas: HTMLCanvasElement,
    variant: BackgroundVariant,
  ) {
    this.variant = variant;
    const isClassic = variant === "classic";
    const isOptimized =
      variant === "device-modern" || variant === "reverse" || variant === "web";
    this.outWidth = isClassic ? CLASSIC_BUFFER_SIZE : MIN_OUTPUT_SIZE;
    this.outHeight = isClassic ? CLASSIC_BUFFER_SIZE : MIN_OUTPUT_SIZE;
    canvas.width = this.outWidth;
    canvas.height = this.outHeight;

    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      desynchronized: isClassic,
      powerPreference: isClassic || isOptimized ? "low-power" : "high-performance",
    });
    if (!gl) throw new Error("WebGL2 不可用");
    this.gl = gl;

    if (isOptimized) {
      this.useFloatTargets = Boolean(
        gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"),
      );
    }

    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) throw new Error("WebGL2 全屏缓冲分配失败");
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    const quad = isClassic
      ? new Float32Array([-1, -1, 0, 1, 1, -1, 1, 1, -1, 1, 0, 0, 1, 1, 1, 0])
      : new Float32Array([-1, -1, 0, 0, 1, -1, 1, 0, -1, 1, 0, 1, 1, 1, 1, 1]);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    if (isClassic) {
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    }
    this.vao = vao;
    this.vbo = vbo;

    if (variant === "classic") {
      this.classicProgram = this.createProgram(fluidVertex, fluidFragment);
    } else if (variant === "device-modern") {
      this.layerProgram = this.createProgram(layerVertex, layerFragment);
      this.deviceModernBlurProgram = this.createProgram(screenVertex, deviceModernBlurFragment);
      this.warpProgram = this.createProgram(warpVertex, warpFragment);
      this.deviceModernFlatProgram = this.createProgram(screenVertex, warpFragment);
      for (let i = 0; i < 2; i++) {
        this.artTextures[i] = this.createArtTexture();
      }
    } else if (variant === "reverse") {
      this.reverseFillProgram = this.createProgram(reverseArtworkFillVertex, reverseRotationFragment);
      this.reverseRotationProgram = this.createProgram(
        reverseRotationVertex,
        reverseRotationFragment,
      );
      this.reverseBlurProgram = this.createProgram(screenVertex, reverseBlurFragment);
      this.reverseMaterialProgram = this.createProgram(screenVertex, reverseMaterialFragment);
      this.reversePinchProgram = this.createProgram(reversePinchVertex, reversePinchFragment);
      for (let i = 0; i < 2; i++) {
        this.artTextures[i] = this.createArtTexture();
      }
    } else if (variant === "web") {
      this.webRotationProgram = this.createProgram(webRotationVertex, reverseRotationFragment);
      this.webBlurHProgram = this.createProgram(screenVertex, webBlurHFragment);
      this.reverseBlurProgram = this.createProgram(screenVertex, reverseBlurFragment);
      this.webOutputProgram = this.createProgram(screenVertex, webOutputFragment);
      for (let i = 0; i < 2; i++) {
        this.artTextures[i] = this.createArtTexture();
      }
    } else {
      this.layerProgram = this.createProgram(layerVertex, layerFragment);
      this.blurProgram = this.createProgram(screenVertex, blurFragment);
      this.warpProgram = this.createProgram(warpVertex, warpFragment);
      for (let i = 0; i < 2; i++) {
        this.artTextures[i] = this.createArtTexture();
      }
    }

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.viewport(0, 0, this.outWidth, this.outHeight);
  }

  /**
   * 编译并链接一对顶点/片元着色器程序
   * @param vertex - 顶点着色器源码
   * @param fragment - 片元着色器源码
   * @returns 链接成功的 WebGLProgram
   */
  private createProgram(vertex: string, fragment: string): WebGLProgram {
    const gl = this.gl;
    const vs = gl.createShader(gl.VERTEX_SHADER);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    const program = gl.createProgram();
    if (!vs || !fs || !program) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      if (program) gl.deleteProgram(program);
      throw new Error("WebGL2 着色器对象创建失败");
    }
    gl.shaderSource(vs, vertex);
    gl.compileShader(vs);
    gl.shaderSource(fs, fragment);
    gl.compileShader(fs);
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    const ok = Boolean(gl.getProgramParameter(program, gl.LINK_STATUS));
    const log = ok
      ? ""
      : gl.getProgramInfoLog(program) || gl.getShaderInfoLog(fs) || gl.getShaderInfoLog(vs) || "";
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!ok) {
      gl.deleteProgram(program);
      throw new Error(`WebGL2 着色器链接失败: ${log}`);
    }
    return program;
  }

  /**
   * 取得（并缓存）uniform 位置
   * @param program - 目标程序
   * @param name - uniform 名称
   * @returns uniform 位置
   */
  private loc(program: WebGLProgram, name: string): WebGLUniformLocation | null {
    let table = this.uniformCache.get(program);
    if (!table) {
      table = new Map<string, WebGLUniformLocation | null>();
      this.uniformCache.set(program, table);
    }
    let cached = table.get(name);
    if (cached === undefined) {
      cached = this.gl.getUniformLocation(program, name);
      table.set(name, cached);
    }
    return cached;
  }

  /**
   * 创建封面纹理（线性过滤 + 边缘钳制）
   * @returns 分配的 WebGLTexture
   */
  private createArtTexture(): WebGLTexture | undefined {
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) return undefined;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  /**
   * 创建或复用离屏渲染目标，支持 RGBA16F 与 RGBA8 自动回退
   * @param index - 离屏目标槽位
   * @param width - 目标宽度
   * @param height - 目标高度
   * @param preferFloat - 是否优先使用 RGBA16F 浮点缓冲
   * @returns 离屏渲染目标
   */
  private ensureTarget(
    index: number,
    width: number,
    height: number,
    preferFloat = false,
  ): RenderTarget | undefined {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    const safeWidth = Math.max(2, Math.round(width));
    const safeHeight = Math.max(2, Math.round(height));
    const wantFloat = preferFloat && this.useFloatTargets;
    let target = this.targets[index];
    if (
      target &&
      target.width === safeWidth &&
      target.height === safeHeight &&
      target.isFloat === wantFloat
    ) {
      return target;
    }

    if (!target) {
      const framebuffer = gl.createFramebuffer();
      const texture = gl.createTexture();
      if (!framebuffer || !texture) return undefined;
      target = { framebuffer, texture, width: 0, height: 0, isFloat: false };
      this.targets[index] = target;
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }

    const allocateStorage = (asFloat: boolean): boolean => {
      gl.bindTexture(gl.TEXTURE_2D, target!.texture);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        asFloat ? gl.RGBA16F : gl.RGBA8,
        safeWidth,
        safeHeight,
        0,
        gl.RGBA,
        asFloat ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
        null,
      );
      gl.bindFramebuffer(gl.FRAMEBUFFER, target!.framebuffer);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        target!.texture,
        0,
      );
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return status === gl.FRAMEBUFFER_COMPLETE;
    };

    let allocatedFloat = wantFloat;
    if (!allocateStorage(wantFloat)) {
      if (wantFloat) {
        this.useFloatTargets = false;
        allocatedFloat = false;
        if (!allocateStorage(false)) return undefined;
      } else {
        return undefined;
      }
    }

    target.width = safeWidth;
    target.height = safeHeight;
    target.isFloat = allocatedFloat;
    return target;
  }

  /** 释放全部离屏目标 */
  private disposeTargets(): void {
    const gl = this.gl;
    for (const target of this.targets) {
      if (!target) continue;
      gl.deleteFramebuffer(target.framebuffer);
      gl.deleteTexture(target.texture);
    }
    this.targets.length = 0;
  }

  /**
   * 更新输出画布尺寸（classic 固定 256×256；逆向版与网页版按核显档上限 640px 降采样；modern 维持原上限 1440px）
   * @param width - 容器 CSS 宽度
   * @param height - 容器 CSS 高度
   * @param renderScale - 渲染缩放倍率，默认 1
   */
  resize(width: number, height: number, renderScale = 1): void {
    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);
    this.logicalWidth = safeW;
    this.logicalHeight = safeH;

    if (this.variant === "classic") {
      if (
        this.canvas.width !== CLASSIC_BUFFER_SIZE ||
        this.canvas.height !== CLASSIC_BUFFER_SIZE
      ) {
        this.canvas.width = CLASSIC_BUFFER_SIZE;
        this.canvas.height = CLASSIC_BUFFER_SIZE;
        this.outWidth = CLASSIC_BUFFER_SIZE;
        this.outHeight = CLASSIC_BUFFER_SIZE;
        this.gl.viewport(0, 0, CLASSIC_BUFFER_SIZE, CLASSIC_BUFFER_SIZE);
      }
      return;
    }

    const isOptimized =
      this.variant === "device-modern" || this.variant === "reverse" || this.variant === "web";
    const maxSize = isOptimized ? MAX_OPTIMIZED_OUTPUT_SIZE : MAX_OUTPUT_SIZE;
    const effectiveScale = isOptimized
      ? Math.min(0.5, Math.max(0.125, renderScale))
      : renderScale;
    const scaleFactor = Math.min(1, maxSize / (Math.max(safeW, safeH) * effectiveScale));
    const targetW = Math.max(
      MIN_OUTPUT_SIZE,
      Math.min(maxSize, Math.round(safeW * effectiveScale * scaleFactor)),
    );
    const targetH = Math.max(
      MIN_OUTPUT_SIZE,
      Math.min(maxSize, Math.round(safeH * effectiveScale * scaleFactor)),
    );
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
      this.outWidth = targetW;
      this.outHeight = targetH;
      this.gl.viewport(0, 0, targetW, targetH);
      this.disposeTargets();
    }
  }

  /**
   * 上传新封面并切换双缓冲：旧封面留在另一张纹理上供交叉淡入
   * @param source - 封面缩略图画布
   */
  setCover(source: HTMLCanvasElement): void {
    if (this.variant === "classic") return;
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    const nextIndex = this.hasCover ? 1 - this.frontIndex : this.frontIndex;
    const texture = this.artTextures[nextIndex];
    if (!texture) return;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    this.frontIndex = nextIndex;
    this.hasCover = true;
    // 每首曲目切换一组原生形变网格槽位
    this.coverSerial = (this.coverSerial + 1) % 5;
    this.meshSlot = this.coverSerial;
  }

  /** 切歌过渡结束后固化当前封面 */
  finishCoverTransition(): void {
    // 双缓冲下无需额外处理：过渡结束后 u_coverMix 恒为 1
  }

  /**
   * 重建形变网格（AM iOS 原生控制点，横竖屏各一套细分密度）
   * @param portrait - 是否竖屏
   */
  private ensureMesh(portrait: boolean): void {
    if (this.meshVao && this.meshPortrait === portrait && this.meshBuiltSlot === this.meshSlot) {
      return;
    }
    const gl = this.gl;
    const { vertices, indices } = createMesh(this.variant, portrait, this.meshSlot);

    if (!this.meshVao) {
      const vao = gl.createVertexArray();
      const vbo = gl.createBuffer();
      const ibo = gl.createBuffer();
      if (!vao || !vbo || !ibo) return;
      this.meshVao = vao;
      this.meshVbo = vbo;
      this.meshIbo = ibo;
    }
    gl.bindVertexArray(this.meshVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.meshVbo ?? null);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.DYNAMIC_DRAW);
    // 顶点布局：[from.xy, to.xy, uv.xy]，与 warpVertex / reversePinchVertex 属性序号对应
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 24, 8);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 24, 16);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.meshIbo ?? null);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.DYNAMIC_DRAW);
    gl.bindVertexArray(null);

    this.meshIndexCount = indices.length;
    this.meshPortrait = portrait;
    this.meshBuiltSlot = this.meshSlot;
  }

  /**
   * 计算 modern 变体 3 个封面实例的 clip 空间仿射矩阵
   * @param timeSec - 累计动画时间（秒）
   * @param aspect - 视口宽高比
   * @param beat - 平滑后的低频能量（0~1）
   * @returns 长度 27 的 mat3 数组（3 × 9，列主序）
   */
  private computeLayerMatrices(timeSec: number, aspect: number, beat: number): Float32Array {
    const out = this.layerMatrices;
    const ax = aspect >= 1 ? 1 : 1 / aspect;
    const ay = aspect >= 1 ? aspect : 1;
    const pulse = 1 + beat * beat * BEAT_SCALE;
    const base = TAU * timeSec;
    for (let i = 0; i < LAYERS.length; i++) {
      const layer = LAYERS[i]!;
      const parentIndex = layer.parent;
      const parentAngle = parentIndex >= 0 ? base / LAYERS[parentIndex as 0].period : 0;
      const angle = parentAngle + base / layer.period;
      const cosP = Math.cos(parentAngle);
      const sinP = Math.sin(parentAngle);
      const px = layer.x * cosP - layer.y * sinP;
      const py = layer.x * sinP + layer.y * cosP;
      const size = layer.size * pulse;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const o = i * 9;
      out[o] = ax * size * cos;
      out[o + 1] = ay * size * sin;
      out[o + 2] = 0;
      out[o + 3] = -ax * size * sin;
      out[o + 4] = ay * size * cos;
      out[o + 5] = 0;
      out[o + 6] = ax * px;
      out[o + 7] = ay * py;
      out[o + 8] = 1;
    }
    return out;
  }

  /**
   * 执行绘制，按当前变体分发至对应渲染管线
   * @param frame - 当前帧参数
   */
  render(frame: Frame): void {
    if (this.variant === "classic") {
      this.renderClassic(frame);
      return;
    }
    if (this.variant === "device-modern") {
      this.renderDeviceModern(frame);
      return;
    }
    if (this.variant === "reverse") {
      this.renderReverse(frame);
      return;
    }
    if (this.variant === "web") {
      this.renderWeb(frame);
      return;
    }
    this.renderModern(frame);
  }

  /**
   * 绘制 Apple Music(真机向) 管线：RGBA16F 3 层过饱和叠放 → 预计算双线性高斯模糊 → 网格流动/平铺 + 色相整平与抖动
   * @param frame - 当前帧参数
   */
  private renderDeviceModern(frame: Frame): void {
    const gl = this.gl;
    if (
      !this.layerProgram ||
      !this.deviceModernBlurProgram ||
      !this.warpProgram ||
      !this.deviceModernFlatProgram
    ) {
      return;
    }

    const timeSec = (Number.isFinite(frame.timeMs) ? frame.timeMs : 0) * 0.001;
    const beat = Number.isFinite(frame.beat) ? Math.min(1, Math.max(0, frame.beat)) : 0;
    const lyrics = Number.isFinite(frame.lyricsMix) ? Math.min(1, Math.max(0, frame.lyricsMix)) : 1;
    const aspect =
      Number.isFinite(frame.aspect) && (frame.aspect ?? 0) > 0
        ? frame.aspect!
        : this.outWidth / Math.max(1, this.outHeight);

    const bufferW = Math.max(2, Math.floor(this.outWidth / BLUR_DOWNSAMPLE));
    const bufferH = Math.max(2, Math.floor(this.outHeight / BLUR_DOWNSAMPLE));
    const layerTarget = this.ensureTarget(0, bufferW, bufferH, true);
    const blurA = this.ensureTarget(1, bufferW, bufferH, true);
    const blurB = this.ensureTarget(2, bufferW, bufferH, true);
    if (!layerTarget || !blurA || !blurB) return;

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.bindVertexArray(null);

    // 阶段 1：3 层旋转封面在 RGBA16F 上做 Alpha 叠放与过饱和外插（保留 [-1, 4] 扩展范围）
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindFramebuffer(gl.FRAMEBUFFER, layerTarget.framebuffer);
    gl.viewport(0, 0, layerTarget.width, layerTarget.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.layerProgram);
    const uModels = this.loc(this.layerProgram, "u_models[0]");
    const uScrim = this.loc(this.layerProgram, "u_scrim");
    const uScrimStep = this.loc(this.layerProgram, "u_scrimStep");
    const uContrast = this.loc(this.layerProgram, "u_contrast");
    const uSaturation = this.loc(this.layerProgram, "u_saturation");
    const uAlpha = this.loc(this.layerProgram, "u_alpha[0]");
    const uCoverMix = this.loc(this.layerProgram, "u_coverMix");
    const uHasCover = this.loc(this.layerProgram, "u_hasCover");
    const uPrev = this.loc(this.layerProgram, "u_artPrev");
    const uCurr = this.loc(this.layerProgram, "u_artCurr");
    if (uModels) {
      gl.uniformMatrix3fv(uModels, false, this.computeLayerMatrices(timeSec, aspect, beat));
    }
    if (uScrim) gl.uniform1f(uScrim, LAYER_SCRIM);
    if (uScrimStep) gl.uniform1f(uScrimStep, LAYER_SCRIM_STEP);
    if (uAlpha) gl.uniform1fv(uAlpha, LAYER_OPACITY);
    if (uContrast) gl.uniform1f(uContrast, BASE_CONTRAST + beat * BEAT_CONTRAST);
    if (uSaturation) {
      gl.uniform1f(
        uSaturation,
        SATURATION_IDLE + (SATURATION_LYRICS - SATURATION_IDLE) * lyrics + beat * BEAT_SATURATION,
      );
    }
    if (uHasCover) gl.uniform1f(uHasCover, this.hasCover ? 1 : 0);
    if (uCoverMix) {
      gl.uniform1f(
        uCoverMix,
        this.hasCover && Number.isFinite(frame.coverMix) ? Math.min(1, Math.max(0, frame.coverMix)) : 1,
      );
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.artTextures[1 - this.frontIndex] ?? null);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.artTextures[this.frontIndex] ?? null);
    if (uPrev) gl.uniform1i(uPrev, 0);
    if (uCurr) gl.uniform1i(uCurr, 1);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, LAYERS.length);

    // 阶段 2：1/4 分辨率 RGBA16F 预计算双线性可分离高斯模糊（零片元 exp）
    gl.disable(gl.BLEND);
    const sigmaRatio = BLUR_RATIO_IDLE + (BLUR_RATIO_LYRICS - BLUR_RATIO_IDLE) * lyrics;
    const sigmaBuffer = Math.max(0.5, sigmaRatio * bufferW);
    if (
      !this.deviceModernBlurKernel ||
      Math.abs(sigmaBuffer - this.deviceModernBlurSigma) >= 0.25
    ) {
      this.deviceModernBlurSigma = sigmaBuffer;
      this.deviceModernBlurKernel = computeBilinearGaussianKernel(
        sigmaBuffer,
        MAX_DEVICE_MODERN_BLUR_PAIRS,
      );
    }
    const kernel = this.deviceModernBlurKernel;

    gl.useProgram(this.deviceModernBlurProgram);
    const uSrc = this.loc(this.deviceModernBlurProgram, "u_src");
    const uTexel = this.loc(this.deviceModernBlurProgram, "u_texel");
    const uDir = this.loc(this.deviceModernBlurProgram, "u_dir");
    const uCenterW = this.loc(this.deviceModernBlurProgram, "u_centerWeight");
    const uTapCount = this.loc(this.deviceModernBlurProgram, "u_tapCount");
    const uOffsets = this.loc(this.deviceModernBlurProgram, "u_offsets[0]");
    const uWeights = this.loc(this.deviceModernBlurProgram, "u_weights[0]");
    if (uSrc) gl.uniform1i(uSrc, 0);
    if (uTexel) gl.uniform2f(uTexel, 1 / layerTarget.width, 1 / layerTarget.height);
    if (uCenterW) gl.uniform1f(uCenterW, kernel.centerWeight);
    if (uTapCount) gl.uniform1i(uTapCount, kernel.tapCount);
    if (uOffsets) gl.uniform1fv(uOffsets, kernel.offsets);
    if (uWeights) gl.uniform1fv(uWeights, kernel.weights);

    gl.bindFramebuffer(gl.FRAMEBUFFER, blurA.framebuffer);
    gl.viewport(0, 0, blurA.width, blurA.height);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, layerTarget.texture);
    if (uDir) gl.uniform2f(uDir, 1, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.bindFramebuffer(gl.FRAMEBUFFER, blurB.framebuffer);
    gl.viewport(0, 0, blurB.width, blurB.height);
    gl.bindTexture(gl.TEXTURE_2D, blurA.texture);
    if (uDir) gl.uniform2f(uDir, 0, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 阶段 3：纯封面态平铺 / 歌词态 Catmull-Clark 网格形变 + 白 scrim + 色相整平 + 抖动
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.outWidth, this.outHeight);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, blurB.texture);

    const imageScale = Number.isFinite(frame.imageScale) ? frame.imageScale : 1;
    const zoom = Math.min(2, Math.max(0.7, imageScale));
    const white = WHITE_SCRIM + (frame.light ? WHITE_SCRIM_LIGHT : 0);

    if (lyrics <= 0.001) {
      const flat = this.deviceModernFlatProgram;
      gl.useProgram(flat);
      const uFlatSrc = this.loc(flat, "u_src");
      const uFlatZoom = this.loc(flat, "u_zoom");
      const uFlatWhite = this.loc(flat, "u_white");
      const uFlatBright = this.loc(flat, "u_bright");
      const uFlatGrade = this.loc(flat, "u_grade");
      const uFlatSat = this.loc(flat, "u_sat");
      const uFlatDither = this.loc(flat, "u_dither");
      if (uFlatSrc) gl.uniform1i(uFlatSrc, 0);
      if (uFlatZoom) gl.uniform1f(uFlatZoom, zoom);
      if (uFlatWhite) gl.uniform1f(uFlatWhite, white);
      if (uFlatBright) gl.uniform1f(uFlatBright, BRIGHTNESS);
      if (uFlatGrade) gl.uniform1f(uFlatGrade, USE_GRADE);
      if (uFlatSat) gl.uniform1f(uFlatSat, FINAL_SATURATE);
      if (uFlatDither) gl.uniform1f(uFlatDither, 1 / 255);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    } else {
      const portrait = this.outHeight > this.outWidth;
      this.ensureMesh(portrait);
      const warp = this.warpProgram;
      gl.useProgram(warp);
      const uWarpSrc = this.loc(warp, "u_src");
      const uPinch = this.loc(warp, "u_pinch");
      const uWarp = this.loc(warp, "u_warp");
      const uPad = this.loc(warp, "u_pad");
      const uZoom = this.loc(warp, "u_zoom");
      const uWhite = this.loc(warp, "u_white");
      const uBright = this.loc(warp, "u_bright");
      const uGrade = this.loc(warp, "u_grade");
      const uSat = this.loc(warp, "u_sat");
      const uDither = this.loc(warp, "u_dither");
      if (uWarpSrc) gl.uniform1i(uWarpSrc, 0);
      if (uPinch) gl.uniform1f(uPinch, lyrics);
      if (uWarp) {
        const phase = ((frame.timeMs % WARP_PERIOD_MS) + WARP_PERIOD_MS) % WARP_PERIOD_MS;
        const wave = (Math.sin((phase / WARP_PERIOD_MS) * TAU) + 1) * 0.5;
        gl.uniform1f(uWarp, MESH_PINCH_MIN + (MESH_PINCH_MAX - MESH_PINCH_MIN) * wave);
      }
      if (uPad) gl.uniform1f(uPad, MESH_PADDING);
      if (uZoom) gl.uniform1f(uZoom, zoom);
      if (uWhite) gl.uniform1f(uWhite, white);
      if (uBright) gl.uniform1f(uBright, BRIGHTNESS);
      if (uGrade) gl.uniform1f(uGrade, USE_GRADE);
      if (uSat) gl.uniform1f(uSat, FINAL_SATURATE);
      if (uDither) gl.uniform1f(uDither, 1 / 255);
      if (this.meshVao && this.meshIndexCount > 0) {
        gl.bindVertexArray(this.meshVao);
        gl.drawElements(gl.TRIANGLES, this.meshIndexCount, gl.UNSIGNED_SHORT, 0);
        gl.bindVertexArray(null);
      }
    }

    gl.activeTexture(gl.TEXTURE0);
  }

  /**
   * 绘制原有 Apple Music（modern / Leaving soon）多通道管线
   * @param frame - 当前帧参数
   */
  private renderModern(frame: Frame): void {
    const gl = this.gl;
    if (!this.layerProgram || !this.blurProgram || !this.warpProgram) return;

    const timeSec = (Number.isFinite(frame.timeMs) ? frame.timeMs : 0) * 0.001;
    const beat = Number.isFinite(frame.beat) ? Math.min(1, Math.max(0, frame.beat)) : 0;
    const lyrics = Number.isFinite(frame.lyricsMix) ? Math.min(1, Math.max(0, frame.lyricsMix)) : 1;
    const aspect =
      Number.isFinite(frame.aspect) && (frame.aspect ?? 0) > 0
        ? frame.aspect!
        : this.outWidth / Math.max(1, this.outHeight);

    const bufferW = Math.max(2, Math.floor(this.outWidth / BLUR_DOWNSAMPLE));
    const bufferH = Math.max(2, Math.floor(this.outHeight / BLUR_DOWNSAMPLE));
    const layerTarget = this.ensureTarget(0, bufferW, bufferH);
    const blurA = this.ensureTarget(1, bufferW, bufferH);
    const blurB = this.ensureTarget(2, bufferW, bufferH);
    if (!layerTarget || !blurA || !blurB) return;

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.bindVertexArray(null);

    // 1. 三层封面旋转叠放
    gl.bindFramebuffer(gl.FRAMEBUFFER, layerTarget.framebuffer);
    gl.viewport(0, 0, layerTarget.width, layerTarget.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.layerProgram);
    const uModels = this.loc(this.layerProgram, "u_models[0]");
    const uScrim = this.loc(this.layerProgram, "u_scrim");
    const uScrimStep = this.loc(this.layerProgram, "u_scrimStep");
    const uContrast = this.loc(this.layerProgram, "u_contrast");
    const uSaturation = this.loc(this.layerProgram, "u_saturation");
    if (uModels) {
      gl.uniformMatrix3fv(uModels, false, this.computeLayerMatrices(timeSec, aspect, beat));
    }
    if (uScrim) gl.uniform1f(uScrim, LAYER_SCRIM);
    if (uScrimStep) gl.uniform1f(uScrimStep, LAYER_SCRIM_STEP);
    const uAlpha = this.loc(this.layerProgram, "u_alpha[0]");
    if (uAlpha) gl.uniform1fv(uAlpha, LAYER_OPACITY);
    if (uContrast) gl.uniform1f(uContrast, BASE_CONTRAST + beat * BEAT_CONTRAST);
    if (uSaturation) {
      gl.uniform1f(
        uSaturation,
        SATURATION_IDLE + (SATURATION_LYRICS - SATURATION_IDLE) * lyrics + beat * BEAT_SATURATION,
      );
    }
    const uCoverMix = this.loc(this.layerProgram, "u_coverMix");
    const uHasCover = this.loc(this.layerProgram, "u_hasCover");
    if (uHasCover) gl.uniform1f(uHasCover, this.hasCover ? 1 : 0);
    if (uCoverMix) {
      gl.uniform1f(
        uCoverMix,
        this.hasCover && Number.isFinite(frame.coverMix) ? Math.min(1, Math.max(0, frame.coverMix)) : 1,
      );
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.artTextures[1 - this.frontIndex] ?? null);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.artTextures[this.frontIndex] ?? null);
    const uPrev = this.loc(this.layerProgram, "u_artPrev");
    const uCurr = this.loc(this.layerProgram, "u_artCurr");
    if (uPrev) gl.uniform1i(uPrev, 0);
    if (uCurr) gl.uniform1i(uCurr, 1);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, LAYERS.length);

    // 2. 1/4 分辨率可分离高斯模糊
    const sigmaRatio = BLUR_RATIO_IDLE + (BLUR_RATIO_LYRICS - BLUR_RATIO_IDLE) * lyrics;
    const sigmaBuffer = sigmaRatio * bufferW;
    const radius = Math.max(0, Math.min(MAX_BLUR_RADIUS, Math.ceil(sigmaBuffer * 3)));

    gl.useProgram(this.blurProgram);
    const uSrc = this.loc(this.blurProgram, "u_src");
    const uTexel = this.loc(this.blurProgram, "u_texel");
    const uDir = this.loc(this.blurProgram, "u_dir");
    const uSigma = this.loc(this.blurProgram, "u_sigma");
    const uRadius = this.loc(this.blurProgram, "u_radius");
    if (uSrc) gl.uniform1i(uSrc, 0);
    if (uTexel) gl.uniform2f(uTexel, 1 / layerTarget.width, 1 / layerTarget.height);
    if (uSigma) gl.uniform1f(uSigma, Math.max(sigmaBuffer, 0.5));
    if (uRadius) gl.uniform1i(uRadius, Math.max(1, radius));

    gl.bindFramebuffer(gl.FRAMEBUFFER, blurA.framebuffer);
    gl.viewport(0, 0, blurA.width, blurA.height);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, layerTarget.texture);
    if (uDir) gl.uniform2f(uDir, 1, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.bindFramebuffer(gl.FRAMEBUFFER, blurB.framebuffer);
    gl.viewport(0, 0, blurB.width, blurB.height);
    gl.bindTexture(gl.TEXTURE_2D, blurA.texture);
    if (uDir) gl.uniform2f(uDir, 0, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 3. 形变网格 + 色相整平输出到画布
    const portrait = this.outHeight > this.outWidth;
    this.ensureMesh(portrait);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.outWidth, this.outHeight);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.warpProgram);
    const uWarpSrc = this.loc(this.warpProgram, "u_src");
    const uPinch = this.loc(this.warpProgram, "u_pinch");
    const uWarp = this.loc(this.warpProgram, "u_warp");
    const uPad = this.loc(this.warpProgram, "u_pad");
    const uZoom = this.loc(this.warpProgram, "u_zoom");
    const uWhite = this.loc(this.warpProgram, "u_white");
    const uBright = this.loc(this.warpProgram, "u_bright");
    const uGrade = this.loc(this.warpProgram, "u_grade");
    const uSat = this.loc(this.warpProgram, "u_sat");
    const uDither = this.loc(this.warpProgram, "u_dither");
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, blurB.texture);
    if (uWarpSrc) gl.uniform1i(uWarpSrc, 0);
    if (uPinch) gl.uniform1f(uPinch, lyrics);
    if (uWarp) {
      const phase = ((frame.timeMs % WARP_PERIOD_MS) + WARP_PERIOD_MS) % WARP_PERIOD_MS;
      const wave = (Math.sin((phase / WARP_PERIOD_MS) * TAU) + 1) * 0.5;
      gl.uniform1f(uWarp, MESH_PINCH_MIN + (MESH_PINCH_MAX - MESH_PINCH_MIN) * wave);
    }
    if (uPad) gl.uniform1f(uPad, MESH_PADDING);
    if (uZoom) {
      const imageScale = Number.isFinite(frame.imageScale) ? frame.imageScale : 1;
      gl.uniform1f(uZoom, Math.min(2, Math.max(0.7, imageScale)));
    }
    if (uWhite) gl.uniform1f(uWhite, WHITE_SCRIM + (frame.light ? WHITE_SCRIM_LIGHT : 0));
    if (uBright) gl.uniform1f(uBright, BRIGHTNESS);
    if (uGrade) gl.uniform1f(uGrade, USE_GRADE);
    if (uSat) gl.uniform1f(uSat, FINAL_SATURATE);
    if (uDither) gl.uniform1f(uDither, 1 / 255);

    if (this.meshVao && this.meshIndexCount > 0) {
      gl.bindVertexArray(this.meshVao);
      gl.drawElements(gl.TRIANGLES, this.meshIndexCount, gl.UNSIGNED_SHORT, 0);
      gl.bindVertexArray(null);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE0);
  }

  /**
   * 绘制 Apple Music(逆向) 四阶段管线（铺底 + 3 层旋转 → 9.4× 下采样 77 对高斯模糊 → Catmull-Clark 网格形变 → 材质链与抖动）
   * @param frame - 当前帧参数
   */
  private renderReverse(frame: Frame): void {
    const gl = this.gl;
    if (
      !this.reverseFillProgram ||
      !this.reverseRotationProgram ||
      !this.reverseBlurProgram ||
      !this.reverseMaterialProgram ||
      !this.reversePinchProgram
    ) {
      return;
    }

    const timeSec = (Number.isFinite(frame.timeMs) ? frame.timeMs : 0) * 0.001;
    const lyricsMix = Number.isFinite(frame.lyricsMix) ? Math.min(1, Math.max(0, frame.lyricsMix)) : 1;
    const coverMix =
      this.hasCover && Number.isFinite(frame.coverMix) ? Math.min(1, Math.max(0, frame.coverMix)) : 1;
    const rotationScale = Number.isFinite(frame.rotationScale)
      ? Math.min(10, Math.max(0, frame.rotationScale!))
      : 1;
    const imageScale = Number.isFinite(frame.imageScale)
      ? Math.min(2, Math.max(0.7, frame.imageScale))
      : 1;
    const logicalW = Math.max(1, frame.logicalWidth ?? this.logicalWidth);
    const logicalH = Math.max(1, frame.logicalHeight ?? this.logicalHeight);
    const aspect = this.outWidth / Math.max(1, this.outHeight);
    const viewScaleX = aspect >= 1 ? 1 : 1 / aspect;
    const viewScaleY = aspect >= 1 ? aspect : 1;

    const blurW = Math.max(
      MIN_REVERSE_BLUR_SIZE,
      Math.floor(this.outWidth / REVERSE_BACKDROP_DOWNSAMPLE),
    );
    const blurH = Math.max(
      MIN_REVERSE_BLUR_SIZE,
      Math.floor(this.outHeight / REVERSE_BACKDROP_DOWNSAMPLE),
    );
    const rotTarget = this.ensureTarget(0, blurW, blurH, true);
    const blurH_Target = this.ensureTarget(1, blurW, blurH, true);
    const blurV_Target = this.ensureTarget(2, blurW, blurH, true);
    if (!rotTarget || !blurH_Target || !blurV_Target) return;

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.bindVertexArray(null);

    // 阶段 1：底层满视口铺底 + 3 层旋转封面（按双缓冲交叉淡入）
    gl.bindFramebuffer(gl.FRAMEBUFFER, rotTarget.framebuffer);
    gl.viewport(0, 0, rotTarget.width, rotTarget.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.artTextures[this.frontIndex] ?? null);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.artTextures[1 - this.frontIndex] ?? null);

    gl.useProgram(this.reverseFillProgram);
    const uFillCurr = this.loc(this.reverseFillProgram, "u_artCurr");
    const uFillPrev = this.loc(this.reverseFillProgram, "u_artPrev");
    const uFillMix = this.loc(this.reverseFillProgram, "u_coverMix");
    const uFillHas = this.loc(this.reverseFillProgram, "u_hasCover");
    const uFillView = this.loc(this.reverseFillProgram, "u_viewScale");
    if (uFillCurr) gl.uniform1i(uFillCurr, 0);
    if (uFillPrev) gl.uniform1i(uFillPrev, 1);
    if (uFillMix) gl.uniform1f(uFillMix, coverMix);
    if (uFillHas) gl.uniform1f(uFillHas, this.hasCover ? 1 : 0);
    if (uFillView) gl.uniform2f(uFillView, viewScaleX, viewScaleY);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    gl.useProgram(this.reverseRotationProgram);
    const uRotCurr = this.loc(this.reverseRotationProgram, "u_artCurr");
    const uRotPrev = this.loc(this.reverseRotationProgram, "u_artPrev");
    const uRotMix = this.loc(this.reverseRotationProgram, "u_coverMix");
    const uRotHas = this.loc(this.reverseRotationProgram, "u_hasCover");
    const uRotTime = this.loc(this.reverseRotationProgram, "u_time");
    const uRotSpeed = this.loc(this.reverseRotationProgram, "u_rotationScale");
    const uRotView = this.loc(this.reverseRotationProgram, "u_viewScale");
    const uRotScale = this.loc(this.reverseRotationProgram, "u_imageScale");
    if (uRotCurr) gl.uniform1i(uRotCurr, 0);
    if (uRotPrev) gl.uniform1i(uRotPrev, 1);
    if (uRotMix) gl.uniform1f(uRotMix, coverMix);
    if (uRotHas) gl.uniform1f(uRotHas, this.hasCover ? 1 : 0);
    if (uRotTime) gl.uniform1f(uRotTime, timeSec);
    if (uRotSpeed) gl.uniform1f(uRotSpeed, rotationScale);
    if (uRotView) gl.uniform2f(uRotView, viewScaleX, viewScaleY);
    if (uRotScale) gl.uniform1f(uRotScale, imageScale);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, 3);

    // 阶段 2：9.4× 下采样 77 对可分离高斯模糊（水平保留覆盖率 → 垂直按覆盖率归一化）
    const currentSigma =
      REVERSE_ORDINARY_BLUR_SIGMA +
      (REVERSE_LYRICS_BLUR_SIGMA - REVERSE_ORDINARY_BLUR_SIGMA) * lyricsMix;
    const blurScaleX =
      (currentSigma * REVERSE_BLUR_SURFACE_DOWNSAMPLE * rotTarget.width) /
      (logicalW * REVERSE_GAUSSIAN_KERNEL_SIGMA);
    const blurScaleY =
      (currentSigma * REVERSE_BLUR_SURFACE_DOWNSAMPLE * rotTarget.height) /
      (logicalH * REVERSE_GAUSSIAN_KERNEL_SIGMA);

    gl.useProgram(this.reverseBlurProgram);
    const uBlurSrc = this.loc(this.reverseBlurProgram, "u_src");
    const uBlurDir = this.loc(this.reverseBlurProgram, "u_dir");
    const uBlurScale = this.loc(this.reverseBlurProgram, "u_blurScale");
    const uBlurNorm = this.loc(this.reverseBlurProgram, "u_normalize");
    if (uBlurSrc) gl.uniform1i(uBlurSrc, 0);
    if (uBlurScale) gl.uniform2f(uBlurScale, blurScaleX, blurScaleY);

    gl.bindFramebuffer(gl.FRAMEBUFFER, blurH_Target.framebuffer);
    gl.viewport(0, 0, blurH_Target.width, blurH_Target.height);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, rotTarget.texture);
    if (uBlurDir) gl.uniform2f(uBlurDir, 1, 0);
    if (uBlurNorm) gl.uniform1f(uBlurNorm, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.bindFramebuffer(gl.FRAMEBUFFER, blurV_Target.framebuffer);
    gl.viewport(0, 0, blurV_Target.width, blurV_Target.height);
    gl.bindTexture(gl.TEXTURE_2D, blurH_Target.texture);
    if (uBlurDir) gl.uniform2f(uBlurDir, 0, 1);
    if (uBlurNorm) gl.uniform1f(uBlurNorm, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 阶段 3+4：材质链（sat 1.4 → clamp → sat 0.70 → scrim → IGN 抖动）+ 歌词态网格形变
    const scrimAlpha = frame.light ? REVERSE_LIGHT_SCRIM_ALPHA : REVERSE_DARK_SCRIM_ALPHA;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.outWidth, this.outHeight);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, blurV_Target.texture);

    gl.useProgram(this.reverseMaterialProgram);
    const uMatSrc = this.loc(this.reverseMaterialProgram, "u_src");
    const uMatScrim = this.loc(this.reverseMaterialProgram, "u_blackScrimAlpha");
    const uMatDither = this.loc(this.reverseMaterialProgram, "u_ditherStrength");
    if (uMatSrc) gl.uniform1i(uMatSrc, 0);
    if (uMatScrim) gl.uniform1f(uMatScrim, scrimAlpha);
    if (uMatDither) gl.uniform1f(uMatDither, 1.0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    if (lyricsMix > 0.001) {
      const portrait = this.outHeight > this.outWidth;
      this.ensureMesh(portrait);
      if (this.meshVao && this.meshIndexCount > 0) {
        const texScale = portrait ? 1.0 : 0.8;
        const texOffset = (1.0 - texScale) * 0.5;
        gl.useProgram(this.reversePinchProgram);
        const uPinchSrc = this.loc(this.reversePinchProgram, "u_src");
        const uPinchTime = this.loc(this.reversePinchProgram, "u_time");
        const uPinchTex = this.loc(this.reversePinchProgram, "u_pinchTexTransform");
        const uPinchScrim = this.loc(this.reversePinchProgram, "u_blackScrimAlpha");
        const uPinchDither = this.loc(this.reversePinchProgram, "u_ditherStrength");
        const uPinchMix = this.loc(this.reversePinchProgram, "u_lyricsMix");
        if (uPinchSrc) gl.uniform1i(uPinchSrc, 0);
        if (uPinchTime) gl.uniform1f(uPinchTime, timeSec);
        if (uPinchTex) gl.uniform4f(uPinchTex, texScale, texScale, texOffset, texOffset);
        if (uPinchScrim) gl.uniform1f(uPinchScrim, scrimAlpha);
        if (uPinchDither) gl.uniform1f(uPinchDither, 1.0);
        if (uPinchMix) gl.uniform1f(uPinchMix, lyricsMix);

        gl.bindVertexArray(this.meshVao);
        gl.drawElements(gl.TRIANGLES, this.meshIndexCount, gl.UNSIGNED_SHORT, 0);
        gl.bindVertexArray(null);
      }
    }

    gl.activeTexture(gl.TEXTURE0);
  }

  /**
   * 绘制 Apple Music网页版 四阶段管线（4 图层旋转绕转 → Twist 扭曲 + 100px 模糊 → saturation 2.75 输出）
   * @param frame - 当前帧参数
   */
  private renderWeb(frame: Frame): void {
    const gl = this.gl;
    if (
      !this.webRotationProgram ||
      !this.webBlurHProgram ||
      !this.reverseBlurProgram ||
      !this.webOutputProgram
    ) {
      return;
    }

    const timeSec = (Number.isFinite(frame.timeMs) ? frame.timeMs : 0) * 0.001;
    const coverMix =
      this.hasCover && Number.isFinite(frame.coverMix) ? Math.min(1, Math.max(0, frame.coverMix)) : 1;
    const rotationScale = Number.isFinite(frame.rotationScale)
      ? Math.min(10, Math.max(0, frame.rotationScale!))
      : 1;
    const imageScale = Number.isFinite(frame.imageScale)
      ? Math.min(2, Math.max(0.7, frame.imageScale))
      : 1;
    const logicalW = Math.max(1, frame.logicalWidth ?? this.logicalWidth);
    const logicalH = Math.max(1, frame.logicalHeight ?? this.logicalHeight);

    const blurW = Math.max(
      MIN_REVERSE_BLUR_SIZE,
      Math.floor(this.outWidth / REVERSE_BACKDROP_DOWNSAMPLE),
    );
    const blurH = Math.max(
      MIN_REVERSE_BLUR_SIZE,
      Math.floor(this.outHeight / REVERSE_BACKDROP_DOWNSAMPLE),
    );
    const rotTarget = this.ensureTarget(0, blurW, blurH, true);
    const blurH_Target = this.ensureTarget(1, blurW, blurH, true);
    const blurV_Target = this.ensureTarget(2, blurW, blurH, true);
    if (!rotTarget || !blurH_Target || !blurV_Target) return;

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.bindVertexArray(null);

    // 阶段 1：4 个独立旋转/绕转封面图层（无底层铺底，支持 AMLL 跳动脉冲）
    gl.bindFramebuffer(gl.FRAMEBUFFER, rotTarget.framebuffer);
    gl.viewport(0, 0, rotTarget.width, rotTarget.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.artTextures[this.frontIndex] ?? null);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.artTextures[1 - this.frontIndex] ?? null);

    gl.useProgram(this.webRotationProgram);
    const uRotCurr = this.loc(this.webRotationProgram, "u_artCurr");
    const uRotPrev = this.loc(this.webRotationProgram, "u_artPrev");
    const uRotMix = this.loc(this.webRotationProgram, "u_coverMix");
    const uRotHas = this.loc(this.webRotationProgram, "u_hasCover");
    const uRotTime = this.loc(this.webRotationProgram, "u_time");
    const uRotSpeed = this.loc(this.webRotationProgram, "u_rotationScale");
    const uRotLogical = this.loc(this.webRotationProgram, "u_logicalSize");
    const uRotScale = this.loc(this.webRotationProgram, "u_imageScale");
    if (uRotCurr) gl.uniform1i(uRotCurr, 0);
    if (uRotPrev) gl.uniform1i(uRotPrev, 1);
    if (uRotMix) gl.uniform1f(uRotMix, coverMix);
    if (uRotHas) gl.uniform1f(uRotHas, this.hasCover ? 1 : 0);
    if (uRotTime) gl.uniform1f(uRotTime, timeSec);
    if (uRotSpeed) gl.uniform1f(uRotSpeed, rotationScale);
    if (uRotLogical) gl.uniform2f(uRotLogical, logicalW, logicalH);
    if (uRotScale) gl.uniform1f(uRotScale, imageScale);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, 4);

    // 阶段 2：Twist 扭曲 + 水平模糊（strength=100）
    const blurScaleX =
      (WEB_BLUR_STRENGTH * REVERSE_BLUR_SURFACE_DOWNSAMPLE * rotTarget.width) /
      (logicalW * REVERSE_GAUSSIAN_KERNEL_SIGMA);
    const blurScaleY =
      (WEB_BLUR_STRENGTH * REVERSE_BLUR_SURFACE_DOWNSAMPLE * rotTarget.height) /
      (logicalH * REVERSE_GAUSSIAN_KERNEL_SIGMA);

    gl.bindFramebuffer(gl.FRAMEBUFFER, blurH_Target.framebuffer);
    gl.viewport(0, 0, blurH_Target.width, blurH_Target.height);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, rotTarget.texture);
    gl.useProgram(this.webBlurHProgram);
    const uWebH_Src = this.loc(this.webBlurHProgram, "u_src");
    const uWebH_Scale = this.loc(this.webBlurHProgram, "u_blurScale");
    const uWebH_Logical = this.loc(this.webBlurHProgram, "u_logicalSize");
    if (uWebH_Src) gl.uniform1i(uWebH_Src, 0);
    if (uWebH_Scale) gl.uniform2f(uWebH_Scale, blurScaleX, blurScaleY);
    if (uWebH_Logical) gl.uniform2f(uWebH_Logical, logicalW, logicalH);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 阶段 3：垂直高斯模糊 + 零边框覆盖率归一化
    gl.bindFramebuffer(gl.FRAMEBUFFER, blurV_Target.framebuffer);
    gl.viewport(0, 0, blurV_Target.width, blurV_Target.height);
    gl.bindTexture(gl.TEXTURE_2D, blurH_Target.texture);
    gl.useProgram(this.reverseBlurProgram);
    const uWebV_Src = this.loc(this.reverseBlurProgram, "u_src");
    const uWebV_Dir = this.loc(this.reverseBlurProgram, "u_dir");
    const uWebV_Scale = this.loc(this.reverseBlurProgram, "u_blurScale");
    const uWebV_Norm = this.loc(this.reverseBlurProgram, "u_normalize");
    if (uWebV_Src) gl.uniform1i(uWebV_Src, 0);
    if (uWebV_Dir) gl.uniform2f(uWebV_Dir, 0, 1);
    if (uWebV_Scale) gl.uniform2f(uWebV_Scale, blurScaleX, blurScaleY);
    if (uWebV_Norm) gl.uniform1f(uWebV_Norm, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 阶段 4：saturation 2.75 + 半 LSB 抖动输出
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.outWidth, this.outHeight);
    gl.bindTexture(gl.TEXTURE_2D, blurV_Target.texture);
    gl.useProgram(this.webOutputProgram);
    const uOutSrc = this.loc(this.webOutputProgram, "u_src");
    const uOutDither = this.loc(this.webOutputProgram, "u_ditherStrength");
    if (uOutSrc) gl.uniform1i(uOutSrc, 0);
    if (uOutDither) gl.uniform1f(uOutDither, 1.0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.activeTexture(gl.TEXTURE0);
  }

  /**
   * 经典版单 Pass 绘制
   * @param frame - 当前帧参数
   */
  private renderClassic(frame: Frame): void {
    const gl = this.gl;
    const program = this.classicProgram;
    if (!program) return;
    const timeSec = (Number.isFinite(frame.timeMs) ? frame.timeMs : 0) * 0.001;
    const beat = Number.isFinite(frame.beat) ? Math.min(1, Math.max(0, frame.beat)) : 0;
    const aspect =
      Number.isFinite(frame.aspect) && (frame.aspect ?? 0) > 0
        ? frame.aspect!
        : this.outWidth / Math.max(1, this.outHeight);

    gl.useProgram(program);
    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, this.outWidth, this.outHeight);
    const uTime = this.loc(program, "u_time");
    const uBeat = this.loc(program, "u_beat");
    const uAspect = this.loc(program, "u_aspect");
    if (uTime) gl.uniform1f(uTime, timeSec);
    if (uBeat) gl.uniform1f(uBeat, beat);
    if (uAspect) gl.uniform1f(uAspect, aspect);
    const colors = this.loc(program, "u_colors[0]");
    if (colors) gl.uniform3fv(colors, frame.classicColors ?? DEFAULT_CLASSIC_COLORS);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** 释放 WebGL 程序、纹理与顶点缓冲 */
  dispose(): void {
    const gl = this.gl;
    this.disposeTargets();
    for (let i = 0; i < this.artTextures.length; i++) {
      const texture = this.artTextures[i];
      if (texture) gl.deleteTexture(texture);
      this.artTextures[i] = undefined;
    }
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
    if (this.meshVbo) gl.deleteBuffer(this.meshVbo);
    if (this.meshIbo) gl.deleteBuffer(this.meshIbo);
    if (this.meshVao) gl.deleteVertexArray(this.meshVao);
    this.meshVbo = undefined;
    this.meshIbo = undefined;
    this.meshVao = undefined;

    const programs = [
      this.classicProgram,
      this.layerProgram,
      this.blurProgram,
      this.warpProgram,
      this.deviceModernBlurProgram,
      this.deviceModernFlatProgram,
      this.reverseFillProgram,
      this.reverseRotationProgram,
      this.reverseBlurProgram,
      this.reverseMaterialProgram,
      this.reversePinchProgram,
      this.webRotationProgram,
      this.webBlurHProgram,
      this.webOutputProgram,
    ];
    for (const prog of programs) {
      if (prog) gl.deleteProgram(prog);
    }
  }
}
