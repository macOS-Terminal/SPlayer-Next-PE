import type { BackgroundVariant } from "./mesh";
import { createMesh } from "./mesh";
import { layerFragment, layerVertex, blurFragment, warpFragment, warpVertex, screenVertex, fluidVertex, fluidFragment } from "./shaders";

/** modern 输出画布最长边上限（平衡清晰度与显存） */
const MAX_OUTPUT_SIZE = 1440;
/** modern 输出画布最短边下限 */
const MIN_OUTPUT_SIZE = 160;
/** classic 固定 256×256 缓冲区 */
const CLASSIC_BUFFER_SIZE = 256;

/**
 * 模糊缓冲的相对分辨率：AM 在 1/4 分辨率上做大半径高斯，
 * 既保证边缘足够柔和，又把采样数压到可实时运行的量级。
 */
const BLUR_DOWNSAMPLE = 4;
/**
 * 高斯 sigma 相对视口宽度的比例（歌词态）。
 * AM 的模糊半径随播放器尺寸换算，实测约等于视口宽度的 15%（iPad 1180pt 宽 → 约 175px）。
 */
const BLUR_RATIO_LYRICS = 0.15;
/** 高斯 sigma 相对视口宽度的比例（纯封面态，比歌词态更糊） */
const BLUR_RATIO_IDLE = 0.22;
/** 采样半径上限（= 3σ 的硬上限，避免极端尺寸下循环过长） */
const MAX_BLUR_RADIUS = 512;

/** 歌词态饱和度外插倍率（AM exciting 档 2.4） */
const SATURATION_LYRICS = 3.0;
/** 纯封面态饱和度外插倍率（AM subdued 档 2.9） */
const SATURATION_IDLE = 3.4;
/** 底层黑色 scrim（压暗封面，再靠饱和度外插拉回彩度） */
const LAYER_SCRIM = 0.2;
/** 逐层递增的 scrim 步长，让后绘制的层比底层略暗 */
const LAYER_SCRIM_STEP = 0.0075;
/**
 * 逐层不透明度：底层铺满后，上层以半透明方式叠合。
 * 不透明覆盖会在层边缘留下可辨的方块接缝；半透明叠合则让边缘自然消失，
 * 与正版 AM 背景「无边界、只有大尺度明暗」的观感一致。
 */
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
  /** Apple Music 经典版（classic）4 色安全 sRGB 调色板（12 个 0~1 浮点数） */
  classicColors?: Float32Array;
}

/** 一个离屏渲染目标 */
interface RenderTarget {
  framebuffer: WebGLFramebuffer;
  texture: WebGLTexture;
  width: number;
  height: number;
}

/**
 * Apple Music 双模式 WebGL2 渲染器：
 * - `modern`：复刻正版 AM 的渲染链路 —— 3 份旋转封面实例（逐层 scrim + 饱和度外插）
 *   → 1/4 分辨率可分离高斯模糊 → Apple Music iOS 形变网格 → 色相整平 + 抖动输出；
 * - `classic`：100% 保留旧版 256×256 单 Pass 4 色域扭曲流体管线。
 */
export class BackgroundGpu {
  private readonly gl: WebGL2RenderingContext;
  private readonly variant: BackgroundVariant;

  /** classic 通道使用的带属性 VAO */
  private readonly vao: WebGLVertexArrayObject;
  private readonly vbo: WebGLBuffer;

  // modern 通道程序
  private readonly layerProgram: WebGLProgram;
  private readonly blurProgram: WebGLProgram;
  private readonly warpProgram: WebGLProgram;

  // classic 通道程序
  private classicProgram: WebGLProgram | undefined;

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
  private meshSlot = 0;
  private coverSerial = 0;

  // 离屏目标：0 = 图层合成，1 = 水平模糊，2 = 垂直模糊
  private readonly targets: RenderTarget[] = [];

  private outWidth = 0;
  private outHeight = 0;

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
      powerPreference: isClassic ? "low-power" : "high-performance",
    });
    if (!gl) throw new Error("WebGL2 不可用");
    this.gl = gl;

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

    if (isClassic) {
      this.classicProgram = this.createProgram(fluidVertex, fluidFragment);
      this.layerProgram = this.classicProgram;
      this.blurProgram = this.classicProgram;
      this.warpProgram = this.classicProgram;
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
    gl.useProgram(this.layerProgram);
    gl.viewport(0, 0, this.outWidth, this.outHeight);
  }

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

  /** 创建封面纹理（正方形、可重复采样、双线性） */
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

  /** 创建 / 复用离屏渲染目标 */
  private ensureTarget(index: number, width: number, height: number): RenderTarget | undefined {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    const safeWidth = Math.max(2, Math.round(width));
    const safeHeight = Math.max(2, Math.round(height));
    let target = this.targets[index];
    if (target && target.width === safeWidth && target.height === safeHeight) return target;

    if (!target) {
      const framebuffer = gl.createFramebuffer();
      const texture = gl.createTexture();
      if (!framebuffer || !texture) return undefined;
      target = { framebuffer, texture, width: 0, height: 0 };
      this.targets[index] = target;
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }

    gl.bindTexture(gl.TEXTURE_2D, target.texture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      safeWidth,
      safeHeight,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null,
    );
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      target.texture,
      0,
    );
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    target.width = safeWidth;
    target.height = safeHeight;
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
   * 更新输出画布尺寸（classic 固定 256×256；modern 按 CSS 尺寸 × 渲染缩放，最长边上限 1440）
   * @param width - 容器 CSS 宽度
   * @param height - 容器 CSS 高度
   * @param renderScale - 渲染缩放倍率，默认 1
   */
  resize(width: number, height: number, renderScale = 1): void {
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

    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);
    const scaleFactor = Math.min(1, MAX_OUTPUT_SIZE / (Math.max(safeW, safeH) * renderScale));
    const targetW = Math.max(
      MIN_OUTPUT_SIZE,
      Math.min(MAX_OUTPUT_SIZE, Math.round(safeW * renderScale * scaleFactor)),
    );
    const targetH = Math.max(
      MIN_OUTPUT_SIZE,
      Math.min(MAX_OUTPUT_SIZE, Math.round(safeH * renderScale * scaleFactor)),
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
    // 每首曲目换一组 AM 原生形变网格（与正版「每首歌随机网格」的行为一致）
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
    if (this.meshVao && this.meshPortrait === portrait) return;
    const gl = this.gl;
    const { vertices, indices } = createMesh("modern", portrait, this.meshSlot);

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
    // 顶点布局：[from.xy, to.xy, uv.xy] ，与 shaders.warpVertex 的属性序号对应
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
  }

  /**
   * 计算 3 个封面实例的 clip 空间仿射矩阵
   * @param timeSec - 累计动画时间（秒）
   * @param aspect - 视口宽高比
   * @param beat - 平滑后的低频能量（0~1）
   * @returns 长度 27 的 mat3 数组（3 × 9，列主序）
   */
  private computeLayerMatrices(timeSec: number, aspect: number, beat: number): Float32Array {
    const out = new Float32Array(27);
    // 与 AM 一致：横屏以宽度为准、竖屏以高度为准，保证封面始终是正方形
    const ax = aspect >= 1 ? 1 : 1 / aspect;
    const ay = aspect >= 1 ? aspect : 1;
    // 节拍把三层整体放大，形成「背景跳动」（AM 用 m² × 0.33）
    const pulse = 1 + beat * beat * BEAT_SCALE;
    const base = TAU * timeSec;
    for (let i = 0; i < LAYERS.length; i++) {
      const layer = LAYERS[i]!;
      const parentIndex = layer.parent;
      const parentAngle =
        parentIndex >= 0 ? base / LAYERS[parentIndex as 0].period : 0;
      const angle = parentAngle + base / layer.period;
      const cosP = Math.cos(parentAngle);
      const sinP = Math.sin(parentAngle);
      const px = layer.x * cosP - layer.y * sinP;
      const py = layer.x * sinP + layer.y * cosP;
      const size = layer.size * pulse;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const o = i * 9;
      // 列主序：[a00, a10, 0, a01, a11, 0, tx, ty, 1]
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
   * 执行绘制（classic 走原版 4 色域扭曲流体；modern 走 AM 多通道管线）
   * @param frame - 当前帧参数
   */
  render(frame: Frame): void {
    const gl = this.gl;
    if (this.variant === "classic") {
      this.renderClassic(frame);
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
    const layerTarget = this.ensureTarget(0, bufferW, bufferH);
    const blurA = this.ensureTarget(1, bufferW, bufferH);
    const blurB = this.ensureTarget(2, bufferW, bufferH);
    if (!layerTarget || !blurA || !blurB) return;

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.bindVertexArray(null);

    // ── 1. 三层封面旋转叠放（不混合，逐层覆盖 + 递增 scrim） ──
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
    if (uModels) gl.uniformMatrix3fv(uModels, false, this.computeLayerMatrices(timeSec, aspect, beat));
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
    if (uHasCover) gl.uniform1f(uHasCover, this.hasCover ? 1 : 0);    if (uCoverMix) {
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

    // ── 2. 1/4 分辨率可分离高斯（水平 → 垂直） ──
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

    // ── 3. 形变网格 + 色相整平输出到画布 ──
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
      // 与 AM 一致：形变在两端都保留明显推挤，只在 [MESH_PINCH_MIN, MESH_PINCH_MAX] 之间往复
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

  /** 经典版单 Pass 绘制 */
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
    if (this.variant === "classic") {
      if (this.classicProgram) gl.deleteProgram(this.classicProgram);
    } else {
      gl.deleteProgram(this.layerProgram);
      gl.deleteProgram(this.blurProgram);
      gl.deleteProgram(this.warpProgram);
    }
  }
}
